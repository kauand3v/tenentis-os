/** Node part of scripts/recovery-drill.sh; not useful alone. */
import { execFileSync } from 'node:child_process';
import { connect, createServer, type AddressInfo, type Socket } from 'node:net';
import pg from 'pg';
import { runBootstrap } from '../src/db/bootstrap.ts';
import { checkDatabase } from '../src/db/check.ts';
import { runMigrations } from '../src/db/migrate.ts';
import { createPool } from '../src/db/pools.ts';
import { withTenantTransaction } from '../src/db/tenant-transaction.ts';
import { MembershipAuthorizer } from '../src/identity/authorizer.ts';
import { createTrustedPrincipal } from '../src/identity/principal.ts';
import { createContact } from '../src/modules/contacts/repository.ts';
import { TenantProvisioning } from '../src/tenancy/provisioning.ts';

const env = (name: string): string => {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set; run scripts/recovery-drill.sh`);
  return value;
};
const password = env('DRILL_PASSWORD');
const url = (role: string, port: string | number): string => `postgres://${role}:${password}@127.0.0.1:${port}/postgres`;
const person = { issuer: 'https://idp.drill.invalid', subject: 'drill', verifiedBy: 'recovery-drill' };
const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function superuser<T>(port: string | number, work: (c: pg.Client) => Promise<T>): Promise<T> {
  const c = new pg.Client({ connectionString: url('postgres', port) });
  await c.connect();
  try {
    return await work(c);
  } finally {
    await c.end();
  }
}
const names = (port: string | number): Promise<string[]> =>
  superuser(port, async (c) => (await c.query<{ display_name: string }>('SELECT display_name FROM tenentis.contacts')).rows.map((r) => r.display_name));

/** Opens pools on one port and returns a function that writes a contact through the tenant boundary. */
async function writer(port: string | number) {
  const options = { max: 2, connectTimeoutMs: 1_000, queryTimeoutMs: 1_000 };
  const app = createPool('app', { connectionString: url('tenentis_app', port), ...options });
  const authz = createPool('authz', { connectionString: url('tenentis_authz', port), ...options });
  const tenant = await superuser(env('DRILL_PRIMARY_PORT'), async (c) => (await c.query<{ value: string }>("SELECT value FROM public.drill WHERE key = 'tenant'")).rows[0]!.value);
  const authorizer = new MembershipAuthorizer(authz);
  return {
    write: async (name: string) => withTenantTransaction(app, await authorizer.authorize(createTrustedPrincipal(person), tenant), (s) => createContact(s, { displayName: name })),
    end: () => Promise.all([app.end(), authz.end()]),
  };
}

async function prepare(): Promise<void> {
  const port = env('DRILL_PRIMARY_PORT');
  await runBootstrap(url('postgres', port), { migrator: password, app: password, authz: password, admin: password });
  await runMigrations(url('tenentis_migrator', port));
  const admin = createPool('admin', { connectionString: url('tenentis_admin', port), max: 1 });
  const provisioning = new TenantProvisioning(admin, 'recovery-drill');
  const tenant = await provisioning.createTenant({ slug: 'drill', displayName: 'Drill', status: 'active' });
  const subject = await provisioning.ensureSubject({ issuer: person.issuer, externalId: person.subject });
  await provisioning.grantMembership({ tenantId: tenant.id, subjectId: subject.id, role: 'owner' });
  await admin.end();
  await superuser(port, async (c) => {
    await c.query('CREATE TABLE public.drill (key text PRIMARY KEY, value text NOT NULL)');
    await c.query("INSERT INTO public.drill VALUES ('tenant', $1)", [tenant.id]);
  });
}

async function pitrWrites(): Promise<void> {
  const port = env('DRILL_PRIMARY_PORT');
  const w = await writer(port);
  const mark = (key: string) => superuser(port, (c) => c.query('INSERT INTO public.drill VALUES ($1, clock_timestamp()::text)', [key]));
  await w.write('before the mistake');
  await pause(200);
  await mark('target');
  await pause(200);
  await w.write('the mistake');
  await mark('after');
  await w.end();
}

async function failover(): Promise<void> {
  let upstream = Number(env('DRILL_PRIMARY_PORT'));
  const sockets = new Set<Socket>();
  // Stands in for the address that a real installation moves to the new primary.
  const address = createServer((client) => {
    const server = connect(upstream, '127.0.0.1');
    for (const [a, b] of [[client, server], [server, client]] as const) {
      sockets.add(a);
      a.on('error', () => {}).on('close', () => (sockets.delete(a), b.destroy()));
      a.pipe(b);
    }
  });
  await new Promise<void>((resolve) => address.listen(0, '127.0.0.1', resolve));
  const w = await writer((address.address() as AddressInfo).port);

  const acknowledged: string[] = [];
  const refused: string[] = [];
  let lastGood = 0;
  let longestGap = 0;
  let stop = false;
  const writing = (async () => {
    for (let i = 0; !stop; i += 1) {
      const name = `w${i}`;
      try {
        await w.write(name);
        const now = performance.now();
        if (lastGood > 0) longestGap = Math.max(longestGap, now - lastGood);
        lastGood = now;
        acknowledged.push(name);
      } catch {
        refused.push(name);
        await pause(20);
      }
    }
  })();
  await pause(1_500);
  const before = acknowledged.length;
  execFileSync('docker', ['kill', `${env('DRILL_ID')}-primary`]);
  const standby = Number(env('DRILL_STANDBY_PORT'));
  await superuser(standby, (c) => c.query('SELECT pg_promote(true)'));
  upstream = standby;
  sockets.forEach((s) => s.destroy());
  await pause(2_500);
  stop = true;
  await writing;
  await w.end();
  address.close();

  const stored = new Set(await names(standby));
  const lost = acknowledged.filter((n) => !stored.has(n));
  const unsure = refused.filter((n) => stored.has(n));
  const failed = (await checkDatabase(url('tenentis_migrator', standby))).filter((c) => c.status === 'fail');
  console.log(`   ${before} writes before, ${acknowledged.length - before} after the failover, ${refused.length} refused`);
  console.log(`   acknowledged but lost (asynchronous replication allows some): ${lost.length}`);
  console.log(`   answered with an error but stored: ${unsure.length}`);
  console.log(`   longest time without a successful write: ${Math.round(longestGap)} ms, with an immediate manual promotion`);
  if (before === 0 || acknowledged.length === before) throw new Error('writing did not resume');
  if (failed.length > 0) throw new Error(`db:check on the new primary: ${failed.map((f) => `${f.name}: ${f.detail}`).join('; ')}`);
}

async function verifyPitr(): Promise<void> {
  const port = env('DRILL_PITR_PORT');
  const found = await names(port);
  console.log(`   rows: ${found.join(', ')}`);
  if (found.join() !== 'before the mistake') throw new Error('the recovered database does not end where it should');
  const failed = (await checkDatabase(url('tenentis_migrator', port))).filter((c) => c.status === 'fail');
  if (failed.length > 0) throw new Error(`db:check: ${failed.map((f) => `${f.name}: ${f.detail}`).join('; ')}`);
}

const steps: Record<string, () => Promise<void>> = { prepare, 'pitr-writes': pitrWrites, failover, 'verify-pitr': verifyPitr };
await steps[process.argv[2] ?? '']!();
