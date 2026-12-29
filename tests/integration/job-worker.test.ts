import type { Server } from 'node:http';
import { randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPool } from '../../src/db/pools.ts';
import { withTenantTransaction, type TenantScope } from '../../src/db/tenant-transaction.ts';
import { NotFoundError } from '../../src/errors.ts';
import { TenantBoundary } from '../../src/http/boundary.ts';
import { createTenentisServer } from '../../src/http/server.ts';
import { StaticTokenVerifier } from '../../src/identity/adapters/static-token-verifier.ts';
import { MembershipAuthorizer } from '../../src/identity/authorizer.ts';
import { definePermission } from '../../src/identity/roles.ts';
import { JobQueue, type EnqueueInput } from '../../src/jobs/queue.ts';
import type { JobHandler } from '../../src/jobs/tenant-job.ts';
import { defaultRetryDelayMs, JobWorker, type JobWorkerOptions } from '../../src/jobs/worker.ts';
import { contactJobHandlers } from '../../src/modules/contacts/jobs.ts';
import * as contacts from '../../src/modules/contacts/repository.ts';
import { TenentisMetrics } from '../../src/observability/instruments.ts';
import { createLogger } from '../../src/observability/logger.ts';
import type { Tenant } from '../../src/tenancy/provisioning.ts';
import { createTwoTenantWorld, ISSUER, lockJobQueue, openPools, rawClient, urls, type Member, type Pools, type TwoTenantWorld } from '../support/fixtures.ts';

const KEY = randomBytes(32).toString('base64url');
const WRITE = definePermission('test.write', 'member');

let pools: Pools;
let workerPool: pg.Pool;
let superuser: pg.Client;
let unlock: () => Promise<void>;
let world: TwoTenantWorld;
const queue = new JobQueue([KEY]);

beforeAll(async () => {
  pools = openPools(10);
  workerPool = createPool('worker', { connectionString: urls().worker, max: 4 });
  superuser = await rawClient('privileged');
});
beforeEach(async () => {
  unlock = await lockJobQueue(superuser);
  await superuser.query('DELETE FROM tenentis.jobs');
  world = await createTwoTenantWorld(pools);
});
afterEach(() => unlock());
afterAll(async () => {
  await superuser?.end();
  await workerPool?.end();
  await pools?.end();
});

const as = async <T>(m: Member, t: Tenant, work: (s: TenantScope) => Promise<T>) => withTenantTransaction(pools.app, await world.contextFor(m, t), work);
const enqueue = (input: Partial<EnqueueInput> = {}, m = world.alice, t = world.tenantA) => as(m, t, (s) => queue.enqueue(s, { type: 'test.job', payload: { n: 1 }, ...input }));
const worker = (handlers: Record<string, JobHandler>, extra: Partial<JobWorkerOptions> = {}) =>
  new JobWorker({ workerPool, appPool: pools.app, authorizer: new MembershipAuthorizer(pools.authz), keys: [KEY], handlers, retryDelayMs: () => 0, ...extra });
const handler = (handle: JobHandler['handle']): Record<string, JobHandler> => ({ 'test.job': { permission: WRITE, handle } });
const job = async (id: string) => (await superuser.query('SELECT status, attempts, last_error, envelope IS NULL AS emptied, lease_token FROM tenentis.jobs WHERE id = $1', [id])).rows[0];
const names = async (t: Tenant) => (await superuser.query('SELECT display_name FROM tenentis.contacts WHERE tenant_id = $1 ORDER BY 1', [t.id])).rows.map((r) => r.display_name);

describe('enqueue', () => {
  it('a job exists exactly when the transaction that asked for it was committed', async () => {
    await expect(as(world.alice, world.tenantA, async (s) => {
      await queue.enqueue(s, { type: 'test.job', payload: 1 });
      throw new Error('changed my mind');
    })).rejects.toThrow('changed my mind');
    expect((await superuser.query('SELECT count(*)::int AS n FROM tenentis.jobs')).rows[0].n).toBe(0);
    const { jobId, created } = await enqueue();
    expect([created, (await job(jobId)).status]).toEqual([true, 'queued']);
  });

  it('a dedupe key gives one job per tenant, also for concurrent requests', async () => {
    const results = await Promise.all(Array.from({ length: 8 }, () => enqueue({ dedupeKey: 'invoice-7' })));
    expect(results.filter((r) => r.created)).toHaveLength(1);
    expect(new Set(results.map((r) => r.jobId)).size).toBe(1);
    expect((await enqueue({ dedupeKey: 'invoice-7' }, world.bob, world.tenantB)).created).toBe(true);
  });

  it('refuses invalid input', async () => {
    for (const bad of [{ type: 'Nope' }, { type: 'nodot' }, { maxAttempts: 0 }, { maxAttempts: 51 }, { delaySeconds: 90_000 }, { delaySeconds: -1 }, { dedupeKey: '' }, { dedupeKey: 'a\u0000' }]) {
      await expect(enqueue(bad), JSON.stringify(bad)).rejects.toMatchObject({ code: 'validation_failed' });
    }
    expect(() => new JobQueue(['short'])).toThrow(/32 bytes/);
    expect(() => new JobQueue([])).toThrow(/at least one/);
  });
});

