/**
 * pnpm worker
 *
 * Executes background jobs. Runs next to the API server, in any number of
 * processes. Required environment: TENENTIS_WORKER_DATABASE_URL,
 * TENENTIS_APP_DATABASE_URL, TENENTIS_AUTHZ_DATABASE_URL (with
 * sslmode=verify-full in production) and TENENTIS_JOB_SIGNING_KEYS. Optional
 * settings, with their defaults: src/config/server-settings.ts.
 *
 * With TENENTIS_OPS_PORT it serves /livez, /readyz and /metrics.
 */
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { loadSecretFiles } from '../config/secret-files.ts';
import { readServerSettings } from '../config/server-settings.ts';
import { assertSecureWorkerConfig, describeStartupFailure } from '../config/startup-gate.ts';
import { assertEncryptedSession, assertPoolRole, createPool, databaseUrlFromEnv, pingPool, type DatabaseRole } from '../db/pools.ts';
import { createOpsServer, createReadiness } from '../http/health.ts';
import { shutDown } from '../http/lifecycle.ts';
import { MembershipAuthorizer } from '../identity/authorizer.ts';
import { JobWorker } from '../jobs/worker.ts';
import { contactJobHandlers } from '../modules/contacts/jobs.ts';
import { TenentisMetrics } from '../observability/instruments.ts';
import { createLogger } from '../observability/logger.ts';

async function start(): Promise<void> {
  loadSecretFiles();
  const mode = assertSecureWorkerConfig();
  const { settings } = readServerSettings();
  const log = createLogger({ level: settings.logLevel, fields: { process: 'worker' } });
  const metrics = new TenentisMetrics();
  const openPool = async (role: DatabaseRole, max: number) => {
    const pool = createPool(role, {
      connectionString: databaseUrlFromEnv(role),
      max,
      onIdleClientError: () => metrics.databaseError(role, 'idle'),
      onConnectError: () => metrics.databaseError(role, 'connect'),
    });
    metrics.watchPool(role, pool);
    await assertPoolRole(pool, role);
    if (mode === 'production') await assertEncryptedSession(pool, role);
    return pool;
  };
  const workerPool = await openPool('worker', 2);
  const appPool = await openPool('app', settings.workerConcurrency);
  const authzPool = await openPool('authz', 2);

  const worker = new JobWorker({
    workerPool, appPool, authorizer: new MembershipAuthorizer(authzPool), keys: settings.jobSigningKeys, handlers: contactJobHandlers,
    concurrency: settings.workerConcurrency, leaseSeconds: settings.workerLeaseSeconds, log, metrics,
  });
  const readiness = createReadiness({
    checks: { worker: () => pingPool(workerPool), app: () => pingPool(appPool), authz: () => pingPool(authzPool) },
    onChange: (ready, failed) => (ready ? log.info('ready') : log.error('not ready', { failed })),
  });
  const servers: Server[] = [];
  if (settings.opsPort !== null) {
    metrics.watchProcess();
    const ops = createOpsServer({ metrics: metrics.registry, readiness });
    await new Promise<void>((resolve, reject) => ops.once('error', reject).listen(settings.opsPort!, settings.opsHost, resolve));
    servers.push(ops);
    log.info(`operations port on http://${settings.opsHost}:${(ops.address() as AddressInfo).port}`);
  }
  worker.start();
  log.info(`tenentis worker started (mode: ${mode}, handlers: ${Object.keys(contactJobHandlers).join(', ')})`);

  let stopping = false;
  const stop = (signal: string): void => {
    if (stopping) process.exit(1);
    stopping = true;
    log.info('shutting down', { signal });
    void shutDown({
      servers, readiness, deadlineMs: settings.shutdownDeadlineMs,
      // Jobs cut off by the deadline are rolled back, and return when their lease expires.
      close: async () => {
        await worker.stop();
        await Promise.all([workerPool.end(), appPool.end(), authzPool.end()]);
      },
      onPhase: (phase) => log[phase === 'forced' ? 'warn' : 'info']('shutdown', { phase }),
    }).then((outcome) => process.exit(outcome === 'clean' ? 0 : 1));
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

try {
  await start();
} catch (error) {
  console.error(`tenentis worker refused to start: ${describeStartupFailure(error)}`);
  process.exit(1);
}
