/**
 * pnpm demo:isolation [--json]
 *
 * DEVELOPMENT / DEMONSTRATION ONLY. Runs the tenant isolation evidence report
 * (src/demo/isolation-evidence.ts) with synthetic data and exits non-zero if
 * any property fails.
 *
 * Two ways to run it:
 *
 *  1. Disposable database (recommended for a first look; needs only a local
 *     PostgreSQL 16 superuser URL):
 *       TENENTIS_DEMO_DATABASE_ADMIN_URL=postgres://postgres:...@127.0.0.1:54329/postgres
 *     Creates a uniquely named database, bootstraps the roles with random
 *     passwords, applies the migrations, runs the report and drops the
 *     database. NOTE: PostgreSQL roles are cluster-wide, so this resets the
 *     passwords of the tenentis_* roles on that server. Use a throwaway server
 *     (e.g. `docker compose up -d postgres`), not one whose tenentis_* passwords
 *     you rely on. Non-local hosts are refused.
 *
 *  2. Existing migrated database (after `pnpm db:bootstrap && pnpm db:migrate`):
 *       TENENTIS_APP_DATABASE_URL, TENENTIS_AUTHZ_DATABASE_URL, TENENTIS_ADMIN_DATABASE_URL
 *     Adds two synthetic demo tenants (unique slugs) to that database. Never
 *     point this at production.
 */
import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { isProduction, refuseDeclaredProduction } from '../config/runtime-mode.ts';
import { runBootstrap } from '../db/bootstrap.ts';
import { runMigrations } from '../db/migrate.ts';
import { ROLE_ENV } from '../db/pools.ts';
import { connectionHost } from '../db/target-host.ts';
import { formatEvidenceReport, runIsolationEvidence, type EvidenceReport, type EvidenceUrls } from '../demo/isolation-evidence.ts';

const LOCAL_HOSTS = ['localhost', '127.0.0.1', '::1', '[::1]', 'postgres'];

function fail(message: string): never {
  console.error(`demo:isolation: ${message}`);
  process.exit(2);
}

function withDatabase(url: string, database: string, user?: string, password?: string): string {
  const u = new URL(url);
  u.pathname = `/${database}`;
  if (user !== undefined) u.username = user;
  if (password !== undefined) u.password = password;
  return u.toString();
}

async function runDisposable(adminUrl: string): Promise<EvidenceReport> {
  let host: string;
  try {
    host = connectionHost(new URL(adminUrl).toString());
  } catch {
    fail('TENENTIS_DEMO_DATABASE_ADMIN_URL is not a valid postgres:// URL');
  }
  if (!LOCAL_HOSTS.includes(host)) {
    fail(`refusing to create a disposable database on non-local host "${host}"`);
  }

  // Identifier generated locally from hex characters only.
  const database = `tenentis_demo_${randomBytes(6).toString('hex')}`;
  const server = new pg.Client({ connectionString: adminUrl, application_name: 'tenentis-demo-setup' });
  try {
    await server.connect();
  } catch (e) {
    fail(`cannot connect with TENENTIS_DEMO_DATABASE_ADMIN_URL (${(e as Error).message}). Is PostgreSQL running? Try: docker compose up -d postgres`);
  }
  const version = Number((await server.query<{ v: string }>("SELECT current_setting('server_version_num') AS v")).rows[0]?.v ?? 0);
  if (version < 140000) {
    await server.end();
    fail(`PostgreSQL 14 or newer is required (server_version_num=${version})`);
  }
  await server.query(`CREATE DATABASE ${database}`); // lint-allow: identifier is locally generated hex (CREATE DATABASE takes no bind parameters)
  await server.end();

  try {
    const pw = () => randomBytes(24).toString('base64url');
    const passwords = { migrator: pw(), app: pw(), authz: pw(), admin: pw() };
    await runBootstrap(withDatabase(adminUrl, database), passwords);
    await runMigrations(withDatabase(adminUrl, database, 'tenentis_migrator', passwords.migrator));
    return await runIsolationEvidence({
      app: withDatabase(adminUrl, database, 'tenentis_app', passwords.app),
      authz: withDatabase(adminUrl, database, 'tenentis_authz', passwords.authz),
      admin: withDatabase(adminUrl, database, 'tenentis_admin', passwords.admin),
    });
  } finally {
    const c = new pg.Client({ connectionString: adminUrl, application_name: 'tenentis-demo-teardown' });
    await c.connect();
    await c.query(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`); // lint-allow: locally generated hex identifier
    await c.end();
  }
}

async function main(): Promise<void> {
  try {
    refuseDeclaredProduction('the isolation demo');
  } catch (error) {
    fail((error as Error).message);
  }
  const json = process.argv.includes('--json');

  let report: EvidenceReport;
  const adminUrl = process.env.TENENTIS_DEMO_DATABASE_ADMIN_URL;
  if (adminUrl) {
    report = await runDisposable(adminUrl);
  } else {
    // An existing database may be anywhere, so here an unset NODE_ENV counts as production.
    if (isProduction()) fail('set NODE_ENV=development to add synthetic tenants to an existing database');
    const missing = (['app', 'authz', 'admin'] as const).filter((r) => !process.env[ROLE_ENV[r]]).map((r) => ROLE_ENV[r]);
    if (missing.length > 0) {
      fail(
        'set TENENTIS_DEMO_DATABASE_ADMIN_URL (disposable database on a local throwaway server) ' +
          `or the role URLs of an existing migrated database (missing: ${missing.join(', ')}). See docs/quickstart.md.`,
      );
    }
    const urls: EvidenceUrls = {
      app: process.env[ROLE_ENV.app]!,
      authz: process.env[ROLE_ENV.authz]!,
      admin: process.env[ROLE_ENV.admin]!,
    };
    report = await runIsolationEvidence(urls);
  }

  console.log(json ? JSON.stringify(report, null, 2) : formatEvidenceReport(report));
  process.exitCode = report.passed ? 0 : 1;
}

await main();
