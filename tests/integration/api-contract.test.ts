import { randomBytes, randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { TenentisApiError, TenentisClient } from '../../src/client/index.ts';
import { createPool } from '../../src/db/pools.ts';
import { TenantBoundary } from '../../src/http/boundary.ts';
import { bundledRoutes } from '../../src/http/openapi.ts';
import { matchRoute } from '../../src/http/router.ts';
import { createTenentisListener, createTenentisServer } from '../../src/http/server.ts';
import { StaticTokenVerifier } from '../../src/identity/adapters/static-token-verifier.ts';
import { MembershipAuthorizer } from '../../src/identity/authorizer.ts';
import { JobQueue } from '../../src/jobs/queue.ts';
import { InvitationAcceptance } from '../../src/tenancy/invitation-acceptance.ts';
import type { Tenant } from '../../src/tenancy/provisioning.ts';
import { createTwoTenantWorld, ISSUER, lockJobQueue, openPools, rawClient, urls, type Member, type Pools, type TwoTenantWorld } from '../support/fixtures.ts';
import { schemaErrors } from '../support/json-schema.ts';

let pools: Pools;
let members: pg.Pool;
let superuser: pg.Client;
let server: Server;
let base: string;
let world: TwoTenantWorld;
let dave: Member;
const people = new Map<string, Member>();
const used = new Set<string>();
const mismatches: string[] = [];

beforeAll(async () => {
  pools = openPools(8);
  members = createPool('members', { connectionString: urls().members, max: 2 });
  superuser = await rawClient('privileged');
  const boundary = new TenantBoundary({
    verifier: { name: 'test', verify: async (r) => people.get(String(r.headers.authorization).slice(7))?.principal ?? null },
    authorizer: new MembershipAuthorizer(pools.authz), appPool: pools.app, membersPool: members,
  });
  const listener = createTenentisListener({
    boundary, invitations: new InvitationAcceptance({ membersPool: members, authzPool: pools.authz }), jobs: new JobQueue([randomBytes(32).toString('hex')]),
    onError: (e) => mismatches.push(`server error: ${String(e)}`),
  });
  server = createServer(listener); // the way another server or framework mounts it
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
beforeEach(async () => {
  world = await createTwoTenantWorld(pools);
  dave = await world.addMember(world.tenantA, 'member');
  for (const m of [world.alice, world.bob, world.carol, dave]) people.set(m.token, m);
});
afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await Promise.all([pools.end(), members.end(), superuser.end()]);
});

/** Compares every answer of the API with the description of its route. */
const checkedFetch: typeof fetch = async (input, init) => {
  const res = await fetch(input, init);
  const { pathname } = new URL(String(input));
  const { route } = matchRoute(bundledRoutes, init?.method, pathname);
  if (route && res.ok) {
    const name = `${route.method} ${route.path}`;
    used.add(name);
    if (res.status !== route.docs!.successStatus) mismatches.push(`${name}: status ${res.status}`);
    const text = await res.clone().text();
    if (route.docs!.response) mismatches.push(...schemaErrors(route.docs!.response, JSON.parse(text)).map((e) => `${name} ${e}`));
    else if (text !== '') mismatches.push(`${name}: unexpected content`);
    if (init?.body && route.docs!.request) mismatches.push(...schemaErrors(route.docs!.request, JSON.parse(String(init.body))).map((e) => `${name} request ${e}`));
  }
  return res;
};
const client = (m: Member, extra: object = {}) => new TenentisClient({ baseUrl: base, token: () => m.token, fetch: checkedFetch, retries: 0, ...extra });
const api = (m = world.alice, t: Tenant = world.tenantA) => client(m).tenant(t.id);
const send = (method: string, path: string, body: unknown, headers: Record<string, string> = {}, m = world.alice, t = world.tenantA) =>
  fetch(`${base}/v1/tenants/${t.id}/${path}`, { method, headers: { authorization: `Bearer ${m.token}`, 'content-type': 'application/json', ...headers }, ...(method === 'GET' || method === 'DELETE' ? {} : { body: JSON.stringify(body) }) });
const json = async (res: Response): Promise<any> => res.json();
const count = async (name: string) => (await superuser.query('SELECT count(*)::int AS n FROM tenentis.contacts WHERE display_name = $1', [name])).rows[0].n;

describe('contract', () => {
  it('every route answers as described, through the typed client', async () => {
    const a = api();
    const field = await a.fields.define('contact', { key: 'tier', label: 'Tier', dataType: 'enum', options: { choices: ['gold'] } });
    expect(await a.fields.list('contact')).toEqual([field]);
    const ada = await a.contacts.create({ displayName: 'Ada', email: 'ada@example.test', customFields: { tier: 'gold' } });
    const bare = await a.contacts.create({ displayName: 'Bare' });
    expect(await a.contacts.get(ada.id)).toEqual(ada);
    expect((await a.contacts.update(ada.id, { displayName: 'Ada L.' })).display_name).toBe('Ada L.');
    expect((await a.contacts.addNote(ada.id, 'met her')).contact_id).toBe(ada.id);
    expect((await a.contacts.list({ field: { key: 'tier', value: 'gold' } })).data.map((c) => c.id)).toEqual([ada.id]);
    expect((await a.contacts.list({ email: 'ada@example.test' })).data).toHaveLength(1);
    await a.contacts.delete(bare.id);

    const invitation = await a.invitations.create({ role: 'viewer', label: 'for eve' });
    const eve: Member = { ...world.bob, token: `tok_${randomUUID()}` };
    people.set(eve.token, eve);
    expect(await client(eve).acceptInvitation(invitation.token)).toEqual({ tenantId: world.tenantA.id, subjectId: world.bob.subjectId, role: 'viewer' });
    const second = await a.invitations.create({ role: 'member' });
    await a.invitations.revoke(second.id);
    expect((await a.invitations.list()).data.map((i) => i.status)).toEqual(['revoked', 'accepted']);
    expect((await a.members.list()).data).toHaveLength(4);
    expect((await a.members.update(dave.subjectId, { role: 'viewer' })).role).toBe('viewer');
    await a.members.remove(dave.subjectId);

    const unlock = await lockJobQueue(superuser);
    const { jobId } = await a.contacts.import([{ displayName: 'Imported' }]);
    await superuser.query("UPDATE tenentis.jobs SET status = 'dead', finished_at = now(), last_error = 'handler_failed' WHERE id = $1", [jobId]);
    expect((await a.jobs.list({ status: 'dead' })).data[0]!.id).toBe(jobId);
    expect((await a.jobs.requeue(jobId)).status).toBe('queued');
    await superuser.query('DELETE FROM tenentis.jobs WHERE id = $1', [jobId]);
    await unlock();
    expect((await a.auditEvents.list({ targetId: ada.id })).data.map((e) => e.event_type)).toEqual(['contacts.contact.updated', 'contacts.contact.created']);

    expect(mismatches).toEqual([]);
    expect([...used].sort()).toEqual(bundledRoutes.map((r) => `${r.method} ${r.path}`).sort());
  });

  it('errors reach the caller with code, problems and request id', async () => {
    const e = await api().contacts.create({ displayName: '' }).catch((x: unknown) => x as TenentisApiError);
    expect(e).toMatchObject({ name: 'TenentisApiError', status: 422, code: 'validation_failed', issues: ['displayName must be 1-200 characters'] });
    expect((e as TenentisApiError).requestId).toMatch(/^[0-9a-f-]{36}$/);
    await expect(api(world.bob).contacts.list()).rejects.toMatchObject({ status: 403, code: 'forbidden' });
  });
});

describe('Idempotency-Key', () => {
  const key = () => ({ 'idempotency-key': `test-${randomUUID()}` });

  it('a repeated request returns the first answer and writes once, also when all arrive together', async () => {
    const k = key();
    const answers = await Promise.all(Array.from({ length: 6 }, () => send('POST', 'contacts', { displayName: 'only once' }, k)));
    const bodies = await Promise.all(answers.map(json));
    expect(answers.map((r) => r.status)).toEqual(Array(6).fill(201));
    expect(new Set(bodies.map((b) => b.data.id)).size).toBe(1);
    expect(answers.filter((r) => r.headers.get('idempotency-replayed') === 'true')).toHaveLength(5);
    expect(await count('only once')).toBe(1);
    const events = await superuser.query("SELECT count(*)::int AS n FROM tenentis.audit_events WHERE target_id = $1", [bodies[0].data.id]);
    expect(events.rows[0].n).toBe(1);
  });

  it('a repeated delete says 204 again instead of 404', async () => {
    const c = await api().contacts.create({ displayName: 'short-lived' });
    const k = key();
    expect((await send('DELETE', `contacts/${c.id}`, null, k)).status).toBe(204);
    expect((await send('DELETE', `contacts/${c.id}`, null, k)).status).toBe(204);
    expect((await send('DELETE', `contacts/${c.id}`, null, key())).status).toBe(404);
  });

  it('a lost COMMIT answer: repeating with the key does not store it twice', async () => {
    const k = key();
    const lossy = createPool('app', { connectionString: urls().app, max: 1 });
    lossy.on('connect', (c) => {
      const query = c.query.bind(c) as (...a: unknown[]) => Promise<unknown>;
      c.query = (async (...a: unknown[]) => {
        const result = await query(...a);
        if (a[0] === 'COMMIT') throw new Error('Connection terminated unexpectedly');
        return result;
      }) as typeof c.query;
    });
    const verifier = new StaticTokenVerifier([{ token: world.alice.token, issuer: ISSUER, subject: world.alice.externalId }]);
    const bad = createTenentisServer({ boundary: new TenantBoundary({ verifier, authorizer: new MembershipAuthorizer(pools.authz), appPool: lossy }) });
    await new Promise<void>((resolve) => bad.listen(0, '127.0.0.1', resolve));
    const res = await fetch(`http://127.0.0.1:${(bad.address() as AddressInfo).port}/v1/tenants/${world.tenantA.id}/contacts`, {
      method: 'POST', headers: { authorization: `Bearer ${world.alice.token}`, 'content-type': 'application/json', ...k }, body: '{"displayName":"unknown outcome"}',
    });
    expect(res.status).toBe(500);
    const again = await send('POST', 'contacts', { displayName: 'unknown outcome' }, k);
    expect([again.status, again.headers.get('idempotency-replayed')]).toEqual([201, 'true']);
    expect(await count('unknown outcome')).toBe(1);
    await new Promise<void>((resolve) => bad.close(() => resolve()));
    await lossy.end();
  });

  it('a refused request does not use up the key', async () => {
    const k = key();
    expect((await send('POST', 'contacts', { displayName: '' }, k)).status).toBe(422);
    expect((await send('POST', 'contacts', { displayName: 'corrected' }, k)).status).toBe(201);
  });

  it('a key belongs to one request, one person and one tenant, and access is still checked', async () => {
    const k = key();
    const first = (await json(await send('POST', 'contacts', { displayName: 'mine' }, k))).data.id;
    const other = await send('POST', 'contacts', { displayName: 'different' }, k);
    expect([other.status, (await json(other)).error]).toEqual([409, 'idempotency_key_reused']);
    const byDave = await send('POST', 'contacts', { displayName: 'mine' }, k, dave);
    expect([byDave.status, (await json(byDave)).data.id === first]).toEqual([201, false]);
    const byBob = await send('POST', 'contacts', { displayName: 'mine' }, k, world.bob, world.tenantB);
    expect([byBob.status, (await json(byBob)).data.id === first]).toEqual([201, false]);
    await world.provisioning.grantMembership({ tenantId: world.tenantA.id, subjectId: dave.subjectId, role: 'viewer' });
    expect((await send('POST', 'contacts', { displayName: 'mine' }, k, dave)).status).toBe(403);
  });

  it('says so when a key is malformed or the operation does not support one', async () => {
    expect((await send('POST', 'contacts', { displayName: 'x' }, { 'idempotency-key': 'short' })).status).toBe(400);
    const res = await send('POST', 'invitations', { role: 'viewer' }, key());
    expect([res.status, (await json(res)).error]).toEqual([400, 'idempotency_not_supported']);
  });

  it('forgets a key after a day', async () => {
    const k = key();
    await send('POST', 'contacts', { displayName: 'daily' }, k);
    await superuser.query("UPDATE tenentis.idempotency_keys SET created_at = now() - interval '25 hours' WHERE key = $1", [k['idempotency-key']]);
    expect((await send('POST', 'contacts', { displayName: 'daily' }, k)).headers.get('idempotency-replayed')).toBeNull();
    expect(await count('daily')).toBe(2);
  });
});

describe('pages', () => {
  it.each(['name', 'created', '-created'] as const)('sorted by %s, every row comes once, also with equal keys', async (sort) => {
    // One statement: all rows have the same created_at, and there are only three names.
    await superuser.query("INSERT INTO tenentis.contacts (tenant_id, display_name, created_by) SELECT $1, 'n' || (n % 3), $2 FROM generate_series(1, 25) n", [world.tenantA.id, world.alice.subjectId]);
    await api(world.bob, world.tenantB).contacts.create({ displayName: 'n1' });
    const seen: string[] = [];
    const order: string[] = [];
    for await (const c of api().contacts.all({ sort, limit: 4 })) {
      seen.push(c.id);
      order.push(sort === 'name' ? c.display_name : c.created_at);
    }
    expect(new Set(seen).size).toBe(25);
    expect(seen).toHaveLength(25);
    expect(order).toEqual(sort === '-created' ? [...order].sort().reverse() : [...order].sort());
  });

  it('a row added behind the position is not missed, one before it does not shift the page', async () => {
    for (const n of ['b', 'd', 'f']) await api().contacts.create({ displayName: n });
    const first = await api().contacts.list({ limit: 2 });
    await api().contacts.create({ displayName: 'a' });
    await api().contacts.create({ displayName: 'e' });
    const rest = await api().contacts.list({ limit: 2, cursor: first.nextCursor! });
    expect([...first.data, ...rest.data].map((c) => c.display_name)).toEqual(['b', 'd', 'e', 'f']);
    expect(rest.nextCursor).toBeNull();
  });

  it('refuses a cursor that is damaged or from another order, and one from another tenant shows nothing of it', async () => {
    for (const n of ['a', 'b', 'c']) await api().contacts.create({ displayName: n });
    const cursor = (await api().contacts.list({ limit: 1 })).nextCursor!;
    const forged = (...parts: unknown[]) => Buffer.from(JSON.stringify(parts)).toString('base64url');
    for (const [q, sort] of [['%%%', 'name'], [cursor, 'created'], [forged('name', 1, randomUUID()), 'name'], [forged('name', 'a', "' OR 1=1"), 'name'], [forged('created', 'yesterday', randomUUID()), 'created'], [forged('created', '2026-99-99 00:00:00+00', randomUUID()), 'created']]) {
      expect((await send('GET', `contacts?sort=${sort}&cursor=${encodeURIComponent(q!)}`, null)).status, `${sort} ${q}`).toBe(422);
    }
    expect((await send('GET', 'contacts?sort=email', null)).status).toBe(422);
    expect((await api(world.bob, world.tenantB).contacts.list({ cursor })).data).toEqual([]);
  });
});

it('concurrent definitions cannot exceed the limit of 50 fields together', async () => {
  await superuser.query("INSERT INTO tenentis.field_definitions (tenant_id, entity_type, field_key, label, data_type) SELECT $1, 'contact', 'f' || n, 'F', 'text' FROM generate_series(1, 48) n", [world.tenantA.id]);
  const answers = await Promise.all(Array.from({ length: 6 }, (_, i) => send('POST', 'fields/contact', { key: `x${i}`, label: 'X', dataType: 'text' })));
  expect(answers.map((r) => r.status).sort()).toEqual([201, 201, 422, 422, 422, 422]);
});
