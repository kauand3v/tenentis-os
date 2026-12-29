import { randomBytes } from 'node:crypto';
import { cp, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runBootstrap } from '../../src/db/bootstrap.ts';
import { checkDatabase } from '../../src/db/check.ts';
import { dryRunMigrations, loadMigrations, migrationStatus, MIGRATIONS_DIR, runMigrations } from '../../src/db/migrate.ts';
import { createPool } from '../../src/db/pools.ts';
import { sql } from '../../src/db/sql.ts';
import { withTenantTransaction } from '../../src/db/tenant-transaction.ts';
import { DatabaseUnavailableError, TransactionRefusedError } from '../../src/errors.ts';
import { MembershipAuthorizer } from '../../src/identity/authorizer.ts';
import { createTrustedPrincipal } from '../../src/identity/principal.ts';
import { createContact, listContacts } from '../../src/modules/contacts/repository.ts';
import { createTwoTenantWorld, openPools, rawClient, urls, type Pools, type TwoTenantWorld } from '../support/fixtures.ts';

const V010 = ['0001', '0002', '0003'];

/** A second database on the same disposable server. Returns the URL of any role in it. */
async function extraDatabase() {
  const name = `tenentis_reltest_${randomBytes(5).toString('hex')}`;
  const at = (url: string): string => Object.assign(new URL(url), { pathname: `/${name}` }).toString();
  const server = await rawClient('privileged');
  await server.query(`CREATE DATABASE ${name}`);
  const pw = (role: 'app' | 'authz' | 'admin' | 'migrator') => decodeURIComponent(new URL(urls()[role]).password);
  return {
    name, at, server,
    bootstrap: () => runBootstrap(at(urls().privileged), { migrator: pw('migrator'), app: pw('app'), authz: pw('authz'), admin: pw('admin') }),
    async drop() {
      await server.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      await server.end();
    },
  };
}

describe('upgrade of a version 0.1.0 database that is in use', () => {
  let db: Awaited<ReturnType<typeof extraDatabase>>;
  let old: string;
  beforeAll(async () => {
    db = await extraDatabase();
    await db.bootstrap();
    old = await mkdtemp(join(tmpdir(), 'tenentis-v010-'));
    await cp(MIGRATIONS_DIR, old, { recursive: true });
    for (const f of await readdir(old)) if (!V010.includes(f.slice(0, 4))) await rm(join(old, f));
    await runMigrations(db.at(urls().migrator), old);
  });
  afterAll(async () => {
    await rm(old, { recursive: true, force: true });
    await db.drop();
  });

  it('keeps every row, shows what is pending, and can be rehearsed first', async () => {
    const c = new pg.Client({ connectionString: db.at(urls().privileged) });
    await c.connect();
    const migrator = db.at(urls().migrator);
    try {
      await c.query(`
        INSERT INTO tenentis.tenants (id, slug, display_name, status) VALUES
          ('11111111-1111-4111-8111-111111111111', 'live', 'Live', 'active'), ('22222222-2222-4222-8222-222222222222', 'gone', 'Gone', 'archived');
        INSERT INTO tenentis.subjects (id, issuer, external_id) VALUES ('33333333-3333-4333-8333-333333333333', 'https://idp.test', 'ann');
        INSERT INTO tenentis.memberships (tenant_id, subject_id, role) VALUES ('11111111-1111-4111-8111-111111111111', '33333333-3333-4333-8333-333333333333', 'owner');
        INSERT INTO tenentis.contacts (tenant_id, display_name, created_by)
          SELECT '11111111-1111-4111-8111-111111111111', 'c' || n, '33333333-3333-4333-8333-333333333333' FROM generate_series(1, 500) n`);
      const pending = (await loadMigrations()).map((f) => f.name).filter((n) => !V010.includes(n.slice(0, 4)));
      expect(await migrationStatus(migrator)).toEqual({ applied: (await loadMigrations(old)).map((f) => f.name), pending });

      expect((await dryRunMigrations(migrator)).map((t) => t.name)).toEqual(pending);
      expect((await migrationStatus(migrator)).pending).toEqual(pending); // rolled back
      expect((await c.query("SELECT to_regclass('tenentis.jobs') AS t")).rows[0].t).toBeNull();

      expect((await runMigrations(migrator)).applied).toEqual(pending);
      expect((await c.query('SELECT count(*)::int AS n FROM tenentis.contacts')).rows[0].n).toBe(500);
      expect((await c.query('SELECT slug, archived_at FROM tenentis.tenants ORDER BY slug')).rows).toEqual([{ slug: 'gone', archived_at: null }, { slug: 'live', archived_at: null }]);

      const authz = createPool('authz', { connectionString: db.at(urls().authz), max: 1 });
      const app = createPool('app', { connectionString: db.at(urls().app), max: 1 });
      try {
        const principal = createTrustedPrincipal({ issuer: 'https://idp.test', subject: 'ann', verifiedBy: 'test' });
        const ctx = await new MembershipAuthorizer(authz).authorize(principal, '11111111-1111-4111-8111-111111111111');
        expect(await withTenantTransaction(app, ctx, (s) => listContacts(s, { limit: 200 }))).toHaveLength(200);
      } finally {
        await Promise.all([authz.end(), app.end()]);
      }
    } finally {
      await c.end();
    }
  });

  it('a rehearsal reports the failure a real run would have, and changes nothing', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'tenentis-dry-'));
    await cp(MIGRATIONS_DIR, dir, { recursive: true });
    await writeFile(join(dir, '0990_add_unique.sql'), 'CREATE TABLE tenentis.dry_probe (id int);\nALTER TABLE tenentis.contacts ADD CONSTRAINT one_author UNIQUE (created_by);\n');
    await expect(dryRunMigrations(db.at(urls().migrator), dir)).rejects.toThrow(/0990_add_unique\.sql failed: could not create unique index/);
    expect((await migrationStatus(db.at(urls().migrator), dir)).pending).toEqual(['0990_add_unique.sql']);
    await rm(dir, { recursive: true });
  });
});

