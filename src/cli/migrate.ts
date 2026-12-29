/**
 * pnpm db:migrate             applies pending migrations as tenentis_migrator
 * pnpm db:migrate --status    lists applied and pending ones; exit code 4 when some are pending
 * pnpm db:migrate --dry-run   applies the pending ones and rolls back; takes the same locks as a real run
 *
 * Required environment: TENENTIS_MIGRATOR_DATABASE_URL. In production (also when
 * NODE_ENV is unset) the URL must use sslmode=verify-full.
 */
import { loadSecretFiles } from '../config/secret-files.ts';
import { assertSecureDatabaseConfig, describeStartupFailure } from '../config/startup-gate.ts';
import { dryRunMigrations, migrationStatus, runMigrations } from '../db/migrate.ts';
import { databaseUrlFromEnv, ROLE_ENV } from '../db/pools.ts';

try {
  loadSecretFiles();
  assertSecureDatabaseConfig([ROLE_ENV.migrator]);
} catch (error) {
  console.error(`db:migrate refused to run: ${describeStartupFailure(error)}`);
  process.exit(1);
}

const [option, ...rest] = process.argv.slice(2);
try {
  if (rest.length > 0 || ![undefined, '--status', '--dry-run'].includes(option)) {
    console.error('usage: pnpm db:migrate [--status | --dry-run]');
    process.exitCode = 2;
  } else if (option === '--status') {
    const { applied, pending } = await migrationStatus(databaseUrlFromEnv('migrator'));
    for (const name of applied) console.log(`applied  ${name}`);
    for (const name of pending) console.log(`pending  ${name}`);
    if (pending.length > 0) process.exitCode = 4;
  } else if (option === '--dry-run') {
    const timings = await dryRunMigrations(databaseUrlFromEnv('migrator'));
    for (const t of timings) console.log(`would apply  ${t.name} (${t.ms} ms)`);
    console.log(`dry run complete: ${timings.length} pending, everything was rolled back`);
  } else {
    const result = await runMigrations(databaseUrlFromEnv('migrator'));
    for (const name of result.applied) console.log(`applied  ${name}`);
    for (const name of result.skipped) console.log(`current  ${name}`);
    console.log(`migrations complete (${result.applied.length} applied, ${result.skipped.length} already applied)`);
  }
} catch (error) {
  console.error(`db:migrate: ${describeStartupFailure(error)}`);
  process.exitCode = 1;
}
