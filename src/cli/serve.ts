/**
 * node src/cli/serve.ts (pnpm dev:serve with a local .env)
 *
 * Reference server. It refuses to start, before it opens or accepts any
 * connection, unless the configuration is safe for the runtime mode
 * (src/config/startup-gate.ts). An unset NODE_ENV means production.
 *
 * TENENTIS_AUTH selects how callers are authenticated:
 *   oidc              access tokens of the provider in TENENTIS_OIDC_ISSUER for
 *                     TENENTIS_OIDC_AUDIENCE (see docs/authentication.md); the
 *                     only mode production accepts
 *   static            DEVELOPMENT ONLY tokens from TENENTIS_DEV_TOKENS, as
 *                     "token:issuer:subject" entries separated by commas; the
 *                     default outside production
 * Required environment: TENENTIS_APP_DATABASE_URL, TENENTIS_AUTHZ_DATABASE_URL
 * (with sslmode=verify-full in production) and the settings of the selected
 * mode. Optional: PORT (default 3000), HOST (default 127.0.0.1).
 */
import type { AddressInfo } from 'node:net';
import { assertSecureServerConfig, describeStartupFailure } from '../config/startup-gate.ts';
import { assertEncryptedSession, assertPoolRole, createPool, databaseUrlFromEnv } from '../db/pools.ts';
import { TenantBoundary } from '../http/boundary.ts';
import { createTenentisServer } from '../http/server.ts';
import { verifierFromEnv } from '../identity/adapters/verifier-from-env.ts';
import { MembershipAuthorizer } from '../identity/authorizer.ts';

async function start(): Promise<void> {
  const mode = assertSecureServerConfig();
  const verifier = await verifierFromEnv();
  const onIdleClientError = (error: Error): void => console.error(`idle database connection lost: ${error.message}`);
  const appPool = createPool('app', { connectionString: databaseUrlFromEnv('app'), onIdleClientError });
  const authzPool = createPool('authz', { connectionString: databaseUrlFromEnv('authz'), max: 5, onIdleClientError });
  await assertPoolRole(appPool, 'app');
  await assertPoolRole(authzPool, 'authz');
  if (mode === 'production') {
    await assertEncryptedSession(appPool, 'app');
    await assertEncryptedSession(authzPool, 'authz');
  }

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
  const port = Number(process.env.PORT || 3000);
  const host = process.env.HOST || '127.0.0.1'; // an empty HOST would listen on every address
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(port, host, resolve));
  const { port: boundPort } = server.address() as AddressInfo;
  console.log(`tenentis server on http://${host}:${boundPort} (mode: ${mode}, auth: ${verifier.name})`);

  const shutdown = (): void => {
    server.close(() => void Promise.all([appPool.end(), authzPool.end()]).then(() => process.exit(0)));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

try {
  await start();
} catch (error) {
  console.error(`tenentis server refused to start: ${describeStartupFailure(error)}`);
  // Exiting also closes whatever was already open, such as a database pool.
  process.exit(1);
}
