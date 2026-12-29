import { describe, expect, it } from 'vitest';
import { refuseDeclaredProduction, runtimeMode } from '../../src/config/runtime-mode.ts';
import { assertSecureDatabaseConfig, assertSecureServerConfig, describeStartupFailure, InsecureConfigurationError } from '../../src/config/startup-gate.ts';
import { assertEncryptedSession } from '../../src/db/pools.ts';

const SECRET = 'db-secret-value';
const url = (user: string, query = '?sslmode=verify-full') => `postgres://${user}:${SECRET}@db.example.com:5432/app${query}`;
const secure = {
  NODE_ENV: 'production',
  TENENTIS_AUTH: 'oidc',
  TENENTIS_OIDC_ISSUER: 'https://login.example.com/',
  TENENTIS_OIDC_AUDIENCE: 'https://api.example.com',
  TENENTIS_APP_DATABASE_URL: url('tenentis_app'),
  TENENTIS_AUTHZ_DATABASE_URL: url('tenentis_authz'),
};

function problems(env: NodeJS.ProcessEnv): readonly string[] {
  try {
    assertSecureServerConfig(env);
    return [];
  } catch (error) {
    expect(error).toBeInstanceOf(InsecureConfigurationError);
    expect((error as Error).message).not.toContain(SECRET);
    return (error as InsecureConfigurationError).problems;
  }
}

describe('runtime mode', () => {
  it('is production unless development or test is named exactly', () => {
    expect([undefined, '', 'production', 'development', 'test'].map((NODE_ENV) => runtimeMode({ NODE_ENV }))).toEqual([
      'production', 'production', 'production', 'development', 'test',
    ]);
    for (const NODE_ENV of ['prod', 'Production', ' production', 'staging', 'dev']) expect(() => runtimeMode({ NODE_ENV })).toThrow(/NODE_ENV/);
  });

  it('local tools accept an unset mode, but not production or a misspelling', () => {
    expect(() => refuseDeclaredProduction('x', {})).not.toThrow();
    for (const NODE_ENV of ['production', 'prod']) expect(() => refuseDeclaredProduction('x', { NODE_ENV })).toThrow(/production/);
  });
});