describe('execution', () => {
  it('runs in the tenant and with the identity of the author, and removes the payload', async () => {
    const seen: unknown[] = [];
    const { jobId } = await enqueue({ payload: { name: 'from job' } });
    const n = await worker(handler(async (s, payload, { jobId: id }) => {
      seen.push([s.tenantId, s.subjectId, s.role, id, payload]);
      await contacts.createContact(s, { displayName: (payload as { name: string }).name });
    })).runOnce();
    expect(n).toBe(1);
    expect(seen).toEqual([[world.tenantA.id, world.alice.subjectId, 'owner', jobId, { name: 'from job' }]]);
    expect(await names(world.tenantA)).toEqual(['from job']);
    expect(await names(world.tenantB)).toEqual([]);
    expect(await job(jobId)).toMatchObject({ status: 'completed', attempts: 1, emptied: true, lease_token: null });
  });

  it('many workers at once: every job is executed once', async () => {
    const jobs = await Promise.all(Array.from({ length: 40 }, (_, i) => enqueue({ payload: { i } }, i % 2 ? world.alice : world.bob, i % 2 ? world.tenantA : world.tenantB)));
    const h = handler(async (s, p) => void (await contacts.createContact(s, { displayName: `job ${String((p as { i: number }).i).padStart(2, '0')}` })));
    const workers = Array.from({ length: 5 }, () => worker(h, { concurrency: 3 }));
    let total = 0;
    for (let round = 0; round < 30 && total < jobs.length; round += 1) total += (await Promise.all(workers.map((w) => w.runOnce()))).reduce((a, b) => a + b, 0);
    expect(total).toBe(40);
    const all = [...(await names(world.tenantA)), ...(await names(world.tenantB))].sort();
    expect(all).toEqual(Array.from({ length: 40 }, (_, i) => `job ${String(i).padStart(2, '0')}`));
  });

  it('a tenant with a long backlog does not starve another one', async () => {
    for (let i = 0; i < 30; i += 1) await enqueue();
    await enqueue({}, world.bob, world.tenantB);
    const order: string[] = [];
    await worker(handler(async (s) => void order.push(s.tenantId)), { concurrency: 2 }).runOnce();
    expect(order.sort()).toEqual([world.tenantA.id, world.tenantB.id].sort());
  });

  it('leaves jobs of unknown types and jobs that are not due alone', async () => {
    const other = await enqueue({ type: 'other.job' });
    const later = await enqueue({ delaySeconds: 3600 });
    expect(await worker(handler(async () => {})).runOnce()).toBe(0);
    expect([(await job(other.jobId)).status, (await job(later.jobId)).status]).toEqual(['queued', 'queued']);
  });
});

