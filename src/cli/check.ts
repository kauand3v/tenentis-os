/**
 * pnpm db:check
 *
 * Operational checks of the database: schema version, invalid indexes, roles,
 * timeouts, transaction age, connections. Changes nothing. Run it after a
 * deployment, after a restore and on a schedule.
 *
 * Required environment: TENENTIS_MIGRATOR_DATABASE_URL. Exit codes: 0 nothing
 * failed (checks it could not complete are listed), 1 a check failed.
 */
import { loadSecretFiles } from '../config/secret-files.ts';
import { assertSecureDatabaseConfig, describeStartupFailure } from '../config/startup-gate.ts';
import { checkDatabase } from '../db/check.ts';
import { databaseUrlFromEnv, ROLE_ENV } from '../db/pools.ts';

try {
  loadSecretFiles();
  assertSecureDatabaseConfig([ROLE_ENV.migrator]);
  const checks = await checkDatabase(databaseUrlFromEnv('migrator'));
  for (const c of checks) console.log(`${c.status.toUpperCase().padEnd(10)}  ${c.name.padEnd(17)}  ${c.detail}`);
  const count = (status: string): number => checks.filter((c) => c.status === status).length;
  console.log(`${count('pass')} passed, ${count('fail')} failed, ${count('incomplete')} incomplete`);
  if (count('fail') > 0) process.exitCode = 1;
} catch (error) {
  console.error(`db:check: ${describeStartupFailure(error)}`);
  process.exitCode = 1;
}
