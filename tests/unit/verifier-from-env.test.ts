import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { verifierFromEnv } from '../../src/identity/adapters/verifier-from-env.ts';
import { AUDIENCE, LocalIssuer } from '../support/oidc-issuer.ts';

let issuer: LocalIssuer;
let oidc: NodeJS.ProcessEnv;
const TOKEN = 'a-development-token-of-24+';
const dev = { NODE_ENV: 'test', TENENTIS_DEV_TOKENS: `${TOKEN}:https://dev.local:alice` };

beforeAll(async () => {
  issuer = await LocalIssuer.start();
  oidc = { NODE_ENV: 'test', TENENTIS_AUTH: 'oidc', TENENTIS_OIDC_ISSUER: issuer.url, TENENTIS_OIDC_AUDIENCE: AUDIENCE };
});
afterAll(() => issuer.stop());

const bearer = (token: string) => ({ headers: { authorization: `Bearer ${token}` } });

describe('verifierFromEnv', () => {
  it('uses the development tokens by default, treating empty values as unset', async () => {
    const verifier = await verifierFromEnv({ ...dev, TENENTIS_AUTH: '', TENENTIS_OIDC_ISSUER: '' });
    expect(await verifier.verify(bearer(TOKEN))).toMatchObject({ issuer: 'https://dev.local', subject: 'alice' });
  });

  it('in oidc mode accepts provider tokens and no development token', async () => {
    const verifier = await verifierFromEnv({ ...dev, ...oidc });
    expect(verifier.name).toBe('oidc');
    expect(await verifier.verify(bearer(await issuer.token('alice')))).toMatchObject({ subject: 'alice' });
    expect(await verifier.verify(bearer(TOKEN))).toBeNull();
  });

  it('passes the optional settings through', async () => {
    const verifier = await verifierFromEnv({
      ...oidc,
      TENENTIS_OIDC_JWKS_URI: `${issuer.url}/jwks`,
      TENENTIS_OIDC_ALGORITHMS: 'PS256, RS256',
      TENENTIS_OIDC_TOKEN_TYPE: 'at+jwt',
    });
    expect(await verifier.verify(bearer(await issuer.token('alice')))).toBeNull();
    expect(await verifier.verify(bearer(await issuer.token('alice', { header: { typ: 'at+jwt' } })))).not.toBeNull();
    await expect(verifierFromEnv({ ...oidc, TENENTIS_OIDC_ALGORITHMS: 'HS256' })).rejects.toThrow(/algorithm/);
  });

  it('refuses ambiguous or incomplete configuration', async () => {
    await expect(verifierFromEnv({ ...dev, TENENTIS_OIDC_ISSUER: issuer.url })).rejects.toThrow(/TENENTIS_AUTH/);
    await expect(verifierFromEnv({ ...oidc, TENENTIS_AUTH: 'OIDC' })).rejects.toThrow(/TENENTIS_AUTH/);
    await expect(verifierFromEnv({ NODE_ENV: 'test', TENENTIS_AUTH: 'oidc' })).rejects.toThrow(/TENENTIS_OIDC_ISSUER/);
    await expect(verifierFromEnv({ ...oidc, TENENTIS_OIDC_AUDIENCE: '' })).rejects.toThrow(/TENENTIS_OIDC_AUDIENCE/);
  });

  it('never falls back to development tokens in production', async () => {
    await expect(verifierFromEnv({ ...dev, NODE_ENV: 'production' })).rejects.toThrow(/production/);
    await expect(verifierFromEnv({ ...dev, NODE_ENV: undefined })).rejects.toThrow(/production/);
    await expect(verifierFromEnv({ ...dev, NODE_ENV: 'prod' })).rejects.toThrow(/NODE_ENV/);
  });
});
