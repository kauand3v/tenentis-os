import type { AddressInfo } from 'node:net';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { recordAuditEvent } from '../../src/audit/audit.ts';
import { createPool } from '../../src/db/pools.ts';
import { sql } from '../../src/db/sql.ts';
import { withTenantTransaction } from '../../src/db/tenant-transaction.ts';
import { TenantBoundary } from '../../src/http/boundary.ts';
import { createTenentisServer } from '../../src/http/server.ts';
import { StaticTokenVerifier } from '../../src/identity/adapters/static-token-verifier.ts';
import { MembershipAuthorizer } from '../../src/identity/authorizer.ts';
import { createContact } from '../../src/modules/contacts/repository.ts';
import { flakyNetwork, type FlakyNetwork } from '../support/flaky-network.ts';
import { createTwoTenantWorld, ISSUER, openPools, rawClient, urls, type Pools, type TwoTenantWorld } from '../support/fixtures.ts';

// The API keeps serving, and tenants stay apart, while PostgreSQL goes away.
// Everything the API sends to the database passes a network hop that can fail.
const CONNECT_MS = 500;
const QUERY_MS = 700;

let direct: Pools;
let world: TwoTenantWorld;
let network: FlakyNetwork;
let app: pg.Pool;
let authz: pg.Pool;
let base: string;
let errors: unknown[] = [];
let server: ReturnType<typeof createTenentisServer>;

beforeAll(async () => {
  direct = openPools();
  world = await createTwoTenantWorld(direct);
  network = await flakyNetwork(urls().app);
  const options = { max: 3, connectTimeoutMs: CONNECT_MS, queryTimeoutMs: QUERY_MS };
  app = createPool('app', { connectionString: network.via(urls().app), ...options });
  authz = createPool('authz', { connectionString: network.via(urls().authz), ...options });
  const verifier = new StaticTokenVerifier([world.alice, world.bob].map((m) => ({ token: m.token, issuer: ISSUER, subject: m.externalId })));
  server = createTenentisServer({ boundary: new TenantBoundary({ verifier, authorizer: new MembershipAuthorizer(authz), appPool: app }), onError: (e) => errors.push(e) });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

beforeEach(() => {
  errors = [];
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await Promise.all([app.end(), authz.end()]);
  await network.close();
  await direct.end();
});

async function call(who: 'alice' | 'bob', init: { body?: unknown } = {}) {
  const tenant = who === 'alice' ? world.tenantA : world.tenantB;
  const start = performance.now();
  const res = await fetch(`${base}/v1/tenants/${tenant.id}/contacts`, {
    headers: { authorization: `Bearer ${world[who].token}`, 'content-type': 'application/json' },
    signal: AbortSignal.timeout(8_000),
    ...(init.body ? { method: 'POST', body: JSON.stringify(init.body) } : {}),
  });
  return { status: res.status, text: await res.text(), ms: performance.now() - start };
}

const stored = async (name: string): Promise<number> => {
  const client = await rawClient('privileged');
  try {
    return (await client.query('SELECT count(*)::int AS n FROM tenentis.contacts WHERE display_name = $1', [name])).rows[0].n;
  } finally {
    await client.end();
  }
};

/** Both tenants work, and each sees only its own rows. */
async function expectHealthy(label: string): Promise<void> {
  for (const who of ['alice', 'bob'] as const) {
    expect((await call(who, { body: { displayName: `${label}-${who}` } })).status).toBe(201);
    const list = await call(who);
    expect(list.status).toBe(200);
    expect(list.text).toContain(`${label}-${who}`);
    expect(list.text).not.toContain(`${label}-${who === 'alice' ? 'bob' : 'alice'}`);
  }
}

const LEAKY = /ECONN|timeout|terminat|127\.0\.0\.1|5432|tenentis_|postgres|password|SELECT|at .*\.ts/i;

describe('database failure', () => {
  it('while the database is down every request gets 503 without details, and service resumes by itself', async () => {
    await expectHealthy('before-down');
    network.set('down');
    try {
      const during = await Promise.all([call('alice'), call('bob'), call('alice', { body: { displayName: 'during-down' } })]);
      for (const r of during) {
        expect(r.status).toBe(503);
        expect(JSON.parse(r.text)).toEqual({ error: 'database_unavailable', message: 'the service is temporarily unavailable' });
        expect(r.text).not.toMatch(LEAKY);
      }
      expect((await fetch(`${base}/healthz`)).status).toBe(200);
      expect(errors.length).toBe(3); // the operator still learns why
    } finally {
      network.set('up');
    }
    await expectHealthy('after-down');
    expect(await stored('during-down')).toBe(0);
  });

  it('a connection that stalls does not hold requests forever, and is not reused', async () => {
    await expectHealthy('before-stall');
    network.set('stalled');
    let during;
    try {
      // More requests than connections: the ones waiting for a free one must also end.
      during = await Promise.all(Array.from({ length: 8 }, (_, i) => call(i % 2 ? 'alice' : 'bob')));
    } finally {
      network.set('up');
    }
    for (const r of during) {
      expect(r.status).toBe(503);
      expect(r.ms).toBeLessThan(CONNECT_MS + 2 * QUERY_MS + 1_000);
      expect(r.text).not.toMatch(LEAKY);
    }
    await expectHealthy('after-stall');
  });

  it('a transaction cut off halfway leaves nothing behind, and another tenant is not disturbed', async () => {
    const [a, b] = [await world.contextFor(world.alice, world.tenantA), await world.contextFor(world.bob, world.tenantB)];
    let ready!: (pid: number) => void;
    const halfway = new Promise<number>((resolve) => (ready = resolve));
    let resume!: () => void;
    const killed = new Promise<void>((resolve) => (resume = resolve));
    const lost = withTenantTransaction(app, a, async (scope) => {
      await createContact(scope, { displayName: 'half-done' });
      ready((await scope.db.one<{ pid: number }>(sql`SELECT pg_backend_pid() AS pid`))!.pid);
      await killed;
      await createContact(scope, { displayName: 'second-half' });
    });
    const outcome = expect(lost).rejects.toThrow();
    const unrelated = withTenantTransaction(app, b, async (scope) => {
      await createContact(scope, { displayName: 'unrelated' });
      await halfway;
      const admin = await rawClient('privileged');
      await admin.query('SELECT pg_terminate_backend($1)', [await halfway]);
      await admin.end();
      resume();
      await outcome;
      return scope.db.query(sql`SELECT display_name, tenant_id FROM tenentis.contacts WHERE display_name IN ('unrelated', 'half-done')`);
    });
    expect(await unrelated).toEqual([{ display_name: 'unrelated', tenant_id: world.tenantB.id }]);
    expect(await stored('half-done')).toBe(0);
    expect(await stored('second-half')).toBe(0);
    expect(await stored('unrelated')).toBe(1);
    await expectHealthy('after-cut');
  });

  it('a database error that the handler swallows is not reported as a saved change', async () => {
    const a = await world.contextFor(world.alice, world.tenantA);
    const work = withTenantTransaction(app, a, async (scope) => {
      await createContact(scope, { displayName: 'silently-lost' });
      await recordAuditEvent(scope, { eventType: 'test.swallowed' });
      await scope.db.query(sql`SELECT 1 / 0`).catch(() => {}); // PostgreSQL has now aborted the transaction
      return 'saved';
    });
    await expect(work).rejects.toThrow(/rolled back/);
    expect(await stored('silently-lost')).toBe(0);
  });
});
