import { randomBytes } from 'node:crypto';
import pg from 'pg';
import type { TestProject } from 'vitest/node';
import { runBootstrap } from '../../src/db/bootstrap.ts';
import { runMigrations } from '../../src/db/migrate.ts';
import { connectionHost } from '../../src/db/target-host.ts';

/**
 * Creates a fresh, uniquely named database on a DISPOSABLE PostgreSQL server,
 * bootstraps the Tenentis roles with random passwords, applies all migrations
 * as tenentis_migrator, and hands per-role connection URLs to the tests.
 *
 * TENENTIS_TEST_DATABASE_ADMIN_URL must point to a privileged account on a
 * throwaway server (docker compose service, CI service container). The gate
 * fails, it does not skip, when the variable is missing. Non-local hosts are
 * refused unless TENENTIS_TEST_ALLOW_REMOTE_DB=1, to avoid running against a
 * shared or production server by accident.
 *
 * Optional: TENENTIS_TEST_POOLER_URL (e.g. postgres://127.0.0.1:6432) routes the
 * RUNTIME roles (app, authz, admin) through a connection pooler such as
 * PgBouncer in transaction mode that fronts the same server. Bootstrap,
 * migrations and privileged assertions stay on the direct connection. The
 * pooler must be able to authenticate the tenentis_* roles (e.g. PgBouncer
 * auth_query); see docs/testing.md.
 *
 * Note: PostgreSQL roles are cluster-wide. Bootstrap resets the Tenentis role
 * passwords, so do not point two concurrent test runs at the same server.
 */
export interface TestDatabaseUrls {
  admin: string;
  app: string;
  authz: string;
  members: string;
  worker: string;
  eraser: string;
  migrator: string;
  privileged: string;
  database: string;
  /** True when runtime roles connect through TENENTIS_TEST_POOLER_URL. */
  pooled: boolean;
}

declare module 'vitest' {
  export interface ProvidedContext {
    tenentisDb: TestDatabaseUrls;
  }
}

function withDatabase(url: string, database: string, user?: string, password?: string, via?: string): string {
  const u = new URL(url);
  if (via !== undefined) {
    const p = new URL(via);
    u.hostname = p.hostname;
    u.port = p.port;
  }
  u.pathname = `/${database}`;
  if (user !== undefined) u.username = user;
  if (password !== undefined) u.password = password;
  return u.toString();
}

export default async function setup(project: TestProject): Promise<() => Promise<void>> {
  const adminUrl = process.env.TENENTIS_TEST_DATABASE_ADMIN_URL;
  if (!adminUrl) {
    throw new Error(
      'TENENTIS_TEST_DATABASE_ADMIN_URL is required for the tenant security gate ' +
        '(privileged URL of a disposable PostgreSQL server, e.g. from `docker compose up -d postgres`).',
    );
  }
  const host = connectionHost(adminUrl);
  if (!['localhost', '127.0.0.1', '::1', 'postgres'].includes(host) && process.env.TENENTIS_TEST_ALLOW_REMOTE_DB !== '1') {
    throw new Error(`refusing to run security tests against non-local host "${host}"`);
  }

  const poolerUrl = process.env.TENENTIS_TEST_POOLER_URL || undefined;
  if (poolerUrl) {
    const ph = connectionHost(poolerUrl);
    if (!['localhost', '127.0.0.1', '::1', 'pgbouncer'].includes(ph) && process.env.TENENTIS_TEST_ALLOW_REMOTE_DB !== '1') {
      throw new Error(`refusing to run security tests through non-local pooler "${ph}"`);
    }
  }

  const database = `tenentis_test_${randomBytes(6).toString('hex')}`;
  const server = new pg.Client({ connectionString: adminUrl });
  await server.connect();
  // Identifier is generated locally from hex characters only.
  await server.query(`CREATE DATABASE ${database}`);
  await server.end();

  const pw = () => randomBytes(24).toString('base64url');
  const passwords = { migrator: pw(), app: pw(), authz: pw(), admin: pw(), members: pw(), worker: pw(), eraser: pw() };
  const privileged = withDatabase(adminUrl, database);
  await runBootstrap(privileged, passwords);
  await runMigrations(withDatabase(adminUrl, database, 'tenentis_migrator', passwords.migrator));

  project.provide('tenentisDb', {
    admin: withDatabase(adminUrl, database, 'tenentis_admin', passwords.admin, poolerUrl),
    app: withDatabase(adminUrl, database, 'tenentis_app', passwords.app, poolerUrl),
    authz: withDatabase(adminUrl, database, 'tenentis_authz', passwords.authz, poolerUrl),
    members: withDatabase(adminUrl, database, 'tenentis_members', passwords.members, poolerUrl),
    worker: withDatabase(adminUrl, database, 'tenentis_worker', passwords.worker, poolerUrl),
    eraser: withDatabase(adminUrl, database, 'tenentis_eraser', passwords.eraser, poolerUrl),
    migrator: withDatabase(adminUrl, database, 'tenentis_migrator', passwords.migrator),
    privileged,
    database,
    pooled: poolerUrl !== undefined,
  });

  return async () => {
    if (process.env.TENENTIS_TEST_KEEP_DB === '1') return;
    const c = new pg.Client({ connectionString: adminUrl });
    await c.connect();
    await c.query(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`);
    await c.end();
  };
}
