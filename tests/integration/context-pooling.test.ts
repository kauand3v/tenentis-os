import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from '../../src/db/sql.ts';
import { withTenantTransaction, type TenantDb } from '../../src/db/tenant-transaction.ts';
import { TenantContextError } from '../../src/errors.ts';
import * as contacts from '../../src/modules/contacts/repository.ts';
import type { AuthorizedTenantContext } from '../../src/tenancy/context.ts';
import { createTwoTenantWorld, openPools, urls, type Pools, type TwoTenantWorld } from '../support/fixtures.ts';

// Behind a transaction-mode pooler (TENENTIS_TEST_POOLER_URL), backend pids
// identify SERVER connections, which the pooler shares between clients, so
// assertions about "same/different physical connection" only apply when the
// runtime roles connect directly.
const direct = !urls().pooled;

// A pool with ONE connection guarantees every transaction reuses the same
// physical connection, which is the worst case for context leakage.
let pools: Pools;
let world: TwoTenantWorld;
let ctxA: AuthorizedTenantContext;
let ctxB: AuthorizedTenantContext;

beforeAll(async () => {
  pools = openPools(1);
  world = await createTwoTenantWorld(pools);
  ctxA = await world.contextFor(world.alice, world.tenantA);
  ctxB = await world.contextFor(world.bob, world.tenantB);
});

afterAll(async () => {
  await pools?.end();
});

async function connectionState(): Promise<{ pid: number; tenant: string | null; subject: string | null }> {
  const { rows } = await pools.app.query(
    `SELECT pg_backend_pid() AS pid,
            NULLIF(current_setting('tenentis.tenant_id', true), '') AS tenant,
            NULLIF(current_setting('tenentis.subject_id', true), '') AS subject`,
  );
  return rows[0];
}

