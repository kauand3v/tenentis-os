import { cp, mkdtemp, appendFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MIGRATIONS_DIR, runMigrations } from '../../src/db/migrate.ts';
import { assertPoolRole } from '../../src/db/pools.ts';
import { withTenantTransaction } from '../../src/db/tenant-transaction.ts';
import * as contacts from '../../src/modules/contacts/repository.ts';
import { asAppWithRawContext, createTwoTenantWorld, openPools, rawClient, urls, type Pools, type TwoTenantWorld } from '../support/fixtures.ts';

let pools: Pools;
let world: TwoTenantWorld;
let app: pg.Client;
let authz: pg.Client;
let admin: pg.Client;
let migrator: pg.Client;

beforeAll(async () => {
  pools = openPools();
  world = await createTwoTenantWorld(pools);
  const ctxA = await world.contextFor(world.alice, world.tenantA);
  await withTenantTransaction(pools.app, ctxA, (s) => contacts.createContact(s, { displayName: 'privilege probe' }));
  [app, authz, admin, migrator] = await Promise.all([rawClient('app'), rawClient('authz'), rawClient('admin'), rawClient('migrator')]);
});

afterAll(async () => {
  await Promise.all([app, authz, admin, migrator].map((c) => c?.end()));
  await pools?.end();
});

const DENIED = { code: '42501' };

describe('role attributes', () => {
  it.each(['tenentis_app', 'tenentis_authz', 'tenentis_admin', 'tenentis_migrator'])(
    '%s is not superuser, cannot bypass RLS, create roles or databases',
    async (role) => {
      const { rows } = await migrator.query(
        'SELECT rolsuper, rolbypassrls, rolcreaterole, rolcreatedb, rolreplication FROM pg_roles WHERE rolname = $1',
        [role],
      );
      expect(rows[0]).toEqual({ rolsuper: false, rolbypassrls: false, rolcreaterole: false, rolcreatedb: false, rolreplication: false });
    },
  );

  it('no Tenentis role is a member of another role', async () => {
    const { rows } = await migrator.query(
      `SELECT m.rolname FROM pg_auth_members am JOIN pg_roles m ON m.oid = am.member
        WHERE m.rolname LIKE 'tenentis\\_%'`,
    );
    expect(rows).toEqual([]);
  });

  it('assertPoolRole accepts the app pool and rejects a pool connected as another role', async () => {
    await expect(assertPoolRole(pools.app, 'app')).resolves.toBeUndefined();
    await expect(assertPoolRole(pools.admin, 'app')).rejects.toThrow(/must connect as tenentis_app/);
  });
});

describe('ownership and RLS coverage', () => {
  it('the application role owns no objects', async () => {
    const { rows } = await migrator.query(
      `SELECT c.relname FROM pg_class c JOIN pg_roles r ON r.oid = c.relowner WHERE r.rolname = 'tenentis_app'`,
    );
    expect(rows).toEqual([]);
  });

  it('every table in the tenentis schema (except migration bookkeeping) has ENABLE and FORCE RLS', async () => {
    const { rows } = await migrator.query(
      `SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'tenentis' AND c.relkind = 'r' AND c.relname <> 'schema_migrations'`,
    );
    expect(rows.length).toBeGreaterThanOrEqual(7);
    for (const r of rows) expect(r, r.relname).toMatchObject({ relrowsecurity: true, relforcerowsecurity: true });
  });

  it('every table with a tenant_id column has an app-role policy bound to the tenant context', async () => {
    const { rows } = await migrator.query(
      `SELECT c.relname,
              EXISTS (SELECT 1 FROM pg_policies p
                       WHERE p.schemaname = 'tenentis' AND p.tablename = c.relname
                         AND 'tenentis_app' = ANY (p.roles)
                         AND p.qual LIKE '%current_tenant_id()%') AS has_policy
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         JOIN pg_attribute a ON a.attrelid = c.oid AND a.attname = 'tenant_id'
        WHERE n.nspname = 'tenentis' AND c.relkind = 'r'`,
    );
    expect(rows.length).toBeGreaterThanOrEqual(5);
    for (const r of rows) expect(r, r.relname).toMatchObject({ has_policy: true });
  });
});