describe('production server configuration', () => {
  it('accepts a secure configuration, and treats an unset mode the same way', () => {
    expect(assertSecureServerConfig(secure)).toBe('production');
    expect(assertSecureServerConfig({ ...secure, NODE_ENV: undefined })).toBe('production');
    expect(problems({ ...secure, TENENTIS_OIDC_JWKS_URI: 'https://login.example.com/keys?v=1' })).toEqual([]);
  });

  it('reports every missing requirement at once', () => {
    const missing = ['TENENTIS_AUTH', 'TENENTIS_OIDC_ISSUER', 'TENENTIS_OIDC_AUDIENCE', 'TENENTIS_APP_DATABASE_URL', 'TENENTIS_AUTHZ_DATABASE_URL'];
    for (const env of [{}, { NODE_ENV: 'production' }]) expect(problems(env).map((p) => p.split(' ')[0])).toEqual(missing);
    expect(problems({ ...secure, NODE_ENV: 'prod' })[0]).toMatch(/NODE_ENV/);
  });

  it('refuses development authentication, also next to a valid OIDC setup', () => {
    for (const TENENTIS_AUTH of [undefined, '', 'static', 'OIDC']) expect(problems({ ...secure, TENENTIS_AUTH })).toHaveLength(1);
    expect(problems({ ...secure, TENENTIS_DEV_TOKENS: 'some-development-token-value:https://dev.local:alice' })).toEqual(['TENENTIS_DEV_TOKENS must not be set in production']);
    expect(problems({ ...secure, TENENTIS_DEV_ALLOW_NON_LOOPBACK: '1' })).toHaveLength(1);
  });

  it.each([
    'http://login.example.com/', 'https://localhost/', 'https://127.0.0.1:9000/', 'https://[::1]/', 'https://idp.localhost', 'not a url',
    ' https://login.example.com/', 'https://user:pw@login.example.com/', 'https://login.example.com/?tenant=1', 'https://login.example.com/#x',
  ])('refuses the issuer %s', (TENENTIS_OIDC_ISSUER) => {
    expect(problems({ ...secure, TENENTIS_OIDC_ISSUER })).toEqual([expect.stringMatching(/^TENENTIS_OIDC_ISSUER /)]);
  });

  it('refuses an unusable audience and an insecure signing keys URL', () => {
    for (const TENENTIS_OIDC_AUDIENCE of ['', ' ', 'api ']) expect(problems({ ...secure, TENENTIS_OIDC_AUDIENCE })).toHaveLength(1);
    expect(problems({ ...secure, TENENTIS_OIDC_JWKS_URI: 'http://login.example.com/keys' })).toEqual(['TENENTIS_OIDC_JWKS_URI must use https']);
  });

  it.each([
    ['no TLS setting', ''],
    ['sslmode=disable', '?sslmode=disable'],
    ['sslmode=prefer', '?sslmode=prefer'],
    ['sslmode=require', '?sslmode=require'],
    ['sslmode=verify-ca', '?sslmode=verify-ca'],
    ['sslmode=no-verify', '?sslmode=no-verify'],
    ['libpq semantics', '?uselibpqcompat=true&sslmode=require'],
    ['ssl=true', '?ssl=true'],
    ['a later value that disables it', '?sslmode=verify-full&sslmode=disable'],
    ['an earlier value that disables it', '?sslmode=disable&sslmode=verify-full'],
    ['another case', '?sslmode=VERIFY-FULL'],
    ['an unreadable CA file', '?sslmode=verify-full&sslrootcert=/nonexistent/ca.pem'],
  ])('refuses a database URL with %s', (_name, query) => {
    expect(problems({ ...secure, TENENTIS_AUTHZ_DATABASE_URL: url('tenentis_authz', query) })).toEqual([expect.stringMatching(/^TENENTIS_AUTHZ_DATABASE_URL /)]);
  });

  it('refuses malformed URLs and the global switch that disables certificate checks', () => {
    for (const bad of [`not-a-url-${SECRET}`, `/var/run/postgresql ${SECRET}?sslmode=verify-full`, `postgres://u:${SECRET}@[bad/x?sslmode=verify-full`]) {
      expect(problems({ ...secure, TENENTIS_APP_DATABASE_URL: bad })).toHaveLength(1);
    }
    expect(problems({ ...secure, NODE_TLS_REJECT_UNAUTHORIZED: '0' })).toEqual([expect.stringMatching(/^NODE_TLS_REJECT_UNAUTHORIZED /)]);
  });

  it('applies the database rules to the operator commands', () => {
    expect(() => assertSecureDatabaseConfig(['X_URL'], { X_URL: url('u', '') })).toThrow(/X_URL.*verify-full/);
    expect(() => assertSecureDatabaseConfig(['X_URL'], {})).toThrow(/X_URL is required/);
    expect(assertSecureDatabaseConfig(['X_URL'], { X_URL: url('u') })).toBe('production');
    expect(assertSecureDatabaseConfig(['X_URL'], { NODE_ENV: 'development', X_URL: url('u', '') })).toBe('development');
  });
});

describe('development and test configuration', () => {
  it('needs neither OIDC nor TLS, but listens on this machine unless told otherwise', () => {
    for (const NODE_ENV of ['development', 'test']) {
      for (const HOST of [undefined, '', '127.0.0.1', 'localhost', '::1']) expect(assertSecureServerConfig({ NODE_ENV, HOST })).toBe(NODE_ENV);
      for (const HOST of ['0.0.0.0', '::', '10.0.0.5', 'api.example.com']) expect(problems({ NODE_ENV, HOST })).toEqual([expect.stringMatching(/HOST=127\.0\.0\.1/)]);
      expect(assertSecureServerConfig({ NODE_ENV, HOST: '0.0.0.0', TENENTIS_DEV_ALLOW_NON_LOOPBACK: '1' })).toBe(NODE_ENV);
    }
  });
});

it('the encrypted session check accepts TLS or a hop inside the server machine, and nothing else', async () => {
  const check = (...rows: { ssl: boolean | null; local: boolean }[]) => assertEncryptedSession({ query: async () => ({ rows }) } as never, 'app');
  await expect(check({ ssl: true, local: false })).resolves.toBeUndefined();
  await expect(check({ ssl: false, local: true })).resolves.toBeUndefined();
  await expect(check({ ssl: false, local: false })).rejects.toThrow(/unencrypted/);
  await expect(check({ ssl: null, local: false })).rejects.toThrow(/unencrypted/);
  await expect(check()).rejects.toThrow(/unencrypted/);
});

it('failure text keeps the cause and removes credentials', () => {
  const env = { TENENTIS_APP_DATABASE_URL: 'postgres://u:p%40ss-word@db/x', TENENTIS_DEV_TOKENS: 'token-value-1:https://dev.local:alice' };
  const cause = new Error('used p@ss-word and p%40ss-word, token-value-1, https://me:hidden@host/');
  const text = describeStartupFailure(new Error(`cannot open ${env.TENENTIS_APP_DATABASE_URL}`, { cause }), env);
  expect(text).toBe('cannot open [redacted]: used [redacted] and [redacted], [redacted], https://[redacted]@host/');
});
