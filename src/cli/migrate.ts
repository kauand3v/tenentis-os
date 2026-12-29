/**
 * pnpm db:migrate
 *
 * Applies pending migrations as tenentis_migrator.
 * Required environment: TENENTIS_MIGRATOR_DATABASE_URL. In production (also when
 * NODE_ENV is unset) the URL must use sslmode=verify-full.
 */
import { assertSecureDatabaseConfig, describeStartupFailure } from '../config/startup-gate.ts';
import { runMigrations } from '../db/migrate.ts';
import { databaseUrlFromEnv, ROLE_ENV } from '../db/pools.ts';

try {
  assertSecureDatabaseConfig([ROLE_ENV.migrator]);
} catch (error) {
  console.error(`db:migrate refused to run: ${describeStartupFailure(error)}`);
  process.exit(1);
}
const result = await runMigrations(databaseUrlFromEnv('migrator'));
for (const name of result.applied) console.log(`applied  ${name}`);
for (const name of result.skipped) console.log(`current  ${name}`);
console.log(`migrations complete (${result.applied.length} applied, ${result.skipped.length} already applied)`);
