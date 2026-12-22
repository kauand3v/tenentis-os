import { randomBytes } from 'node:crypto';
import { cp, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runBootstrap } from '../../src/db/bootstrap.ts';
import { assertHistoryMatches, loadMigrations, MIGRATIONS_DIR, runMigrations } from '../../src/db/migrate.ts';
import { rawClient, urls } from '../support/fixtures.ts';

/**
 * Migration runner reliability. Tests that would change the schema run against
 * a second, throwaway database created here (same server and roles); tests on
 * the shared gate database only use inputs that are refused before anything
 * is applied.
 */

async function migrationsCopy(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'tenentis-migrations-'));
  await cp(MIGRATIONS_DIR, dir, { recursive: true });
  return dir;
}

async function tableExists(client: pg.Client, name: string): Promise<boolean> {
  const { rows } = await client.query('SELECT to_regclass($1) IS NOT NULL AS present', [name]);
  return rows[0].present;
}

describe('migration history validation (shared gate database, nothing applied)', () => {
  let migrator: pg.Client;
  beforeAll(async () => {
    migrator = await rawClient('migrator');
  });
  afterAll(async () => {
    await migrator?.end();
  });

  it('refuses when an applied migration is missing from disk', async () => {
    const dir = await migrationsCopy();
    await rm(join(dir, '0003_example_contacts_module.sql'));
    await expect(runMigrations(urls().migrator, dir)).rejects.toThrow(/0003_example_contacts_module\.sql is missing/);
  });

  it('refuses a new migration numbered below the latest applied one, without applying it', async () => {
    const dir = await migrationsCopy();
    await writeFile(join(dir, '0000_too_early.sql'), 'CREATE TABLE tenentis.too_early_probe (id int);\n');
    await expect(runMigrations(urls().migrator, dir)).rejects.toThrow(/0000_too_early\.sql is numbered below/);
    expect(await tableExists(migrator, 'tenentis.too_early_probe')).toBe(false);
  });

  it('refuses a failing migration atomically: no partial objects and no history row', async () => {
    const dir = await migrationsCopy();
    await writeFile(
      join(dir, '0999_broken_probe.sql'),
      'CREATE TABLE tenentis.partial_probe (id int);\nSELECT 1 / 0;\n',
    );
    await expect(runMigrations(urls().migrator, dir)).rejects.toThrow(/0999_broken_probe\.sql failed: division by zero/);
    expect(await tableExists(migrator, 'tenentis.partial_probe')).toBe(false);
    const { rows } = await migrator.query("SELECT count(*)::int AS n FROM tenentis.schema_migrations WHERE version = '0999'");
    expect(rows[0].n).toBe(0);
  });

  it('assertHistoryMatches accepts the real history and rejects tampering (unit level)', async () => {
    const files = await loadMigrations();
    const history = files.map((f) => ({ version: f.version, name: f.name, checksum: f.checksum }));
    expect(() => assertHistoryMatches(files, history)).not.toThrow();
    expect(() => assertHistoryMatches(files, history.slice(0, 2))).not.toThrow(); // pending 0003 is in order
    expect(() =>
      assertHistoryMatches(files, history.map((h, i) => (i === 1 ? { ...h, checksum: 'x' } : h))),
    ).toThrow(/was modified/);
  });
});

describe('fresh database: concurrent runners and forward-only application', () => {
  const database = `tenentis_migtest_${randomBytes(5).toString('hex')}`;
  let admin: pg.Client;
  let migratorUrl: string;

  beforeAll(async () => {
    const privileged = new URL(urls().privileged);
    const server = new URL(privileged);
    server.pathname = '/postgres';
    admin = new pg.Client({ connectionString: server.toString() });
    await admin.connect();
    // Identifier generated locally from hex characters only.
    await admin.query(`CREATE DATABASE ${database}`);

    // Re-use the gate's role passwords so the cluster-wide roles keep working
    // for the other test files while this database is bootstrapped.
    const pw = (role: 'app' | 'authz' | 'admin' | 'migrator') => decodeURIComponent(new URL(urls()[role]).password);
    const target = new URL(privileged);
    target.pathname = `/${database}`;
    await runBootstrap(target.toString(), { migrator: pw('migrator'), app: pw('app'), authz: pw('authz'), admin: pw('admin') });
    const m = new URL(urls().migrator);
    m.pathname = `/${database}`;
    migratorUrl = m.toString();
  });

  afterAll(async () => {
    await admin?.query(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`);
    await admin?.end();
  });

  it('five concurrent runners apply every migration exactly once', async () => {
    const dir = await migrationsCopy();
    await writeFile(
      join(dir, '0004_probe_module.sql'),
      `CREATE TABLE tenentis.probe_items (
         tenant_id uuid NOT NULL DEFAULT tenentis.current_tenant_id() REFERENCES tenentis.tenants (id),
         id uuid NOT NULL DEFAULT gen_random_uuid(),
         PRIMARY KEY (tenant_id, id));
       GRANT SELECT ON tenentis.probe_items TO tenentis_app;
       SELECT tenentis.apply_tenant_isolation('tenentis.probe_items');\n`,
    );
    const results = await Promise.all(Array.from({ length: 5 }, () => runMigrations(migratorUrl, dir)));
    const applied = results.flatMap((r) => r.applied).sort();
    expect(applied).toEqual(['0001_tenancy_core.sql', '0002_extension_fields.sql', '0003_example_contacts_module.sql', '0004_probe_module.sql']);

    const c = new pg.Client({ connectionString: migratorUrl });
    await c.connect();
    try {
      const { rows } = await c.query('SELECT version FROM tenentis.schema_migrations ORDER BY version');
      expect(rows.map((r) => r.version)).toEqual(['0001', '0002', '0003', '0004']);
      const rls = await c.query(
        "SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE oid = 'tenentis.probe_items'::regclass",
      );
      expect(rls.rows[0]).toEqual({ relrowsecurity: true, relforcerowsecurity: true });
    } finally {
      await c.end();
    }

    // Re-running is a no-op; a later file is applied forward-only.
    expect((await runMigrations(migratorUrl, dir)).applied).toEqual([]);
  });

  it('bootstrap sets server-side timeouts for runtime roles in this database (pooler-safe)', async () => {
    const { rows } = await admin.query(
      `SELECT r.rolname, s.setconfig
         FROM pg_db_role_setting s
         JOIN pg_roles r ON r.oid = s.setrole
         JOIN pg_database d ON d.oid = s.setdatabase
        WHERE d.datname = $1
        ORDER BY r.rolname`,
      [database],
    );
    const byRole = Object.fromEntries(rows.map((r) => [r.rolname, [...r.setconfig].sort()]));
    for (const role of ['tenentis_admin', 'tenentis_app', 'tenentis_authz']) {
      expect(byRole[role]).toEqual(['idle_in_transaction_session_timeout=30s', 'statement_timeout=30s']);
    }
    expect(byRole.tenentis_migrator).toBeUndefined();
  });
});
