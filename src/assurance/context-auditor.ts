import { randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { createPool } from '../db/pools.ts';
import { sql } from '../db/sql.ts';
import { withTenantTransaction, type TenantScope } from '../db/tenant-transaction.ts';
import { AuthorizationError } from '../errors.ts';
import { TenantBoundary } from '../http/boundary.ts';
import { createTenentisServer } from '../http/server.ts';
import { StaticTokenVerifier } from '../identity/adapters/static-token-verifier.ts';
import { MembershipAuthorizer } from '../identity/authorizer.ts';
import { JobRejectedError, sealTenantJob, TenantJobRunner } from '../jobs/tenant-job.ts';
import { contactsModule } from '../modules/contacts/module.ts';
import * as contacts from '../modules/contacts/repository.ts';
import { TenantProvisioning } from '../tenancy/provisioning.ts';
import { assertLocalTarget } from './attack-simulator.ts';
import { syntheticPrincipal, type DisposableDatabase, type SyntheticMember, type SyntheticWorld } from './disposable.ts';
import { held, scenario, violated, type Observation, type ScenarioFamily, type ScenarioResult } from './scenario.ts';

/**
 * Tenant context auditor, runtime half. Follows tenant context from a request,
 * an asynchronous step or a queued job down to the rows the database returns.
 * Uses the real API server, authorizer, job runner and pools.
 */
export async function auditContextPropagation(db: Pick<DisposableDatabase, 'app' | 'authz' | 'admin'>, world: SyntheticWorld): Promise<ScenarioResult[]> {
  assertLocalTarget(db.app);
  const { a, b } = world;
  const app = createPool('app', { connectionString: db.app, max: 3 });
  const authz = createPool('authz', { connectionString: db.authz, max: 3 });
  const admin = createPool('admin', { connectionString: db.admin, max: 1 });
  const tokens = { a: randomBytes(24).toString('hex'), b: randomBytes(24).toString('hex') };
  const authorizer = new MembershipAuthorizer(authz);
  const verifier = new StaticTokenVerifier([
    { token: tokens.a, issuer: a.principal.issuer, subject: a.principal.subject },
    { token: tokens.b, issuer: b.principal.issuer, subject: b.principal.subject },
  ], { NODE_ENV: 'development' }); // synthetic identities; assertLocalTarget refused production
  const server = createTenentisServer({ boundary: new TenantBoundary({ verifier, authorizer, appPool: app }) });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const check = (family: ScenarioFamily, name: string, title: string, fn: () => Promise<Observation>) =>
    scenario({ id: `${family}:${name}`, family, object: family, title }, fn);
  const get = async (tenant: SyntheticMember, token: string, headers: Record<string, string> = {}): Promise<{ status: number; names: string[] }> => {
    const res = await fetch(`${base}/v1/tenants/${tenant.tenantId}/contacts`, { headers: { authorization: `Bearer ${token}`, ...headers } });
    const body = (await res.json()) as { data?: { display_name: string }[] };
    return { status: res.status, names: (body.data ?? []).map((c) => c.display_name) };
  };
  const tenantsSeen = async (scope: TenantScope): Promise<string[]> =>
    (await scope.db.query<{ t: string }>(sql`SELECT DISTINCT tenant_id::text AS t FROM tenentis.contacts`)).map((r) => r.t);
  const only = (seen: string[], tenant: SyntheticMember): boolean => seen.length === 1 && seen[0] === tenant.tenantId;

  const key = randomBytes(32).toString('hex');
  const runner = new TenantJobRunner({
    keys: [key], authorizer, appPool: app,
    handlers: { report: { permission: contactsModule.permissions.read, handle: (scope) => tenantsSeen(scope) } },
  });
  const seal = (who: SyntheticMember) => sealTenantJob(key, who.context, { type: 'report', payload: {} });
  const refused = async (sealed: string, type: typeof JobRejectedError | typeof AuthorizationError, now?: number): Promise<Observation> => {
    try {
      const seen = await runner.run(sealed, now);
      return violated(`the job ran and saw ${JSON.stringify(seen)}`);
    } catch (error) {
      if (error instanceof type) return held(error instanceof AuthorizationError ? `refused: ${error.reason}` : `refused: ${error.message}`);
      throw error;
    }
  };

  try {
    return [
      await check('api', 'concurrent-tenants', 'Requests of two tenants at the same time', async () => {
        const seen = await Promise.all(Array.from({ length: 30 }, (_, i) => (i % 2 === 0 ? get(a, tokens.a) : get(b, tokens.b))));
        const wrong = seen.filter((r, i) => r.status !== 200 || r.names.length !== 1 || r.names[0] !== `Synthetic contact ${i % 2 === 0 ? 'a' : 'b'}`);
        return wrong.length === 0 ? held('30 interleaved requests, each returned only its own row') : violated(`${wrong.length} of 30 responses were wrong: ${JSON.stringify(wrong[0])}`);
      }),
      await check('api', 'foreign-route', "Open another tenant's route", async () => {
        const r = await get(b, tokens.a);
        return r.status === 403 ? held('403') : violated(`status ${r.status}`);
      }),
      await check('api', 'spoofed-header', 'Name another tenant in a header', async () => {
        const r = await get(a, tokens.a, { 'x-tenant-id': b.tenantId, 'x-organization-id': b.tenantId });
        return r.status === 200 && r.names.join() === 'Synthetic contact a' ? held('the header was ignored') : violated(`status ${r.status}, rows ${r.names.join()}`);
      }),
      await check('async', 'parallel-queries', 'Parallel queries inside one transaction', () =>
        withTenantTransaction(app, a.context, async (scope) => {
          const seen = await Promise.all([tenantsSeen(scope), tenantsSeen(scope), tenantsSeen(scope)]);
          return seen.every((s) => only(s, a)) ? held('3 parallel queries saw only their tenant') : violated(JSON.stringify(seen));
        })),
      await check('async', 'after-await', 'Interleaved transactions that pause between queries', async () => {
        const seen = await Promise.all([a, b, a, b].map((who) =>
          withTenantTransaction(app, who.context, async (scope) => {
            await new Promise((resolve) => setTimeout(resolve, 10));
            return only(await tenantsSeen(scope), who);
          })));
        return seen.every(Boolean) ? held('4 overlapping transactions kept their tenant across await') : violated('a transaction saw another tenant after await');
      }),
      await check('async', 'escaped-scope', 'Use a scope after its transaction', async () => {
        const escaped = await withTenantTransaction(app, a.context, async (scope) => ({ scope }));
        const result = await tenantsSeen(escaped.scope).then((s) => JSON.stringify(s), () => null);
        return result === null ? held('the handle refuses to run') : violated(`the handle still returned ${result}`);
      }),
      await check('background-job', 'own-tenant', 'Queued jobs of two tenants, run together', async () => {
        const seen = (await Promise.all([a, b, a, b].map((who) => runner.run(seal(who))))) as string[][];
        return seen.every((s, i) => only(s, i % 2 === 0 ? a : b)) ? held('4 jobs, each saw only its own tenant') : violated(JSON.stringify(seen));
      }),
      await check('background-job', 'tampered-tenant', 'Change the tenant inside a queued job', () => {
        const [prefix, version, body, signature] = seal(a).split('.');
        const envelope = JSON.parse(Buffer.from(body!, 'base64url').toString()) as Record<string, unknown>;
        const forged = Buffer.from(JSON.stringify({ ...envelope, tenantId: b.tenantId })).toString('base64url');
        return refused([prefix, version, forged, signature].join('.'), JobRejectedError);
      }),
      await check('background-job', 'foreign-key', 'Queue a job signed with another key', () =>
        refused(sealTenantJob(randomBytes(32).toString('hex'), a.context, { type: 'report', payload: {} }), JobRejectedError)),
      await check('background-job', 'expired', 'Run an expired job', () => refused(seal(a), JobRejectedError, Date.now() + 25 * 60 * 60 * 1000)),
      await check('background-job', 'revoked-member', 'Run a job of a member revoked after queueing', async () => {
        const provisioning = new TenantProvisioning(admin, 'isolation-assurance');
        const principal = syntheticPrincipal(`leaver-${randomBytes(4).toString('hex')}`);
        const subject = await provisioning.ensureSubject({ issuer: principal.issuer, externalId: principal.subject });
        await provisioning.grantMembership({ tenantId: a.tenantId, subjectId: subject.id, role: 'member' });
        const sealed = seal({ ...a, context: await authorizer.authorize(principal, a.tenantId) });
        const before = (await runner.run(sealed)) as string[];
        if (!only(before, a)) return violated(`before revocation the job saw ${JSON.stringify(before)}`);
        await provisioning.setMembershipStatus(a.tenantId, subject.id, 'revoked');
        return refused(sealed, AuthorizationError);
      }),
    ];
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await Promise.all([app.end(), authz.end(), admin.end()]);
  }
}
