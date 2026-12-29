import { SignJWT } from 'jose';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { IdentityProviderUnavailableError } from '../../src/errors.ts';
import { OidcTokenVerifier, type OidcVerifierOptions } from '../../src/identity/adapters/oidc-token-verifier.ts';
import { isTrustedPrincipal } from '../../src/identity/principal.ts';
import { AUDIENCE, LocalIssuer, signingKey } from '../support/oidc-issuer.ts';

let issuer: LocalIssuer;

beforeEach(async () => {
  issuer = await LocalIssuer.start();
});
afterEach(async () => {
  vi.useRealTimers();
  await issuer.stop();
});

const connect = (options: Partial<OidcVerifierOptions> = {}, env: NodeJS.ProcessEnv = { NODE_ENV: 'test' }) =>
  OidcTokenVerifier.connect({ issuer: issuer.url, audience: AUDIENCE, ...options }, env);
const bearer = (token: string) => ({ headers: { authorization: `Bearer ${token}` } });
const now = () => Math.floor(Date.now() / 1000);

describe('accepting tokens', () => {
  it('turns a valid token into a trusted principal made of iss and sub only', async () => {
    const verifier = await connect();
    const token = await issuer.token('alice', { claims: { email: 'x@example.test', tenant_id: 'not-used' } });
    const principal = await verifier.verify(bearer(token));
    expect(isTrustedPrincipal(principal)).toBe(true);
    expect(principal).toMatchObject({ issuer: issuer.url, subject: 'alice', verifiedBy: 'oidc' });
    expect(Object.keys(principal!).sort()).toEqual(['issuer', 'subject', 'verifiedBy']);
  });

  it('accepts ES256, and an audience list that contains this API', async () => {
    const key = await signingKey('ec', 'ES256');
    issuer.published = [key];
    const verifier = await connect();
    const token = await issuer.token('alice', { key, claims: { aud: ['other', AUDIENCE] } });
    expect((await verifier.verify(bearer(token)))?.subject).toBe('alice');
  });

  it('tolerates 30 seconds of clock skew and no more', async () => {
    const verifier = await connect();
    expect(await verifier.verify(bearer(await issuer.token('a', { claims: { exp: now() - 10 } })))).not.toBeNull();
    expect(await verifier.verify(bearer(await issuer.token('a', { claims: { exp: now() - 40 } })))).toBeNull();
    expect(await verifier.verify(bearer(await issuer.token('a', { claims: { nbf: now() + 10 } })))).not.toBeNull();
    expect(await verifier.verify(bearer(await issuer.token('a', { claims: { nbf: now() + 60 } })))).toBeNull();
  });
});

describe('rejecting tokens (null, which the boundary maps to 401)', () => {
  it.each([
    ['another issuer', { iss: 'https://evil.example' }],
    ['the issuer with a trailing slash', 'slash'],
    ['another audience', { aud: 'https://other-api.example' }],
    ['no audience', { aud: undefined }],
    ['no issuer', { iss: undefined }],
    ['no expiry', { exp: undefined }],
    ['a non-numeric expiry', { exp: 'tomorrow' }],
    ['no subject', { sub: undefined }],
    ['an empty subject', { sub: '' }],
    ['a non-string subject', { sub: 42 }],
    ['a subject too long to store', { sub: 'x'.repeat(513) }],
  ])('%s', async (_name, change) => {
    const verifier = await connect();
    const claims = change === 'slash' ? { iss: `${issuer.url}/` } : (change as Record<string, unknown>);
    expect(await verifier.verify(bearer(await issuer.token('alice', { claims })))).toBeNull();
  });

  it('missing, repeated, malformed or oversized Authorization headers', async () => {
    const verifier = await connect();
    const token = await issuer.token('alice');
    const headers: unknown[] = [undefined, '', 'Bearer', token, `Basic ${token}`, `Bearer ${token} x`, 'Bearer a.b.c', [`Bearer ${token}`]];
    for (const authorization of headers) {
      expect(await verifier.verify({ headers: { authorization: authorization as string } })).toBeNull();
    }
    const huge = await issuer.token('alice', { claims: { padding: 'x'.repeat(9000) } });
    expect(await verifier.verify(bearer(huge))).toBeNull();
  });

  it('a payload changed after signing', async () => {
    const verifier = await connect();
    const [h, , s] = (await issuer.token('alice')).split('.');
    const [, forged] = (await issuer.token('bob')).split('.');
    expect(await verifier.verify(bearer(`${h}.${forged}.${s}`))).toBeNull();
  });

  it('a token signed by a foreign key that reuses a published kid', async () => {
    const verifier = await connect();
    expect(await verifier.verify(bearer(await issuer.token('alice', { key: await signingKey('key-1') })))).toBeNull();
  });

  it('alg "none" and an HMAC keyed with the public key (algorithm confusion)', async () => {
    const verifier = await connect();
    const payload = (await issuer.token('alice')).split('.')[1]!;
    const none = Buffer.from(JSON.stringify({ alg: 'none' })).toString('base64url');
    expect(await verifier.verify(bearer(`${none}.${payload}.`))).toBeNull();
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString());
    const hmac = await new SignJWT(claims)
      .setProtectedHeader({ alg: 'HS256', kid: 'key-1' })
      .sign(Buffer.from(JSON.stringify(issuer.key.publicJwk)));
    expect(await verifier.verify(bearer(hmac))).toBeNull();
  });

  it('an asymmetric algorithm outside the configured allow-list', async () => {
    const key = await signingKey('ec', 'ES256');
    issuer.published.push(key);
    const verifier = await connect({ algorithms: ['RS256'] });
    expect(await verifier.verify(bearer(await issuer.token('alice', { key })))).toBeNull();
  });

  it('a key URL or embedded key in the token header is never used', async () => {
    const verifier = await connect();
    const key = await signingKey('attacker');
    const header = { jwk: key.publicJwk, jku: `${issuer.url}/jwks` };
    expect(await verifier.verify(bearer(await issuer.token('alice', { key, header })))).toBeNull();
  });

  it('tokens without the required typ when tokenType is set', async () => {
    const verifier = await connect({ tokenType: 'at+jwt' });
    expect(await verifier.verify(bearer(await issuer.token('alice', { header: { typ: 'at+jwt' } })))).not.toBeNull();
    expect(await verifier.verify(bearer(await issuer.token('alice', { header: { typ: 'JWT' } })))).toBeNull();
    expect(await verifier.verify(bearer(await issuer.token('alice')))).toBeNull();
  });
});

