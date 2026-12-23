/**
 * pnpm dev:serve
 *
 * Reference server. TENENTIS_AUTH selects how callers are authenticated:
 *   static (default)  DEVELOPMENT ONLY tokens from TENENTIS_DEV_TOKENS, as
 *                     "token:issuer:subject" entries separated by commas
 *   oidc              access tokens of the provider in TENENTIS_OIDC_ISSUER for
 *                     TENENTIS_OIDC_AUDIENCE (see docs/authentication.md)
 * Required environment: TENENTIS_APP_DATABASE_URL, TENENTIS_AUTHZ_DATABASE_URL
 * and the settings of the selected mode. Optional: PORT (default 3000), HOST
 * (default 127.0.0.1).
 */
import { assertPoolRole, createPool, databaseUrlFromEnv } from '../db/pools.ts';
import { TenantBoundary } from '../http/boundary.ts';
import { createTenentisServer } from '../http/server.ts';
import { verifierFromEnv } from '../identity/adapters/verifier-from-env.ts';
import { MembershipAuthorizer } from '../identity/authorizer.ts';

const verifier = await verifierFromEnv();
const onIdleClientError = (error: Error): void => console.error(`idle database connection lost: ${error.message}`);
const appPool = createPool('app', { connectionString: databaseUrlFromEnv('app'), onIdleClientError });
const authzPool = createPool('authz', { connectionString: databaseUrlFromEnv('authz'), max: 5, onIdleClientError });
await assertPoolRole(appPool, 'app');
await assertPoolRole(authzPool, 'authz');

const boundary = new TenantBoundary({
  verifier,
  authorizer: new MembershipAuthorizer(authzPool),
  appPool,
});
const server = createTenentisServer({
  boundary,
  onError: (e) => console.error(e),
  onRequest: (record) => console.log(JSON.stringify({ time: new Date().toISOString(), ...record })),
});
const port = Number(process.env.PORT ?? 3000);
const host = process.env.HOST ?? '127.0.0.1';
server.listen(port, host, () => console.log(`tenentis dev server on http://${host}:${port} (auth: ${verifier.name})`));

const shutdown = (): void => {
  server.close(() => void Promise.all([appPool.end(), authzPool.end()]).then(() => process.exit(0)));
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