it('a missing role is explained', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tenentis-role-'));
  await cp(MIGRATIONS_DIR, dir, { recursive: true });
  await writeFile(join(dir, '0990_grant.sql'), 'GRANT SELECT ON tenentis.contacts TO tenentis_future;\n');
  await expect(runMigrations(urls().migrator, dir)).rejects.toThrow(/run the bootstrap again/);
  await rm(dir, { recursive: true });
});

describe('db:check', () => {
  it('passes on a healthy database, and says what it could not see', async () => {
    const checks = await checkDatabase(urls().migrator);
    expect(checks.filter((c) => c.status === 'fail')).toEqual([]);
    expect(checks.filter((c) => c.status === 'incomplete').map((c) => c.name)).toEqual(['long transactions']);
  });

  it('finds what a restore or an accident leaves behind', async () => {
    const db = await extraDatabase(); // no timeouts, open to every role
    try {
      const c = new pg.Client({ connectionString: db.at(urls().privileged) });
      await c.connect();
      await c.query('CREATE SCHEMA tenentis AUTHORIZATION tenentis_migrator');
      const failed = async () => (await checkDatabase(db.at(urls().migrator))).filter((x) => x.status === 'fail').map((x) => x.name);
      expect(await failed()).toEqual(['migrations', 'timeouts', 'connect']);
      await db.bootstrap();
      await runMigrations(db.at(urls().migrator));
      expect(await failed()).toEqual([]);
      await c.query('ALTER TABLE tenentis.contacts ADD CONSTRAINT late CHECK (display_name <> \'x\') NOT VALID');
      await c.query("UPDATE pg_index SET indisvalid = false WHERE indexrelid = 'tenentis.jobs_running_idx'::regclass");
      expect(await failed()).toEqual(['indexes', 'constraints']);
      await c.end();
    } finally {
      await db.drop();
    }
  });
});

describe('contention', () => {
  let pools: Pools;
  let world: TwoTenantWorld;
  beforeAll(async () => {
    pools = openPools();
    world = await createTwoTenantWorld(pools);
  });
  afterAll(() => pools?.end());

  it('an exhausted pool refuses quickly, reports it, and serves again when a connection is free', async () => {
    let refused = 0;
    const small = createPool('app', { connectionString: urls().app, max: 1, connectTimeoutMs: 200, onConnectError: () => (refused += 1) });
    try {
      const [a, b] = [await world.contextFor(world.alice, world.tenantA), await world.contextFor(world.bob, world.tenantB)];
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      let entered!: () => void;
      const inside = new Promise<void>((resolve) => (entered = resolve));
      const holder = withTenantTransaction(small, a, async () => (entered(), gate));
      await inside;
      const start = performance.now();
      const others = await Promise.allSettled(Array.from({ length: 5 }, () => withTenantTransaction(small, b, async () => 'ran')));
      expect(performance.now() - start).toBeLessThan(1_500);
      for (const o of others) expect((o as PromiseRejectedResult).reason).toBeInstanceOf(DatabaseUnavailableError);
      expect(refused).toBe(5);
      release();
      await holder;
      expect(await withTenantTransaction(small, b, async (s) => s.tenantId)).toBe(world.tenantB.id);
    } finally {
      await small.end();
    }
  });

  it('a deadlock ends one of the two with an error that says nothing was changed', async () => {
    const ctx = await world.contextFor(world.alice, world.tenantA);
    const [x, y] = await withTenantTransaction(pools.app, ctx, async (s) => [await createContact(s, { displayName: 'x' }), await createContact(s, { displayName: 'y' })]);
    let arrived = 0;
    let both!: () => void;
    const meet = new Promise<void>((resolve) => (both = resolve));
    const swap = (first: string, second: string, name: string) =>
      withTenantTransaction(pools.app, ctx, async (s) => {
        await s.db.query(sql`UPDATE tenentis.contacts SET display_name = ${name} WHERE id = ${first}`);
        if ((arrived += 1) === 2) both();
        await meet;
        await s.db.query(sql`UPDATE tenentis.contacts SET display_name = ${name} WHERE id = ${second}`);
      });
    const results = await Promise.allSettled([swap(x!.id, y!.id, 'one'), swap(y!.id, x!.id, 'two')]);
    const lost = results.filter((r) => r.status === 'rejected');
    expect(lost).toHaveLength(1);
    expect((lost[0] as PromiseRejectedResult).reason).toBeInstanceOf(TransactionRefusedError);
    const names = await withTenantTransaction(pools.app, ctx, (s) => s.db.query<{ display_name: string }>(sql`SELECT display_name FROM tenentis.contacts WHERE id = ANY (${[x!.id, y!.id]}::uuid[])`));
    expect(new Set(names.map((n) => n.display_name)).size).toBe(1); // one of the two, completely
  });
});
