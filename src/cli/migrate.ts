/**
 * pnpm db:migrate
 *
 * Applies pending migrations as tenentis_migrator.
 * Required environment: TENENTIS_MIGRATOR_DATABASE_URL
 */
import { runMigrations } from '../db/migrate.ts';
import { databaseUrlFromEnv } from '../db/pools.ts';

const result = await runMigrations(databaseUrlFromEnv('migrator'));
for (const name of result.applied) console.log(`applied  ${name}`);
for (const name of result.skipped) console.log(`current  ${name}`);
console.log(`migrations complete (${result.applied.length} applied, ${result.skipped.length} already applied)`);
