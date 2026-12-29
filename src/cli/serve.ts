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
 * mode. Optional settings, with their defaults: src/config/server-settings.ts.
 *
 * Output is one JSON object per line. SIGTERM or SIGINT stops it in order
 * (src/http/lifecycle.ts); a second signal stops it at once.
 */
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { loadSecretFiles } from '../config/secret-files.ts';
import { readServerSettings } from '../config/server-settings.ts';
import { assertSecureServerConfig, describeStartupFailure } from '../config/startup-gate.ts';
import { assertEncryptedSession, assertPoolRole, createPool, databaseUrlFromEnv, pingPool, ROLE_ENV, type DatabaseRole } from '../db/pools.ts';
import { TenantBoundary } from '../http/boundary.ts';
import { createOpsServer, createReadiness } from '../http/health.ts';
import { shutDown } from '../http/lifecycle.ts';
import { createTenentisServer } from '../http/server.ts';
import { verifierFromEnv } from '../identity/adapters/verifier-from-env.ts';
import { MembershipAuthorizer } from '../identity/authorizer.ts';
import { InvitationAcceptance } from '../tenancy/invitation-acceptance.ts';
import { JobQueue } from '../jobs/queue.ts';
import { RateLimits } from '../limits/policy.ts';
import { TenentisMetrics } from '../observability/instruments.ts';
import { createLogger } from '../observability/logger.ts';

async function start(): Promise<void> {
  loadSecretFiles();
  const mode = assertSecureServerConfig();
  const { settings } = readServerSettings();
  const log = createLogger({ level: settings.logLevel });
  const metrics = new TenentisMetrics();
  const verifier = await verifierFromEnv();

  const openPool = async (role: DatabaseRole, max: number) => {
    const pool = createPool(role, {
      connectionString: databaseUrlFromEnv(role),
      max,
      onIdleClientError: (error) => {
        metrics.databaseError(role, 'idle');
        log.warn('idle database connection lost', { pool: role, error });
      },
      onConnectError: () => metrics.databaseError(role, 'connect'),
    });
    metrics.watchPool(role, pool);
    await assertPoolRole(pool, role);
    if (mode === 'production') await assertEncryptedSession(pool, role);
    return pool;
  };
  const appPool = await openPool('app', settings.appPoolSize);
  const authzPool = await openPool('authz', settings.authzPoolSize);

  // Optional: without this URL the API has no member management.
  const membersPool = process.env[ROLE_ENV.members] ? await openPool('members', settings.membersPoolSize) : null;
  const pools = [appPool, authzPool, ...(membersPool ? [membersPool] : [])];

  const readiness = createReadiness({
    checks: { app: () => pingPool(appPool), authz: () => pingPool(authzPool), ...(membersPool ? { members: () => pingPool(membersPool) } : {}) },
    onChange: (ready, failed) => (ready ? log.info('ready') : log.error('not ready', { failed })),
  });
  const server = createTenentisServer({
    boundary: new TenantBoundary({ verifier, authorizer: new MembershipAuthorizer(authzPool), appPool, ...(membersPool ? { membersPool } : {}) }),
    ...(membersPool ? { invitations: new InvitationAcceptance({ membersPool, authzPool }) } : {}),
    ...(settings.jobSigningKeys.length > 0 ? { jobs: new JobQueue(settings.jobSigningKeys) } : {}),
    onError: (error, { requestId }) => log.error('request failed', { requestId, error }),
    onRequest: (record) => (isProbe(record.route) ? log.debug('request', { ...record }) : log.info('request', { ...record })),
    rateLimits: new RateLimits(settings.rateLimits),
    trustedProxyHops: settings.trustedProxyHops,
    metrics,
    readiness,
    maxInFlight: settings.maxInFlight,
    maxConnections: settings.maxConnections,
    requestTimeoutMs: settings.requestTimeoutMs,
  });
  const servers = [server];
  const port = await listen(server, settings.port, settings.host);
  if (settings.opsPort !== null) {
    metrics.watchProcess();
    const ops = createOpsServer({ metrics: metrics.registry, readiness });
    servers.push(ops);
    log.info(`operations port on http://${settings.opsHost}:${await listen(ops, settings.opsPort, settings.opsHost)}`);
  }
  log.info(`tenentis server on http://${settings.host}:${port} (mode: ${mode}, auth: ${verifier.name})`);

  let stopping = false;
  const stop = (signal: string): void => {
    if (stopping) {
      log.warn('stopped at once by a second signal', { signal });
      process.exit(1);
    }
    stopping = true;
    log.info('shutting down', { signal });
    void shutDown({
      servers,
      readiness,
      delayMs: settings.shutdownDelayMs,
      deadlineMs: settings.shutdownDeadlineMs,
      close: () => Promise.all(pools.map((pool) => pool.end())),
      onPhase: (phase) => log[phase === 'forced' ? 'warn' : 'info']('shutdown', { phase }),
    }).then((outcome) => process.exit(outcome === 'clean' ? 0 : 1));
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

const isProbe = (route: string | null): boolean => route === '/healthz' || route === '/livez' || route === '/readyz';

async function listen(server: Server, port: number, host: string): Promise<number> {
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(port, host, resolve));
  return (server.address() as AddressInfo).port;
}

try {
  await start();
} catch (error) {
  console.error(`tenentis server refused to start: ${describeStartupFailure(error)}`);
  // Exiting also closes whatever was already open, such as a database pool.
  process.exit(1);
}