describe('failure', () => {
  it('a failed attempt leaves nothing behind, is repeated, and succeeds once', async () => {
    const { jobId } = await enqueue();
    let calls = 0;
    const w = worker(handler(async (s) => {
      await contacts.createContact(s, { displayName: 'once' });
      if ((calls += 1) < 3) throw new Error('customer-secret in a message');
    }));
    await w.runOnce();
    expect(await job(jobId)).toMatchObject({ status: 'queued', attempts: 1, last_error: 'handler_failed' });
    expect(await names(world.tenantA)).toEqual([]);
    await w.runOnce();
    await w.runOnce();
    expect(await job(jobId)).toMatchObject({ status: 'completed', attempts: 3 });
    expect(await names(world.tenantA)).toEqual(['once']);
  });

  it('gives up after maxAttempts; an administrator can repeat it under their own name', async () => {
    const dave = await world.addMember(world.tenantA, 'member');
    const { jobId } = await enqueue({ maxAttempts: 2, payload: 'kept' }, dave);
    const failing = worker(handler(async () => Promise.reject(Object.assign(new Error('x'), { code: '40001' }))));
    for (let i = 0; i < 3; i += 1) await failing.runOnce();
    expect(await job(jobId)).toMatchObject({ status: 'dead', attempts: 2, last_error: 'error_40001', emptied: false });

    await expect(as(dave, world.tenantA, (s) => queue.requeue(s, jobId))).rejects.toMatchObject({ code: 'forbidden' });
    await expect(as(world.bob, world.tenantB, (s) => queue.requeue(s, jobId))).rejects.toBeInstanceOf(NotFoundError);
    await world.provisioning.setMembershipStatus(world.tenantA.id, dave.subjectId, 'revoked');
    await as(world.alice, world.tenantA, (s) => queue.requeue(s, jobId));
    const seen: unknown[] = [];
    await worker(handler(async (s, p) => void seen.push([s.subjectId, p]))).runOnce();
    expect(seen).toEqual([[world.alice.subjectId, 'kept']]);
    const { rows } = await superuser.query("SELECT actor_subject_id, data FROM tenentis.audit_events WHERE event_type = 'core.job.requeued' AND target_id = $1", [jobId]);
    expect(rows).toEqual([{ actor_subject_id: world.alice.subjectId, data: { type: 'test.job', originalAuthor: dave.subjectId } }]);
  });

  it.each([
    ['the author is no longer a member', async (_id: string, m: Member) => world.provisioning.setMembershipStatus(world.tenantA.id, m.subjectId, 'revoked'), 'forbidden'],
    ['the author may no longer do this', async (_id: string, m: Member) => world.provisioning.grantMembership({ tenantId: world.tenantA.id, subjectId: m.subjectId, role: 'viewer' }), 'forbidden'],
    ['the tenant is suspended', async () => world.provisioning.setTenantStatus(world.tenantA.id, 'suspended'), 'forbidden'],
    ['the envelope was altered', async (id: string) => superuser.query("UPDATE tenentis.jobs SET envelope = envelope || 'x' WHERE id = $1", [id]), 'job_rejected'],
  ])('is final without running the handler when %s', async (_name, change, code) => {
    const dave = await world.addMember(world.tenantA, 'member');
    const { jobId } = await enqueue({}, dave);
    await change(jobId, dave);
    const handle = vi.fn(async () => {});
    await worker(handler(handle)).runOnce();
    expect(handle).not.toHaveBeenCalled();
    expect(await job(jobId)).toMatchObject({ status: 'dead', attempts: 1, last_error: code });
  });

  it('refuses an envelope that was signed for another job, by another key, or has expired', async () => {
    const a = await enqueue();
    const b = await enqueue({}, world.bob, world.tenantB);
    await superuser.query('UPDATE tenentis.jobs SET envelope = (SELECT envelope FROM tenentis.jobs WHERE id = $2) WHERE id = $1', [a.jobId, b.jobId]);
    const expired = await enqueue({ ttlSeconds: 0.001 });
    const handle = vi.fn(async () => {});
    await worker(handler(handle)).runOnce();
    expect((await job(a.jobId)).last_error).toBe('job_rejected');
    expect((await job(expired.jobId)).last_error).toBe('job_rejected');
    expect(handle).toHaveBeenCalledTimes(1); // only b
    const c = await enqueue();
    await worker(handler(handle), { keys: [randomBytes(32).toString('hex')] }).runOnce();
    expect((await job(c.jobId)).last_error).toBe('job_rejected');
    const d = await enqueue();
    await worker(handler(handle), { keys: [randomBytes(32).toString('hex'), KEY] }).runOnce(); // key rotation
    expect((await job(d.jobId)).status).toBe('completed');
  });
});