describe('transaction-local tenant context', () => {
  it('is visible inside the transaction and gone after COMMIT on the same connection', async () => {
    const inside = await withTenantTransaction(pools.app, ctxA, async (s) =>
      s.db.one<{ pid: number; tenant: string; subject: string }>(sql`
        SELECT pg_backend_pid() AS pid,
               tenentis.current_tenant_id()::text AS tenant,
               tenentis.current_subject_id()::text AS subject`),
    );
    expect(inside).toMatchObject({ tenant: world.tenantA.id, subject: world.alice.subjectId });
    const after = await connectionState();
    if (direct) expect(after.pid).toBe(inside!.pid); // same physical connection
    expect(after.tenant).toBeNull();
    expect(after.subject).toBeNull();
  });

  it('does not leak after ROLLBACK, and the rolled-back writes and audit events are gone', async () => {
    let createdId = '';
    await expect(
      withTenantTransaction(pools.app, ctxA, async (s) => {
        createdId = (await contacts.createContact(s, { displayName: 'will roll back' })).id;
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');

    const after = await connectionState();
    expect(after.tenant).toBeNull();

    const check = await withTenantTransaction(pools.app, ctxA, async (s) => ({
      contact: await s.db.query(sql`SELECT id FROM tenentis.contacts WHERE id = ${createdId}`),
      audit: await s.db.query(sql`SELECT id FROM tenentis.audit_events WHERE target_id = ${createdId}`),
    }));
    expect(check.contact).toEqual([]);
    expect(check.audit).toEqual([]);
  });

  it('does not leak after a database error inside the transaction', async () => {
    await expect(
      withTenantTransaction(pools.app, ctxA, (s) => s.db.query(sql`SELECT 1 / 0`)),
    ).rejects.toMatchObject({ code: '22012' });
    expect((await connectionState()).tenant).toBeNull();
  });

  it('alternating tenants on one reused connection each see only their own rows', async () => {
    await withTenantTransaction(pools.app, ctxA, (s) => contacts.createContact(s, { displayName: 'alternating A' }));
    await withTenantTransaction(pools.app, ctxB, (s) => contacts.createContact(s, { displayName: 'alternating B' }));
    for (let i = 0; i < 5; i++) {
      for (const [ctx, tenantId] of [
        [ctxA, world.tenantA.id],
        [ctxB, world.tenantB.id],
      ] as const) {
        const rows = await withTenantTransaction(pools.app, ctx, (s) =>
          s.db.query<{ tenant_id: string }>(sql`SELECT tenant_id FROM tenentis.contacts`),
        );
        expect(rows.length).toBeGreaterThan(0);
        expect(rows.every((r) => r.tenant_id === tenantId)).toBe(true);
      }
    }
  });

  it('a connection left with session-level tenant state is detected and discarded', async () => {
    // Simulate a bug elsewhere: someone uses SET (session scope) on a pooled connection.
    const client = await pools.app.connect();
    const dirtyPid = (await client.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
    await client.query(`SET tenentis.tenant_id = '${world.tenantB.id}'`);
    client.release();

    await expect(withTenantTransaction(pools.app, ctxA, async () => 'must not run')).rejects.toBeInstanceOf(
      TenantContextError,
    );
    const next = await connectionState();
    if (direct) expect(next.pid).not.toBe(dirtyPid); // the dirty connection was destroyed, not reused
    expect(next.tenant).toBeNull();
    // Recovery: the next tenant transaction works and sees only its tenant.
    const seen = await withTenantTransaction(pools.app, ctxA, async (s) =>
      s.db.one<{ tenant: string }>(sql`SELECT tenentis.current_tenant_id()::text AS tenant`),
    );
    expect(seen?.tenant).toBe(world.tenantA.id);
  });

  it('tenant transactions and runtime pools have server-side timeouts without client startup parameters', async () => {
    const inside = await withTenantTransaction(pools.app, ctxA, async (s) =>
      s.db.one<{ st: string; idle: string }>(sql`
        SELECT current_setting('statement_timeout') AS st,
               current_setting('idle_in_transaction_session_timeout') AS idle`),
    );
    expect(inside).toEqual({ st: '30s', idle: '30s' });
    for (const pool of [pools.app, pools.authz, pools.admin]) {
      const { rows } = await pool.query("SELECT current_setting('statement_timeout') AS st");
      expect(rows[0].st).toBe('30s'); // role default from bootstrap
    }
  });

  it('leaked session state is scrubbed on the server connection, so a pooler cannot hand it on', async () => {
    // Poison with a parameterized session-level set_config (same effect as SET).
    const client = await pools.app.connect();
    await client.query("SELECT set_config('tenentis.tenant_id', $1, false), set_config('tenentis.subject_id', $2, false)", [
      world.tenantB.id,
      world.bob.subjectId,
    ]);
    client.release();

    await expect(withTenantTransaction(pools.app, ctxA, async () => 'must not run')).rejects.toBeInstanceOf(
      TenantContextError,
    );
    // Many consecutive transactions all succeed: no server connection still
    // carries tenant B's session state (behind PgBouncer it would otherwise
    // fail every client it is assigned to).
    for (let i = 0; i < 10; i++) {
      const seen = await withTenantTransaction(pools.app, ctxA, async (s) =>
        s.db.one<{ tenant: string }>(sql`SELECT tenentis.current_tenant_id()::text AS tenant`),
      );
      expect(seen?.tenant).toBe(world.tenantA.id);
    }
    const idle = await connectionState();
    expect(idle.tenant).toBeNull();
    expect(idle.subject).toBeNull();
  });

  it('the TenantDb handle cannot be used after the transaction ends', async () => {
    let escaped: TenantDb | undefined;
    await withTenantTransaction(pools.app, ctxA, async (s) => {
      escaped = s.db;
    });
    await expect(escaped!.query(sql`SELECT 1`)).rejects.toThrow(/already ended/);
  });

  it.each([
    ['COMMIT', sql`COMMIT`],
    ['session SET', sql`SET tenentis.tenant_id = 'x'`],
    ['RESET', sql`RESET ALL`],
    ['DDL', sql`DROP TABLE tenentis.contacts`],
    ['multi-statement', sql`SELECT 1; SELECT 2`],
  ])('the TenantDb handle rejects %s', async (_label, query) => {
    await expect(withTenantTransaction(pools.app, ctxA, (s) => s.db.query(query))).rejects.toThrow(/not allowed/);
    expect((await connectionState()).tenant).toBeNull();
  });

  it('the TenantDb handle rejects queries not built with the sql tag', async () => {
    const plain = { text: 'SELECT 1', values: [] };
    await expect(
      withTenantTransaction(pools.app, ctxA, (s) => s.db.query(plain as never)),
    ).rejects.toThrow(/sql`` tagged template/);
  });
});

describe('concurrent tenants on a shared pool', () => {
  it('parallel transactions for different tenants never observe each other', async () => {
    const shared = openPools(3);
    try {
      const runs = Array.from({ length: 30 }, (_, i) => {
        const [ctx, tenantId] = i % 2 === 0 ? [ctxA, world.tenantA.id] : [ctxB, world.tenantB.id];
        return withTenantTransaction(shared.app, ctx, async (s) => {
          const rows = await s.db.query<{ tenant_id: string; ctx: string }>(sql`
            SELECT tenant_id, tenentis.current_tenant_id()::text AS ctx, pg_sleep(0.01)::text
              FROM tenentis.contacts`);
          return rows.every((r) => r.tenant_id === tenantId && r.ctx === tenantId) && rows.length > 0;
        });
      });
      expect(await Promise.all(runs)).toEqual(Array(30).fill(true));
    } finally {
      await shared.end();
    }
  });
});

it('parallel statements of one transaction reach the driver one at a time, also when nobody awaits them', async () => {
  let running = 0;
  let most = 0;
  const order: string[] = [];
  const watched = Object.assign(Object.create(pools.app) as Pools['app'], {
    connect: async () => {
      const client = await pools.app.connect();
      return new Proxy(client, {
        get(target, key) {
          const value = Reflect.get(target, key) as unknown;
          if (key !== 'query') return typeof value === 'function' ? value.bind(target) : value;
          return async (...args: [string, unknown[]?]) => {
            order.push(args[0].trim().split(/\s/)[0]!);
            most = Math.max(most, ++running);
            try {
              return await target.query(...args);
            } finally {
              running -= 1;
            }
          };
        },
      });
    },
  });
  const results = await withTenantTransaction(watched, ctxA, async (s) => {
    const all = await Promise.allSettled([s.db.query(sql`SELECT 1 AS n`), s.db.query(sql`SELECT 2 AS n`)]);
    void s.db.query(sql`SELECT 3 AS n`);
    return all.map((r) => r.status);
  });
  expect(results).toEqual(['fulfilled', 'fulfilled']);
  expect(most).toBe(1);
  expect(order.slice(-4)).toEqual(['SELECT', 'SELECT', 'SELECT', 'COMMIT']);

  // One that fails without being awaited still undoes the transaction.
  await expect(withTenantTransaction(watched, ctxA, async (s) => {
    s.db.query(sql`SELECT 1 / 0`).catch(() => {});
  })).rejects.toThrow(/rolled back/);
});