describe('the application role cannot bypass RLS or escalate', () => {
  it('cannot disable RLS on a table', async () => {
    await expect(app.query('ALTER TABLE tenentis.contacts DISABLE ROW LEVEL SECURITY')).rejects.toMatchObject(DENIED);
    await expect(app.query('ALTER TABLE tenentis.contacts NO FORCE ROW LEVEL SECURITY')).rejects.toMatchObject(DENIED);
  });

  it('cannot drop or replace a policy', async () => {
    await expect(app.query('DROP POLICY tenant_isolation ON tenentis.contacts')).rejects.toMatchObject(DENIED);
    await expect(
      app.query('CREATE POLICY open_all ON tenentis.contacts FOR ALL TO tenentis_app USING (true)'),
    ).rejects.toMatchObject(DENIED);
  });

  it('cannot turn row_security off to read around policies', async () => {
    await expect(
      asAppWithRawContext(app, world.tenantA.id, null, async () => {
        await app.query('SET LOCAL row_security = off');
        return app.query('SELECT * FROM tenentis.contacts');
      }),
    ).rejects.toMatchObject(DENIED); // "query would be affected by row-level security policy"
  });

  it('cannot assume another role', async () => {
    for (const role of ['tenentis_migrator', 'tenentis_admin', 'tenentis_authz', 'postgres']) {
      await expect(app.query(`SET ROLE ${role}`), role).rejects.toMatchObject(DENIED);
    }
  });

  it('cannot create roles, grant itself roles, or alter its own attributes', async () => {
    await expect(app.query("CREATE ROLE evil LOGIN PASSWORD 'x'")).rejects.toMatchObject(DENIED);
    await expect(app.query('GRANT tenentis_admin TO tenentis_app')).rejects.toMatchObject(DENIED);
    await expect(app.query('ALTER ROLE tenentis_app BYPASSRLS')).rejects.toMatchObject(DENIED);
  });

  it('cannot create objects in the tenentis or public schema', async () => {
    await expect(app.query('CREATE TABLE tenentis.shadow (id int)')).rejects.toMatchObject(DENIED);
    await expect(app.query('CREATE TABLE public.shadow (id int)')).rejects.toMatchObject(DENIED);
    await expect(
      app.query('CREATE FUNCTION public.f() RETURNS int LANGUAGE sql AS $$ SELECT 1 $$'),
    ).rejects.toMatchObject(DENIED);
  });

  it('cannot grant table privileges to others (PostgreSQL warns and grants nothing)', async () => {
    await app.query('GRANT SELECT ON tenentis.contacts TO tenentis_authz');
    const { rows } = await migrator.query(
      "SELECT has_table_privilege('tenentis_authz', 'tenentis.contacts', 'SELECT') AS granted",
    );
    expect(rows[0].granted).toBe(false);
  });

  it('cannot truncate tenant tables or tamper with audit history', async () => {
    await expect(app.query('TRUNCATE tenentis.contacts')).rejects.toMatchObject(DENIED);
    await expect(app.query('DELETE FROM tenentis.audit_events')).rejects.toMatchObject(DENIED);
    await expect(app.query("UPDATE tenentis.audit_events SET event_type = 'x.y'")).rejects.toMatchObject(DENIED);
  });

  it('cannot read subjects or migration bookkeeping, or run migrator-only functions', async () => {
    await expect(app.query('SELECT * FROM tenentis.subjects')).rejects.toMatchObject(DENIED);
    await expect(app.query('SELECT * FROM tenentis.schema_migrations')).rejects.toMatchObject(DENIED);
    await expect(app.query("SELECT tenentis.apply_tenant_isolation('tenentis.contacts')")).rejects.toMatchObject(DENIED);
  });

  it('cannot modify tenants, subjects or memberships (provisioning is admin-only)', async () => {
    await expect(
      asAppWithRawContext(app, world.tenantA.id, null, () =>
        app.query("UPDATE tenentis.tenants SET status = 'active' WHERE id = $1", [world.tenantA.id]),
      ),
    ).rejects.toMatchObject(DENIED);
    await expect(
      asAppWithRawContext(app, world.tenantA.id, null, () =>
        app.query("INSERT INTO tenentis.memberships (tenant_id, subject_id, role) VALUES ($1, $2, 'owner')", [
          world.tenantA.id,
          world.bob.subjectId,
        ]),
      ),
    ).rejects.toMatchObject(DENIED);
  });
});