describe('crashes', () => {
  const crash = (id: string, attempts = 1) => // as if a worker took the job and died
    superuser.query("UPDATE tenentis.jobs SET status = 'running', attempts = $2, lease_token = gen_random_uuid(), lease_expires_at = now() - interval '1 second' WHERE id = $1", [id, attempts]);

  it('a job whose worker died is executed by the next one; one that kills workers ends as dead', async () => {
    const { jobId } = await enqueue();
    await crash(jobId);
    await worker(handler(async (s) => void (await contacts.createContact(s, { displayName: 'recovered' })))).runOnce();
    expect(await job(jobId)).toMatchObject({ status: 'completed', attempts: 2 });
    expect(await names(world.tenantA)).toEqual(['recovered']);
    const poison = await enqueue();
    await crash(poison.jobId, 5);
    await worker(handler(async () => {})).runOnce();
    expect(await job(poison.jobId)).toMatchObject({ status: 'dead', last_error: 'lease_expired' });
  });

  it('a slow handler whose lease expired is not executed twice: its row lock keeps others away', async () => {
    const { jobId } = await enqueue();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const slow = worker(handler(async (s) => {
      await contacts.createContact(s, { displayName: 'slow' });
      await gate;
    }), { leaseSeconds: 0 });
    const running = slow.runOnce();
    await expect.poll(async () => (await job(jobId)).status).toBe('running');
    await new Promise((resolve) => setTimeout(resolve, 50));
    const second = vi.fn(async () => {});
    expect(await worker(handler(second)).runOnce()).toBe(0);
    release();
    await running;
    expect(second).not.toHaveBeenCalled();
    expect(await job(jobId)).toMatchObject({ status: 'completed', attempts: 1 });
    expect(await names(world.tenantA)).toEqual(['slow']);
  });

  it('a worker that lost its lease before it started writes nothing', async () => {
    const { jobId } = await enqueue();
    const metrics = new TenentisMetrics();
    const authorizer = new MembershipAuthorizer(pools.authz);
    const w = worker(handler(async (s) => void (await contacts.createContact(s, { displayName: 'late' }))), {
      metrics,
      authorizer: {
        authorizeSubject: async (subject) => {
          await superuser.query('UPDATE tenentis.jobs SET lease_token = gen_random_uuid() WHERE id = $1', [jobId]); // another worker took it
          return authorizer.authorizeSubject(subject);
        },
      },
    });
    await w.runOnce();
    expect(await names(world.tenantA)).toEqual([]);
    expect((await job(jobId)).status).toBe('running'); // still belongs to the other worker
    expect(await metrics.registry.render()).toContain('tenentis_jobs_total{type="test.job",outcome="lost"} 1');
  });
});

