/**
 * pnpm bench [--seconds <per scenario>] [--json <file>]
 *
 * Measures the tenant boundary on a DISPOSABLE server and prints Markdown.
 * TENENTIS_BENCH_DATABASE_ADMIN_URL is a superuser URL of a throwaway server: a
 * database is created and dropped, and the passwords of its tenentis_* roles are
 * replaced. TENENTIS_BENCH_POOLER_URL adds a run through PgBouncer.
 *
 * Closed loop: every client sends its next request when the last one is
 * answered, so latency under overload is understated. Load generator, API and
 * database share this machine, so throughput is a lower bound for the API and
 * says nothing about a real network. Compare runs on the same machine only.
 */
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { Agent, request } from 'node:http';
import { cpus, totalmem } from 'node:os';
import { parseArgs } from 'node:util';
import { Worker } from 'node:worker_threads';
import pg from 'pg';
import { withDisposableDatabase } from '../src/assurance/disposable.ts';
import { recordAuditEvent } from '../src/audit/audit.ts';
import { createPool } from '../src/db/pools.ts';
import { withTenantTransaction } from '../src/db/tenant-transaction.ts';
import { MembershipAuthorizer } from '../src/identity/authorizer.ts';
import { createTrustedPrincipal } from '../src/identity/principal.ts';
import { JobQueue } from '../src/jobs/queue.ts';
import { JobWorker } from '../src/jobs/worker.ts';
import { definePermission } from '../src/identity/roles.ts';
import { createContact, getContact, pageContacts } from '../src/modules/contacts/repository.ts';
import { assertDisposableServer } from './guard.ts';

const { values: args } = parseArgs({ options: { seconds: { type: 'string', default: '1' }, json: { type: 'string' } } });
const SECONDS = Number(args.seconds);
const adminUrl = process.env.TENENTIS_BENCH_DATABASE_ADMIN_URL;
if (!adminUrl) throw new Error('TENENTIS_BENCH_DATABASE_ADMIN_URL is required (superuser URL of a throwaway server)');
assertDisposableServer(adminUrl);
const poolerUrl = process.env.TENENTIS_BENCH_POOLER_URL || undefined;

const TENANTS = 2_000;
const CONTACTS = 50; // per small tenant
const LARGE = 200_000;
const ISSUER = 'https://bench.tenentis.invalid';

interface Row {
  readonly group: string;
  readonly name: string;
  readonly clients: number;
  readonly perSecond: number;
  readonly p50: number;
  readonly p95: number;
  readonly p99: number;
  readonly errors: number;
  readonly count: number;
}
const rows: Row[] = [];

async function measure(group: string, name: string, clients: number, work: (i: number) => Promise<unknown>): Promise<Row> {
  let i = 0;
  const loop = async (until: number, samples: number[] | null, failed: { n: number }): Promise<void> => {
    while (performance.now() < until) {
      const start = performance.now();
      try {
        await work((i += 1));
        samples?.push(performance.now() - start);
      } catch {
        failed.n += 1;
      }
    }
  };
  const failed = { n: 0 };
  const warm = performance.now() + 300;
  await Promise.all(Array.from({ length: clients }, () => loop(warm, null, { n: 0 })));
  const samples: number[] = [];
  const start = performance.now();
  await Promise.all(Array.from({ length: clients }, () => loop(start + SECONDS * 1000, samples, failed)));
  const elapsed = (performance.now() - start) / 1000;
  samples.sort((a, b) => a - b);
  const at = (q: number): number => Math.round((samples[Math.min(samples.length - 1, Math.floor(samples.length * q))] ?? NaN) * 100) / 100;
  const row = { group, name, clients, perSecond: Math.round(samples.length / elapsed), p50: at(0.5), p95: at(0.95), p99: at(0.99), errors: failed.n, count: samples.length };
  rows.push(row);
  console.error(`${group.padEnd(12)} ${name.padEnd(52)} ${String(clients).padStart(3)} clients  ${String(row.perSecond).padStart(6)}/s  p50 ${row.p50}  p95 ${row.p95}  p99 ${row.p99}  errors ${row.errors}`);
  return row;
}

