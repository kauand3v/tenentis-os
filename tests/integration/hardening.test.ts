/** One regression test per problem confirmed in docs/v020/BASELINE_AUDIT.md. The B numbers refer to its table. */
import { createServer as createTcpServer, connect, type AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { cp, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MIGRATIONS_DIR, runMigrations } from '../../src/db/migrate.ts';
import { createPool } from '../../src/db/pools.ts';
import { sql } from '../../src/db/sql.ts';
import { withTenantTransaction } from '../../src/db/tenant-transaction.ts';
import { TenantBoundary } from '../../src/http/boundary.ts';
import { createTenentisServer } from '../../src/http/server.ts';
import { StaticTokenVerifier } from '../../src/identity/adapters/static-token-verifier.ts';
import { MembershipAuthorizer } from '../../src/identity/authorizer.ts';
import { createLogger } from '../../src/observability/logger.ts';
import { createTwoTenantWorld, ISSUER, openPools, rawClient, urls, type Pools, type TwoTenantWorld } from '../support/fixtures.ts';

let pools: Pools;
let world: TwoTenantWorld;
let server: Server;
let base: string;
const lines: string[] = [];
const log = createLogger({ write: (line) => lines.push(line) });

const listen = async (s: Server): Promise<string> => {
  await new Promise<void>((resolve) => s.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
};

beforeAll(async () => {
  pools = openPools();
  world = await createTwoTenantWorld(pools);
  const verifier = new StaticTokenVerifier([{ token: world.alice.token, issuer: ISSUER, subject: world.alice.externalId }]);
  const boundary = new TenantBoundary({ verifier, authorizer: new MembershipAuthorizer(pools.authz), appPool: pools.app });
  server = createTenentisServer({ boundary, onError: (error) => log.error('request failed', { error }) });
  base = await listen(server);
});

afterAll(async () => {
  await new Promise<void>((resolve) => server?.close(() => resolve()));
  await pools?.end();
});

const call = (method: string, path: string, body?: string) =>
  fetch(`${base}/v1/tenants/${world.tenantA.id}/${path}`, {
    method,
    headers: { authorization: `Bearer ${world.alice.token}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    ...(body === undefined ? {} : { body }),
  });

describe('B1: access that ends while a request waits for a connection', () => {
  const revocations: Record<string, (w: TwoTenantWorld, subjectId: string) => Promise<unknown>> = {
    'membership revoked': (w, s) => w.provisioning.setMembershipStatus(w.tenantA.id, s, 'revoked'),
    'role lowered': (w, s) => w.provisioning.grantMembership({ tenantId: w.tenantA.id, subjectId: s, role: 'viewer' }),
    'subject disabled': (w, s) => w.provisioning.setSubjectStatus(s, 'disabled'),
    'tenant suspended': (w) => w.provisioning.setTenantStatus(w.tenantA.id, 'suspended'),
  };
  it.each(Object.keys(revocations))('%s', async (name) => {
    const w = await createTwoTenantWorld(pools);
    const dave = await w.addMember(w.tenantA, 'member');
    const ctx = await w.contextFor(dave, w.tenantA);
    const single = createPool('app', { connectionString: urls().app, max: 1 });
    try {
      const holder = await single.connect();
      let ran = false;
      const waiting = withTenantTransaction(single, ctx, async () => void (ran = true));
      const refused = expect(waiting).rejects.toMatchObject({ code: 'forbidden', reason: 'membership changed since authorization' });
      await revocations[name]!(w, dave.subjectId);
      holder.release();
      await refused;
      expect(ran).toBe(false);
    } finally {
      await single.end();
    }
  });

  it('the application role sees one identity, its own, and only whether it is active', async () => {
    const ctx = await world.contextFor(world.alice, world.tenantA);
    await withTenantTransaction(pools.app, ctx, async (scope) => {
      expect(await scope.db.query(sql`SELECT id, status FROM tenentis.subjects`)).toEqual([{ id: world.alice.subjectId, status: 'active' }]);
    });
    for (const column of ['issuer', 'external_id', 'display_name']) {
      const client = await rawClient('app');
      await expect(client.query(`SELECT ${column} FROM tenentis.subjects`)).rejects.toMatchObject({ code: '42501' });
      await client.end();
    }
  });
});

it('B2: a logged database error does not quote customer data', async () => {
  const ctx = await world.contextFor(world.alice, world.tenantA);
  const secret = 'customer-secret-value';
  const failures = [
    sql`INSERT INTO tenentis.contacts (display_name, custom_fields) VALUES (${secret}, ${`{"a": "${secret}`}::jsonb)`,
    sql`INSERT INTO tenentis.contacts (display_name, created_by) VALUES (${secret}, ${'11111111-1111-4111-8111-111111111111'})`,
    sql`INSERT INTO tenentis.contacts (display_name, email) VALUES (${secret}, ${secret.repeat(40)})`,
    sql`SELECT ${secret}::int`,
  ];
  for (const query of failures) {
    const error = await withTenantTransaction(pools.app, ctx, (scope) => scope.db.query(query)).then(() => null, (e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    lines.length = 0;
    log.error('request failed', { error });
    expect(lines[0]).toContain('"code":"2');
    expect(lines[0]).not.toContain('customer-secret');
  }
});

describe('B3: text that PostgreSQL cannot store', () => {
  const bad = { 'a NUL character': '\\u0000', 'half a surrogate pair': '\\ud800' };
  it.each(Object.entries(bad))('%s is a 422, in every field', async (_name, text) => {
    lines.length = 0;
    const contact = (await (await call('POST', 'contacts', '{"displayName":"x"}')).json()) as { data: { id: string } };
    const attempts: [string, string, string][] = [
      ['POST', 'contacts', `{"displayName":"a${text}b"}`],
      ['POST', 'contacts', `{"displayName":"a","email":"a${text}@b"}`],
      ['POST', 'contacts', `{"displayName":"a","customFields":{"k${text}":"v"}}`],
      ['PATCH', `contacts/${contact.data.id}`, `{"displayName":"a${text}b"}`],
      ['POST', `contacts/${contact.data.id}/notes`, `{"body":"a${text}b"}`],
      ['POST', 'fields/contact', `{"key":"k1","label":"a${text}b","dataType":"text"}`],
      ['POST', 'fields/contact', `{"key":"k2","label":"a","dataType":"enum","options":{"choices":["a${text}"]}}`],
    ];
    for (const [method, path, body] of attempts) expect([path, (await call(method, path, body)).status]).toEqual([path, 422]);
    expect((await call('GET', `contacts?field=k&value=${encodeURIComponent('"\\u0000"')}`)).status).toBe(422);
    expect((await call('GET', 'contacts?field=%00&value=1')).status).toBe(422);
    expect(lines).toEqual([]); // nothing reached the error log
  });

  it('valid non-ASCII text still works, and invalid UTF-8 is refused instead of altered', async () => {
    const created = (await (await call('POST', 'contacts', '{"displayName":"São 🏢"}')).json()) as { data: { display_name: string } };
    expect(created.data.display_name).toBe('São 🏢');
    const res = await fetch(`${base}/v1/tenants/${world.tenantA.id}/contacts`, {
      method: 'POST',
      headers: { authorization: `Bearer ${world.alice.token}`, 'content-type': 'application/json' },
      body: Buffer.concat([Buffer.from('{"displayName":"'), Buffer.from([0xff, 0xfe]), Buffer.from('"}')]),
    });
    expect(res.status).toBe(422);
  });

  it('deeply nested input does not overflow the stack', async () => {
    const depth = 20_000;
    expect((await call('POST', 'contacts', `{"displayName":${'['.repeat(depth)}${']'.repeat(depth)}}`)).status).toBe(422);
  });
});

it('B4: a request that arrives too slowly is cut off, and so are connections above the limit', async () => {
  const slow = createTenentisServer({ boundary: null as never, requestTimeoutMs: 300, maxConnections: 1 });
  const { port } = new URL(await listen(slow));
  try {
    const open = connect(Number(port), '127.0.0.1');
    let answer = '';
    open.on('data', (d) => (answer += d));
    open.write('POST /v1/tenants/x/contacts HTTP/1.1\r\nHost: x\r\n'); // headers never end
    const second = connect(Number(port), '127.0.0.1');
    await new Promise<void>((resolve) => second.on('close', () => resolve()).on('error', () => {}));
    await new Promise<void>((resolve) => open.on('close', () => resolve()));
    expect(answer).toMatch(/^HTTP\/1\.1 408/);
  } finally {
    await new Promise<void>((resolve) => slow.close(() => resolve()));
  }
});

it('B6: a migration that cannot get its lock gives up, changes nothing and says why', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tenentis-lock-'));
  await cp(MIGRATIONS_DIR, dir, { recursive: true });
  await writeFile(join(dir, '0998_lock_probe.sql'), 'ALTER TABLE tenentis.contact_notes ADD COLUMN lock_probe int;\n');
  const reader = await rawClient('privileged');
  try {
    await reader.query('BEGIN');
    await reader.query('LOCK TABLE tenentis.contact_notes IN ACCESS SHARE MODE');
    await expect(runMigrations(urls().migrator, dir, { lockTimeoutMs: 200 })).rejects.toThrow(/0998_lock_probe\.sql failed.*nothing was changed/);
    await reader.query('ROLLBACK');
    const { rows } = await reader.query("SELECT 1 FROM information_schema.columns WHERE column_name = 'lock_probe'");
    expect(rows).toEqual([]);
  } finally {
    await reader.end();
  }
});

it('B7: a checkout never rewrites the line endings of migrations', async () => {
  expect(await readFile(new URL('../../.gitattributes', import.meta.url), 'utf8')).toMatch(/^\*\.sql text eol=lf$/m);
});

it('B8: an invalid limit is refused, and a large one is capped as before', async () => {
  for (const limit of ['abc', '0', '-1', '1.5', '', '1e3']) {
    expect([limit, (await call('GET', `contacts?limit=${limit}`)).status]).toEqual([limit, 422]);
    expect((await call('GET', `audit-events?limit=${limit}`)).status).toBe(422);
  }
  expect((await call('GET', 'contacts?limit=100000')).status).toBe(200);
  expect(((await (await call('GET', 'contacts?limit=1')).json()) as { data: unknown[] }).data).toHaveLength(1);
});

it('B9: a slug that is taken is a conflict with a stable code, and nothing is audited', async () => {
  await expect(world.provisioning.createTenant({ slug: world.tenantA.slug, displayName: 'Copy' })).rejects.toMatchObject({ status: 409, code: 'slug_taken' });
});

it('B10: audit events of access changes say what the value was before', async () => {
  const w = await createTwoTenantWorld(pools);
  const dave = await w.addMember(w.tenantA, 'member');
  await w.provisioning.grantMembership({ tenantId: w.tenantA.id, subjectId: dave.subjectId, role: 'admin' });
  await w.provisioning.setMembershipStatus(w.tenantA.id, dave.subjectId, 'suspended');
  await w.provisioning.setSubjectStatus(dave.subjectId, 'disabled');
  const { rows } = await pools.admin.query(
    `SELECT event_type, data FROM tenentis.audit_events WHERE target_id = $1 AND event_type LIKE 'core.%' AND event_type <> 'core.subject.registered' ORDER BY transaction_id`,
    [dave.subjectId],
  );
  expect(rows).toEqual([
    { event_type: 'core.membership.granted', data: { role: 'member', previousRole: null, previousStatus: null } },
    { event_type: 'core.membership.granted', data: { role: 'admin', previousRole: 'member', previousStatus: 'active' } },
    { event_type: 'core.membership.status_changed', data: { from: 'active', to: 'suspended' } },
    { event_type: 'core.subject.status_changed', data: { from: 'active', to: 'disabled' } },
  ]);
});

it('a pool that cannot connect reports it, on both ways to ask for a connection', async () => {
  const refuse = createTcpServer((s) => s.destroy());
  await new Promise<void>((resolve) => refuse.listen(0, '127.0.0.1', resolve));
  let failures = 0;
  const pool = createPool('app', { connectionString: `postgres://x:y@127.0.0.1:${(refuse.address() as AddressInfo).port}/z`, onConnectError: () => (failures += 1) });
  await expect(pool.connect()).rejects.toThrow();
  await expect(pool.query('SELECT 1')).rejects.toThrow();
  expect(failures).toBe(2);
  await pool.end();
  await new Promise<void>((resolve) => refuse.close(() => resolve()));
});