describe('the running loop', () => {
  it('picks up jobs, reports metrics and logs without payloads, and stops only after running jobs finished', async () => {
    const metrics = new TenentisMetrics();
    const lines: string[] = [];
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => (finish = resolve));
    const w = worker(handler(async () => gate), { pollMs: 20, metrics, log: createLogger({ write: (l) => lines.push(l) }) });
    w.start();
    expect(() => w.start()).toThrow(/already running/);
    const { jobId } = await enqueue({ payload: 'customer-secret' });
    await expect.poll(async () => (await job(jobId)).status).toBe('running');
    let stopped = false;
    const stopping = w.stop().then(() => (stopped = true));
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(stopped).toBe(false);
    finish();
    await stopping;
    expect((await job(jobId)).status).toBe('completed');
    const next = await enqueue();
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect((await job(next.jobId)).status).toBe('queued');
    const text = await metrics.registry.render();
    expect(text).toContain('tenentis_jobs_total{type="test.job",outcome="completed"} 1');
    expect(text).toContain('tenentis_jobs_backlog{state="dead"} 0');
    expect(lines.join('\n')).toContain('job completed');
    expect(lines.join('\n')).not.toContain('customer-secret');
  });

  it('survives a queue that is not reachable', async () => {
    const broken = createPool('worker', { connectionString: urls().worker.replace(/:\d+\//, ':1/'), max: 1 });
    const lines: string[] = [];
    const w = worker(handler(async () => {}), { workerPool: broken, pollMs: 10, log: createLogger({ write: (l) => lines.push(l) }) });
    w.start();
    await expect.poll(() => lines.length).toBeGreaterThan(2);
    await w.stop();
    await broken.end();
    expect(lines[0]).toContain('job queue is not reachable');
  });

  it('purges only what is old enough', async () => {
    const ids = await Promise.all(Array.from({ length: 4 }, () => enqueue()));
    const set = (i: number, status: string, days: number) => superuser.query('UPDATE tenentis.jobs SET status = $2, finished_at = now() - make_interval(days => $3) WHERE id = $1', [ids[i]!.jobId, status, days]);
    await set(0, 'completed', 8);
    await set(1, 'completed', 6);
    await set(2, 'dead', 31);
    await set(3, 'dead', 8);
    expect(await worker(handler(async () => {})).purge()).toBe(2);
    expect((await superuser.query('SELECT id FROM tenentis.jobs ORDER BY id')).rows.map((r) => r.id)).toEqual([ids[1]!.jobId, ids[3]!.jobId].sort());
  });
});

it('retry pauses double up to an hour, with some spread', () => {
  expect([1, 2, 3, 20].map((n) => defaultRetryDelayMs(n, 0.5))).toEqual([5_000, 10_000, 20_000, 3_600_000]);
  expect([defaultRetryDelayMs(1, 0), defaultRetryDelayMs(1, 1)]).toEqual([4_000, 6_000]);
});

describe('the worker role itself, with any SQL', () => {
  it('reaches the job table and nothing else, and cannot invent, move or complete jobs', async () => {
    const { jobId } = await enqueue();
    const c = await rawClient('worker');
    try {
      for (const t of ['tenants', 'subjects', 'memberships', 'contacts', 'audit_events', 'invitations', 'idempotency_keys']) {
        await expect(c.query(`SELECT * FROM tenentis.${t}`), t).rejects.toMatchObject({ code: '42501' });
      }
      for (const change of [`tenant_id = '${world.tenantB.id}'`, `created_by = '${world.bob.subjectId}'`, "envelope = 'x'", "type = 'a.b'"]) {
        await expect(c.query(`UPDATE tenentis.jobs SET ${change}`), change).rejects.toMatchObject({ code: '42501' });
      }
      await expect(c.query("INSERT INTO tenentis.jobs (id, type, envelope) VALUES (gen_random_uuid(), 'a.b', 'x')")).rejects.toMatchObject({ code: '42501' });
      await expect(c.query("UPDATE tenentis.jobs SET status = 'completed', finished_at = now()")).rejects.toMatchObject({ code: '42501' });
      expect((await c.query('DELETE FROM tenentis.jobs')).rowCount).toBe(0);
      expect((await job(jobId)).status).toBe('queued');
    } finally {
      await c.end();
    }
  });
});

it('over HTTP: an import is accepted, executed, visible to administrators only, and a dead one can be repeated', async () => {
  const verifier = new StaticTokenVerifier([world.alice, world.carol, world.bob].map((m) => ({ token: m.token, issuer: ISSUER, subject: m.externalId })));
  const server: Server = createTenentisServer({ boundary: new TenantBoundary({ verifier, authorizer: new MembershipAuthorizer(pools.authz), appPool: pools.app }), jobs: queue });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/tenants/${world.tenantA.id}`;
  const call = async (m: Member, method: string, path: string, body?: unknown) => {
    const r = await fetch(`${base}/${path}`, { method, headers: { authorization: `Bearer ${m.token}`, 'content-type': 'application/json' }, ...(method === 'POST' ? { body: JSON.stringify(body ?? {}) } : {}) });
    return { status: r.status, body: (await r.json()) as any };
  };
  try {
    expect((await call(world.alice, 'POST', 'contact-imports', { contacts: [] })).status).toBe(422);
    expect((await call(world.carol, 'POST', 'contact-imports', { contacts: [{ displayName: 'a' }] })).status).toBe(403);
    const ok = await call(world.alice, 'POST', 'contact-imports', { contacts: [{ displayName: 'Ana' }, { displayName: 'Rui' }] });
    const bad = await call(world.alice, 'POST', 'contact-imports', { contacts: [{ displayName: 'Half' }, { displayName: '' }] });
    expect([ok.status, bad.status]).toEqual([202, 202]);
    await worker(contactJobHandlers).runOnce();
    expect(await names(world.tenantA)).toEqual(['Ana', 'Rui']); // all or nothing
    const dead = await call(world.alice, 'GET', 'jobs?status=dead');
    expect(dead.body.data).toMatchObject([{ id: bad.body.data.jobId, type: 'contacts.import', last_error: 'validation_failed' }]);
    expect(JSON.stringify(dead.body)).not.toContain('envelope');
    expect((await call(world.carol, 'GET', 'jobs')).status).toBe(403);
    expect((await call(world.bob, 'GET', 'jobs')).status).toBe(403);
    expect((await call(world.alice, 'GET', 'jobs?status=lost')).status).toBe(422);
    expect((await call(world.alice, 'POST', `jobs/${bad.body.data.jobId}/requeue`)).body.data).toMatchObject({ status: 'queued', attempts: 0 });
    expect((await call(world.alice, 'POST', `jobs/${ok.body.data.jobId}/requeue`)).status).toBe(404);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