describe('separation between authz, admin, app and migrator', () => {
  it('the authz role is read-only and has no access to module data', async () => {
    await expect(
      authz.query("INSERT INTO tenentis.memberships (tenant_id, subject_id, role) VALUES ($1, $2, 'owner')", [
        world.tenantB.id,
        world.alice.subjectId,
      ]),
    ).rejects.toMatchObject(DENIED);
    await expect(authz.query('SELECT * FROM tenentis.contacts')).rejects.toMatchObject(DENIED);
  });

  it('the admin role can provision but cannot read module business data', async () => {
    await expect(admin.query('SELECT * FROM tenentis.contacts')).rejects.toMatchObject(DENIED);
    await expect(admin.query('SELECT * FROM tenentis.field_definitions')).rejects.toMatchObject(DENIED);
  });

  it('audit history is immutable for the owner and even for a superuser', async () => {
    // The owner sees no rows (FORCE RLS, no owner policy), so UPDATE/DELETE touch nothing.
    expect((await migrator.query("UPDATE tenentis.audit_events SET event_type = 'x.y'")).rowCount).toBe(0);
    expect((await migrator.query('DELETE FROM tenentis.audit_events')).rowCount).toBe(0);
    await expect(migrator.query('TRUNCATE tenentis.audit_events')).rejects.toMatchObject(DENIED);
    // A superuser bypasses RLS, but the append-only triggers still reject changes.
    const su = await rawClient('privileged');
    try {
      expect((await su.query('SELECT count(*)::int AS n FROM tenentis.audit_events')).rows[0].n).toBeGreaterThan(0);
      await expect(su.query("UPDATE tenentis.audit_events SET event_type = 'x.y'")).rejects.toMatchObject(DENIED);
      await expect(su.query('DELETE FROM tenentis.audit_events')).rejects.toMatchObject(DENIED);
      await expect(su.query('TRUNCATE tenentis.audit_events')).rejects.toMatchObject(DENIED);
    } finally {
      await su.end();
    }
  });

  it('FORCE RLS applies to the owner: the migrator sees no tenant rows through ordinary queries', async () => {
    const { rows } = await migrator.query('SELECT count(*)::int AS n FROM tenentis.contacts');
    expect(rows[0].n).toBe(0);
  });

  it('the migrator cannot create roles or become superuser', async () => {
    await expect(migrator.query("CREATE ROLE evil2 LOGIN PASSWORD 'x'")).rejects.toMatchObject(DENIED);
    await expect(migrator.query('ALTER ROLE tenentis_migrator SUPERUSER')).rejects.toMatchObject(DENIED);
  });

  it('migrations refuse to run with application credentials', async () => {
    await expect(runMigrations(urls().app)).rejects.toThrow(/must run as tenentis_migrator/);
  });

  it('an applied migration that was edited afterwards is refused', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'tenentis-migrations-'));
    await cp(MIGRATIONS_DIR, dir, { recursive: true });
    await appendFile(join(dir, '0003_example_contacts_module.sql'), '\n-- tampered\n');
    await expect(runMigrations(urls().migrator, dir)).rejects.toThrow(/was modified after being applied/);
  });

  it('re-running migrations is a no-op', async () => {
    const result = await runMigrations(urls().migrator);
    expect(result.applied).toEqual([]);
  });
});
