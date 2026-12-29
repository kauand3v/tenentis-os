import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { TenantBoundary } from '../../src/http/boundary.ts';
import { createReadiness } from '../../src/http/health.ts';
import { createTenentisServer, type RequestRecord, type ServerOptions } from '../../src/http/server.ts';
import { StaticTokenVerifier } from '../../src/identity/adapters/static-token-verifier.ts';
import { MembershipAuthorizer } from '../../src/identity/authorizer.ts';
import { RateLimits, type RateLimitRules } from '../../src/limits/policy.ts';
import { MemoryRateLimitStore } from '../../src/limits/rate-limiter.ts';
import { TenentisMetrics } from '../../src/observability/instruments.ts';
import { createTwoTenantWorld, ISSUER, openPools, type Member, type Pools, type TwoTenantWorld } from '../support/fixtures.ts';

const OFF: RateLimitRules = { address: null, signIn: null, subject: null, tenant: null, sensitive: null };
const rule = (n: number) => ({ limit: n, windowMs: 60_000 });

let pools: Pools;
let world: TwoTenantWorld;
let dave: Member;
let records: RequestRecord[] = [];
const servers: Server[] = [];

beforeAll(async () => {
  pools = openPools();
  world = await createTwoTenantWorld(pools);
  dave = await world.addMember(world.tenantA, 'member');
});
afterEach(async () => {
  records = [];
  for (const s of servers.splice(0)) await new Promise<void>((resolve) => s.close(() => resolve()));
});
afterAll(async () => {
  await pools?.end();
});

