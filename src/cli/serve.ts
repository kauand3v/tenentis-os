/**
 * pnpm dev:serve
 *
 * DEVELOPMENT ONLY server wired with the StaticTokenVerifier. Tokens come from
 * TENENTIS_DEV_TOKENS as "token:issuer:subject" entries separated by commas.
 * Required environment: TENENTIS_APP_DATABASE_URL, TENENTIS_AUTHZ_DATABASE_URL,
 * TENENTIS_DEV_TOKENS. Optional: PORT (default 3000), HOST (default 127.0.0.1).
 */
import { assertPoolRole, createPool, databaseUrlFromEnv } from '../db/pools.ts';
import { TenantBoundary } from '../http/boundary.ts';
import { createTenentisServer } from '../http/server.ts';
import { StaticTokenVerifier } from '../identity/adapters/static-token-verifier.ts';
import { MembershipAuthorizer } from '../identity/authorizer.ts';

const raw = process.env.TENENTIS_DEV_TOKENS ?? '';
const tokens = raw
  .split(',')
  .filter(Boolean)
  .map((entry) => {
    const [token, ...rest] = entry.split(':');
    const subject = rest.pop();
    const issuer = rest.join(':');
    if (!token || !issuer || !subject) throw new Error('TENENTIS_DEV_TOKENS entries must be token:issuer:subject');
    return { token, issuer, subject };
  });

const appPool = createPool('app', { connectionString: databaseUrlFromEnv('app') });
const authzPool = createPool('authz', { connectionString: databaseUrlFromEnv('authz'), max: 5 });
await assertPoolRole(appPool, 'app');
await assertPoolRole(authzPool, 'authz');

const boundary = new TenantBoundary({
  verifier: new StaticTokenVerifier(tokens),
  authorizer: new MembershipAuthorizer(authzPool),
  appPool,
});
const server = createTenentisServer({ boundary, onError: (e) => console.error(e) });
const port = Number(process.env.PORT ?? 3000);
const host = process.env.HOST ?? '127.0.0.1';
server.listen(port, host, () => console.log(`tenentis dev server on http://${host}:${port}`));

const shutdown = (): void => {
  server.close(() => void Promise.all([appPool.end(), authzPool.end()]).then(() => process.exit(0)));
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