describe('signing keys', () => {
  it('are cached, and an unknown kid cannot trigger a request per token', async () => {
    const verifier = await connect();
    const unknown = await signingKey('unknown');
    for (let i = 0; i < 5; i += 1) {
      expect(await verifier.verify(bearer(await issuer.token('alice')))).not.toBeNull();
      expect(await verifier.verify(bearer(await issuer.token('alice', { key: unknown })))).toBeNull();
    }
    expect(issuer.jwksRequests).toBe(1);
  });

  it('rotate without a restart; a withdrawn key stops working once the cache expires', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const verifier = await connect();
    const old = issuer.key;
    expect(await verifier.verify(bearer(await issuer.token('alice')))).not.toBeNull();
    issuer.key = await signingKey('key-2');
    issuer.published = [issuer.key];
    vi.setSystemTime(Date.now() + 31_000);
    expect(await verifier.verify(bearer(await issuer.token('alice')))).not.toBeNull();
    vi.setSystemTime(Date.now() + 601_000);
    expect(await verifier.verify(bearer(await issuer.token('alice', { key: old })))).toBeNull();
  });

  it('that cannot be fetched are an outage (503), not a rejected token', async () => {
    const verifier = await connect();
    issuer.jwksStatus = 500;
    const failure = verifier.verify(bearer(await issuer.token('alice')));
    await expect(failure).rejects.toBeInstanceOf(IdentityProviderUnavailableError);
    await expect(failure).rejects.toMatchObject({ status: 503, code: 'identity_provider_unavailable' });
    issuer.jwksStatus = 200;
    expect(await verifier.verify(bearer(await issuer.token('alice')))).not.toBeNull();
  });
});

describe('startup', () => {
  it('fails when discovery is missing, redirects, or names another issuer', async () => {
    issuer.discoveryStatus = 404;
    await expect(connect()).rejects.toThrow(/discovery/);
    issuer.discoveryStatus = 302;
    await expect(connect()).rejects.toThrow(/discovery/);
    issuer.discoveryStatus = 200;
    issuer.discovery = { issuer: 'https://evil.example' };
    await expect(connect()).rejects.toThrow(/issuer/);
    issuer.discovery = { jwks_uri: undefined };
    await expect(connect()).rejects.toThrow(/jwks_uri/);
    issuer.discovery = { jwks_uri: 'http://keys.example/jwks' };
    await expect(connect()).rejects.toThrow(/https/);
  });

  it('skips discovery when jwksUri is given', async () => {
    issuer.discoveryStatus = 500;
    const verifier = await connect({ jwksUri: `${issuer.url}/jwks` });
    expect(await verifier.verify(bearer(await issuer.token('alice')))).not.toBeNull();
  });

  it('requires https, except for a loopback issuer outside production', async () => {
    await expect(connect({ issuer: 'http://idp.example' })).rejects.toThrow(/https/);
    await expect(connect({}, { NODE_ENV: 'production' })).rejects.toThrow(/https/);
    await expect(connect({}, {})).rejects.toThrow(/https/);
    await expect(connect({ issuer: 'not a url' })).rejects.toThrow(/URL/);
  });

  it('refuses symmetric, unsigned, unknown or empty algorithm lists and an empty audience', async () => {
    for (const algorithms of [['HS256'], ['none'], ['RS256', 'HS512'], ['RS1'], []]) {
      await expect(connect({ algorithms })).rejects.toThrow(/algorithm/);
    }
    await expect(connect({ audience: '' })).rejects.toThrow(/audience/);
  });
});