/** Time stands still, so counts are exact. */
async function serve(rules: Partial<RateLimitRules>, extra: Partial<ServerOptions> = {}): Promise<string> {
  const verifier = new StaticTokenVerifier([world.alice, world.bob, world.carol, dave].map((m) => ({ token: m.token, issuer: ISSUER, subject: m.externalId })));
  const server = createTenentisServer({
    boundary: new TenantBoundary({ verifier, authorizer: new MembershipAuthorizer(pools.authz), appPool: pools.app }),
    rateLimits: new RateLimits({ ...OFF, ...rules }, new MemoryRateLimitStore({ now: () => 0 })),
    onRequest: (r) => records.push(r),
    ...extra,
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

const get = (base: string, tenantId: string, token: string, headers: Record<string, string> = {}) =>
  fetch(`${base}/v1/tenants/${tenantId}/contacts`, { headers: { authorization: `Bearer ${token}`, ...headers } });
const codes = async (n: number, send: () => Promise<Response>): Promise<Record<number, number>> => {
  const out: Record<number, number> = {};
  for (const r of await Promise.all(Array.from({ length: n }, send))) {
    out[r.status] = (out[r.status] ?? 0) + 1;
    await r.text();
  }
  return out;
};

describe('rate limits', () => {
  it('address: concurrent requests get exactly the limit, and the answer says when to come back', async () => {
    const base = await serve({ address: rule(5) });
    expect(await codes(20, () => get(base, world.tenantA.id, world.alice.token))).toEqual({ 200: 5, 429: 15 });
    const res = await get(base, world.tenantA.id, world.alice.token);
    expect(res.headers.get('retry-after')).toBe('12');
    expect(await res.json()).toEqual({ error: 'rate_limited', message: 'too many requests; try again later' });
    expect(records.at(-1)).toMatchObject({ status: 429, error: 'rate_limited', rejectedBy: 'address', subjectId: null });
    expect((await fetch(`${base}/livez`)).status).toBe(200); // health is never limited
    expect((await fetch(`${base}/nothing`)).status).toBe(429); // unknown paths are
  });

  it('address: a client cannot pick its own address, and one behind a declared proxy is told apart', async () => {
    const direct = await serve({ address: rule(1) });
    let n = 0;
    expect(await codes(5, () => get(direct, world.tenantA.id, world.alice.token, { 'x-forwarded-for': `203.0.113.${(n += 1)}` }))).toEqual({ 200: 1, 429: 4 });
    const proxied = await serve({ address: rule(1) }, { trustedProxyHops: 1 });
    expect(await codes(5, () => get(proxied, world.tenantA.id, world.alice.token, { 'x-forwarded-for': `9.9.9.9, 203.0.113.${(n += 1)}` }))).toEqual({ 200: 5 });
    expect(await codes(5, () => get(proxied, world.tenantA.id, world.alice.token, { 'x-forwarded-for': `${(n += 1)}.9.9.9, 203.0.113.200` }))).toEqual({ 200: 1, 429: 4 });
  });

  it('sign-in: only failures count, and enough of them stop further attempts', async () => {
    const base = await serve({ signIn: rule(3) });
    expect(await codes(10, () => get(base, world.tenantA.id, world.alice.token))).toEqual({ 200: 10 });
    for (let i = 0; i < 3; i += 1) expect((await get(base, world.tenantA.id, 'guess'.repeat(8))).status).toBe(401);
    expect((await get(base, world.tenantA.id, 'guess'.repeat(8))).status).toBe(429);
    expect(records.at(-1)?.rejectedBy).toBe('signIn');
  });

  it('subject: one person is limited across tenants, others are not affected', async () => {
    const base = await serve({ subject: rule(4) });
    let i = 0;
    const statuses = await codes(8, () => get(base, i++ % 2 ? world.tenantA.id : world.tenantB.id, world.alice.token));
    expect(statuses[429]).toBe(4);
    expect((await get(base, world.tenantA.id, dave.token)).status).toBe(200);
  });

  it('tenant: members share the budget; other tenants and strangers are unaffected and learn nothing', async () => {
    const base = await serve({ tenant: rule(4) });
    // Strangers cannot use up the budget of tenant A ...
    expect(await codes(10, () => get(base, world.tenantA.id, world.bob.token))).toEqual({ 403: 10 });
    let i = 0;
    expect(await codes(8, () => get(base, world.tenantA.id, i++ % 2 ? world.alice.token : dave.token))).toEqual({ 200: 4, 429: 4 });
    // ... cannot see that it is exhausted ...
    const probe = await get(base, world.tenantA.id, world.bob.token);
    const unknown = await get(base, '00000000-0000-4000-8000-000000000000', world.bob.token);
    expect([probe.status, await probe.text(), probe.headers.get('retry-after')]).toEqual([unknown.status, await unknown.text(), null]);
    // ... and tenant B is served as before.
    expect((await get(base, world.tenantB.id, world.bob.token)).status).toBe(200);
  });

  it('a refused request does no tenant work and does not read the body', async () => {
    const base = await serve({ tenant: rule(1) });
    await get(base, world.tenantA.id, world.alice.token);
    const res = await fetch(`${base}/v1/tenants/${world.tenantA.id}/contacts`, { method: 'POST', headers: { authorization: `Bearer ${world.alice.token}` }, body: 'not json' });
    expect(res.status).toBe(429); // reading it would have been 415
  });
});

it('overload: requests above the limit are turned away at once, health still answers, and capacity returns', async () => {
  const metrics = new TenentisMetrics();
  const readiness = createReadiness({ checks: {} });
  const base = await serve({}, { maxInFlight: 2, metrics, readiness });
  const lock = await pools.app.connect();
  const held = [lock, ...(await Promise.all(Array.from({ length: 4 }, () => pools.app.connect())))]; // the pool is now empty
  const waiting = [get(base, world.tenantA.id, world.alice.token), get(base, world.tenantA.id, world.alice.token)];
  await expect.poll(async () => pools.app.waitingCount).toBe(2);
  const turned = await get(base, world.tenantA.id, world.alice.token);
  expect([turned.status, turned.headers.get('retry-after'), ((await turned.json()) as { error: string }).error]).toEqual([503, '1', 'overloaded']);
  expect((await fetch(`${base}/readyz`)).status).toBe(200);
  for (const c of held) c.release();
  expect((await Promise.all(waiting)).map((r) => r.status)).toEqual([200, 200]);
  expect((await get(base, world.tenantA.id, world.alice.token)).status).toBe(200);
  const text = await metrics.registry.render();
  expect(text).toContain('tenentis_http_rejected_total{reason="overload"} 1');
  expect(text).toContain('tenentis_http_requests_in_flight 0');
});

it('correlation ids of the accepted form are recorded and returned, others are ignored', async () => {
  const base = await serve({});
  const ok = await get(base, world.tenantA.id, world.alice.token, { 'x-correlation-id': 'order-42.a_b' });
  expect(ok.headers.get('x-correlation-id')).toBe('order-42.a_b');
  expect(records.at(-1)?.correlationId).toBe('order-42.a_b');
  for (const bad of ['a b', '{"x":1}', 'x'.repeat(65)]) {
    const res = await get(base, world.tenantA.id, world.alice.token, { 'x-correlation-id': bad });
    expect([res.headers.get('x-correlation-id'), records.at(-1)?.correlationId]).toEqual([null, null]);
  }
});