const tenantId = (n: number): string => `00000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;
const LARGE_TENANT = 0;

async function seed(url: string): Promise<void> {
  const c = new pg.Client({ connectionString: url });
  c.on('error', () => {}); // the database is dropped when seeding fails; the first error counts
  await c.connect();
  const id = (offset: string) => `('00000000-0000-4000-8000-' || lpad(to_hex(${offset}), 12, '0'))::uuid`;
  await c.query(`INSERT INTO tenentis.tenants (id, slug, display_name, status) SELECT ${id('n')}, 'bench-' || n, 'T', 'active' FROM generate_series(0, ${TENANTS}) n`);
  await c.query(`INSERT INTO tenentis.subjects (id, issuer, external_id) SELECT ${id('n')}, '${ISSUER}', 's' || n FROM generate_series(0, ${TENANTS}) n`);
  await c.query(`INSERT INTO tenentis.memberships (tenant_id, subject_id, role) SELECT ${id('n')}, ${id('n')}, 'owner' FROM generate_series(0, ${TENANTS}) n`);
  await c.query("SELECT set_config('session_replication_role', 'replica', false)"); // lint-allow: seeds a throwaway database without triggers
  const contact = "md5(random()::text), 'u' || k || '@bench.invalid', jsonb_build_object('tier', CASE WHEN k % 1000 = 0 THEN 'gold' ELSE 'none' END), now() - random() * interval '365 days'";
  await c.query(`INSERT INTO tenentis.contacts (tenant_id, created_by, display_name, email, custom_fields, created_at) SELECT ${id('0')}, ${id('0')}, ${contact} FROM generate_series(1, ${LARGE}) k`);
  await c.query(`INSERT INTO tenentis.contacts (tenant_id, created_by, display_name, email, custom_fields, created_at) SELECT ${id('t')}, ${id('t')}, ${contact} FROM generate_series(1, ${TENANTS}) t, generate_series(1, ${CONTACTS}) k`);
  await c.query(`INSERT INTO tenentis.audit_events (tenant_id, actor_kind, actor_label, event_type, occurred_at) SELECT ${id('k % 100')}, 'platform_admin', 'bench', 'bench.seeded', now() - random() * interval '365 days' FROM generate_series(1, 200000) k`);
  await c.query(`INSERT INTO tenentis.field_definitions (tenant_id, entity_type, field_key, label, data_type) SELECT ${id('n')}, 'contact', 'tier', 'Tier', 'text' FROM generate_series(0, ${TENANTS}) n`);
  await c.query('VACUUM ANALYZE');
  await c.end();
}

/** The plan PostgreSQL chooses for the runtime role, with RLS. */
async function plans(url: string): Promise<string[]> {
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  const out: string[] = [];
  const queries: [string, string][] = [
    ['Contacts by name, first page', 'SELECT id FROM tenentis.contacts ORDER BY display_name, id LIMIT 51'],
    ['Contacts by name, page in the middle', "SELECT id FROM tenentis.contacts WHERE (display_name, id) > ('8', '00000000-0000-4000-8000-000000000000'::uuid) ORDER BY display_name, id LIMIT 51"],
    ['Contacts, newest first', 'SELECT id FROM tenentis.contacts ORDER BY created_at DESC, id DESC LIMIT 51'],
    ['Contacts by extension field', `SELECT id FROM tenentis.contacts WHERE custom_fields @> '{"tier":"gold"}' ORDER BY display_name, id LIMIT 51`],
    ['Contacts by e-mail', "SELECT id FROM tenentis.contacts WHERE email = 'u77@bench.invalid' ORDER BY display_name, id LIMIT 51"],
    ['Audit events, newest first', 'SELECT id FROM tenentis.audit_events ORDER BY occurred_at DESC, id DESC LIMIT 101'],
  ];
  for (const [name, text] of queries) {
    await c.query('BEGIN');
    await c.query("SELECT set_config('tenentis.tenant_id', $1, true), set_config('tenentis.subject_id', $1, true)", [tenantId(LARGE_TENANT)]);
    const { rows: plan } = await c.query<{ 'QUERY PLAN': string }>(`EXPLAIN (ANALYZE, BUFFERS, COSTS OFF, TIMING OFF) ${text}`);
    await c.query('ROLLBACK');
    const lines = plan.map((r) => r['QUERY PLAN']);
    const nodes = lines.filter((l) => /Scan|Sort|Limit/.test(l) && !/Sort Key|Sort Method/.test(l)).map((l) => l.replace(/^[\s>-]*/, '').replace(/ \(actual.*/, ''));
    out.push(`| ${name} | ${nodes.join(' / ')} | ${lines.find((l) => l.startsWith('Execution Time'))!.replace('Execution Time: ', '')} |`);
  }
  await c.end();
  return out;
}

await withDisposableDatabase(adminUrl, async (db) => {
  const started = performance.now();
  await seed(db.privileged);
  console.error(`seeded in ${Math.round(performance.now() - started)} ms`);
  const owner = new pg.Client({ connectionString: db.privileged });
  owner.on('error', () => {});
  await owner.connect();
  const version = (await owner.query<{ v: string }>("SELECT current_setting('server_version') AS v")).rows[0]!.v;
  const fsync = (await owner.query<{ v: string }>("SELECT current_setting('shared_buffers') || ', synchronous_commit ' || current_setting('synchronous_commit') AS v")).rows[0]!.v;

  const any = (): number => 1 + Math.floor(Math.random() * TENANTS);
  const principals = Array.from({ length: TENANTS + 1 }, (_, n) => createTrustedPrincipal({ issuer: ISSUER, subject: `s${n}`, verifiedBy: 'bench' }));
  const contactIds = (await owner.query<{ tenant_id: string; id: string }>(`SELECT DISTINCT ON (tenant_id) tenant_id, id FROM tenentis.contacts ORDER BY tenant_id, id`)).rows;
  const contactOf = new Map(contactIds.map((r) => [r.tenant_id, r.id]));

  for (const path of ['direct', ...(poolerUrl ? ['pgbouncer'] : [])] as const) {
    const via = (url: string): string => {
      if (path === 'direct') return url;
      const [u, p] = [new URL(url), new URL(poolerUrl!)];
      u.hostname = p.hostname;
      u.port = p.port;
      return u.toString();
    };
    const app = createPool('app', { connectionString: via(db.app), max: 10 });
    const authz = createPool('authz', { connectionString: via(db.authz), max: 5 });
    const authorizer = new MembershipAuthorizer(authz);
    const contexts = await Promise.all(principals.slice(0, 201).map((p, n) => authorizer.authorize(p, tenantId(n))));
    const large = contexts[LARGE_TENANT]!;
    const some = () => contexts[1 + Math.floor(Math.random() * 200)]!;

    await measure(path, 'SELECT 1 (one round trip)', 1, () => app.query('SELECT 1'));
    await measure(path, 'authorization', 1, () => { const n = any(); return authorizer.authorize(principals[n]!, tenantId(n)); });
    await measure(path, 'empty tenant transaction', 1, () => withTenantTransaction(app, some(), async () => null));
    await measure(path, 'read one contact', 1, () => { const c = some(); return withTenantTransaction(app, c, (s) => getContact(s, contactOf.get(c.tenantId)!)); });
    await measure(path, 'read one contact', 20, () => { const c = some(); return withTenantTransaction(app, c, (s) => getContact(s, contactOf.get(c.tenantId)!)); });
    await measure(path, 'create a contact, with its audit event', 10, () => withTenantTransaction(app, some(), (s) => createContact(s, { displayName: 'bench' })));
    if (path === 'direct') {
      await measure(path, 'one audit event', 10, () => withTenantTransaction(app, some(), (s) => recordAuditEvent(s, { eventType: 'bench.event' })));
      const lists = { 'by name': {}, 'newest first': { sort: '-created' }, 'by extension field': { customField: { key: 'tier', value: 'gold' } }, 'by e-mail': { email: 'u77@bench.invalid' } } as const;
      for (const [name, options] of Object.entries(lists)) {
        await measure('200k tenant', `50 contacts ${name}`, 4, () => withTenantTransaction(app, large, (s) => pageContacts(s, options)));
      }
      let cursor: string | undefined;
      for (let i = 0; i < 200; i += 1) cursor = (await withTenantTransaction(app, large, (s) => pageContacts(s, { limit: 200, cursor }))).nextCursor!;
      await measure('200k tenant', '50 contacts by name, after 40,000 rows', 4, () => withTenantTransaction(app, large, (s) => pageContacts(s, { cursor })));

      const queue = new JobQueue(['bench-key-bench-key-bench-key-bench-key']);
      const JOBS = 1_000;
      for (let i = 0; i < JOBS; i += 100) await withTenantTransaction(app, contexts[1 + (i / 100)]!, async (s) => { for (let k = 0; k < 100; k += 1) await queue.enqueue(s, { type: 'bench.noop', payload: k }); });
      const workerPool = createPool('worker', { connectionString: db.worker, max: 2 });
      const worker = new JobWorker({ workerPool, appPool: app, authorizer, keys: ['bench-key-bench-key-bench-key-bench-key'], concurrency: 10, handlers: { 'bench.noop': { permission: definePermission('bench.run', 'viewer'), handle: async () => {} } } });
      const start = performance.now();
      let done = 0;
      while (done < JOBS) done += await worker.runOnce();
      const seconds = (performance.now() - start) / 1000;
      rows.push({ group: 'jobs', name: 'empty jobs, 1 worker with concurrency 10', clients: 1, perSecond: Math.round(JOBS / seconds), p50: NaN, p95: NaN, p99: NaN, errors: 0, count: JOBS });
      await workerPool.end();
    }
    await Promise.all([app.end(), authz.end()]);
  }

  // The API in its own thread, so that the load generator does not share its event loop.
  const loops: string[] = [];
  for (const [poolSize, clientCounts] of [[2, [50]], [10, [1, 10, 50, 150]], [20, [50]]] as const) {
    const worker = new Worker(new URL('./api-thread.ts', import.meta.url), { workerData: { app: db.app, authz: db.authz, poolSize, issuer: ISSUER } });
    const port = await new Promise<number>((resolve, reject) => worker.once('message', resolve).once('error', reject));
    const agent = new Agent({ keepAlive: true, maxSockets: 200 });
    const get = (n: number): Promise<void> =>
      new Promise((resolve, reject) => {
        const id = tenantId(n);
        request({ agent, port, host: '127.0.0.1', path: `/v1/tenants/${id}/contacts/${contactOf.get(id)}`, headers: { authorization: `Bearer ${'x'.repeat(24)}s${n}` } }, (res) => {
          res.resume();
          res.on('end', () => (res.statusCode === 200 ? resolve() : reject(new Error(String(res.statusCode)))));
        }).on('error', reject).end();
      });
    for (const clients of clientCounts) await measure('http', `GET one contact, ${TENANTS} tenants, app pool ${poolSize}`, clients, () => get(any()));
    const stats = await new Promise<{ p99: number; rss: number }>((resolve) => (worker.once('message', resolve), worker.postMessage('stats')));
    loops.push(`| ${poolSize} | ${clientCounts.join(', ')} | ${stats.p99.toFixed(1)} ms | ${Math.round(stats.rss / 2 ** 20)} MiB |`);
    agent.destroy();
    await worker.terminate();
  }

  const report = [
    `Machine: ${cpus().length} x ${cpus()[0]!.model.trim()}, ${Math.round(totalmem() / 2 ** 30)} GiB. Node.js ${process.version}. PostgreSQL ${version}, shared_buffers ${fsync}.`,
    `Data: ${TENANTS} tenants with ${CONTACTS} contacts each, one tenant with ${LARGE.toLocaleString('en')}, 200,000 audit events. ${SECONDS} s per line after a 0.3 s warm-up. Milliseconds.`,
    '', '| Group | Operation | Clients | Per second | Median | p95 | p99 | Errors | Samples |', '|---|---|---|---|---|---|---|---|---|',
    ...rows.map((r) => `| ${[r.group, r.name, r.clients, r.perSecond, r.p50, r.p95, r.p99, r.errors, r.count].map((v) => (Number.isNaN(v) ? '-' : v)).join(' | ')} |`),
    '', '| App pool | Clients | Event loop delay p99 | Memory (whole process) |', '|---|---|---|---|', ...loops,
    '', '| Query, tenant with 200k contacts | Plan | Execution |', '|---|---|---|', ...(await plans(db.app)),
  ].join('\n');
  await owner.end();
  console.log(report);
  if (args.json) writeFileSync(args.json, JSON.stringify({ id: randomUUID(), rows }, null, 2));
});
