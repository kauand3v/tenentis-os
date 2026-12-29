import { randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import pg from 'pg';
import { refuseDeclaredProduction } from '../config/runtime-mode.ts';
import { assertPoolRole, createPool } from '../db/pools.ts';
import { TenantBoundary } from '../http/boundary.ts';
import { createTenentisServer } from '../http/server.ts';
import { StaticTokenVerifier } from '../identity/adapters/static-token-verifier.ts';
import { MembershipAuthorizer } from '../identity/authorizer.ts';
import { TenantProvisioning } from '../tenancy/provisioning.ts';

/**
 * Tenant isolation evidence run.
 *
 * Exercises the real stack (node:http API -> TenantBoundary -> membership
 * authorization on the authz role -> withTenantTransaction on the app role ->
 * FORCE RLS) with SYNTHETIC data and returns one result per security property,
 * each with the observed evidence. It is meant to be shown to a prospective
 * buyer or reviewer: `pnpm demo:isolation` prints it as a report.
 *
 * It creates its own tenants and subjects (unique slugs), so it can run on any
 * migrated Tenentis database, but it is a demonstration tool: run it only on a
 * disposable or development database, never in production. It refuses to run
 * when NODE_ENV=production (the dev token verifier refuses as well).
 *
 * This is not a substitute for the security gate (`pnpm test:tenant`), which
 * covers more cases; it is the narrated, buyer-facing subset.
 */

export interface EvidenceUrls {
  /** tenentis_app connection URL. */
  readonly app: string;
  /** tenentis_authz connection URL. */
  readonly authz: string;
  /** tenentis_admin connection URL (used only to provision synthetic tenants). */
  readonly admin: string;
}

export interface EvidenceCheck {
  readonly id: string;
  readonly property: string;
  readonly passed: boolean;
  /** What was actually observed, in plain words. */
  readonly evidence: string;
}

export interface EvidenceReport {
  readonly checks: readonly EvidenceCheck[];
  readonly passed: boolean;
  readonly postgresVersion: string;
}

const ISSUER = 'https://demo.tenentis.invalid';

interface HttpResult {
  status: number;
  body: any;
}

export async function runIsolationEvidence(urls: EvidenceUrls, env = process.env): Promise<EvidenceReport> {
  refuseDeclaredProduction('the isolation demo', env);

  // max: 1 on the app pool forces every request onto the SAME pooled
  // connection, which is the worst case for context leakage between tenants.
  const appPool = createPool('app', { connectionString: urls.app, max: 1, applicationName: 'tenentis-demo-app' });
  const authzPool = createPool('authz', { connectionString: urls.authz, max: 2, applicationName: 'tenentis-demo-authz' });
  const adminPool = createPool('admin', { connectionString: urls.admin, max: 2, applicationName: 'tenentis-demo-admin' });
  const checks: EvidenceCheck[] = [];
  const record = (id: string, property: string, passed: boolean, evidence: string): void => {
    checks.push({ id, property, passed, evidence });
  };
  const unexpected: unknown[] = [];
  let server: ReturnType<typeof createTenentisServer> | undefined;

  try {
    await assertPoolRole(appPool, 'app');
    await assertPoolRole(authzPool, 'authz');
    await assertPoolRole(adminPool, 'admin');
    const postgresVersion = String((await appPool.query<{ v: string }>("SELECT current_setting('server_version') AS v")).rows[0]?.v ?? 'unknown');

    // --- synthetic world: two tenants, three people -------------------------
    const run = randomBytes(4).toString('hex');
    const prov = new TenantProvisioning(adminPool, 'isolation-demo');
    const tenantA = await prov.createTenant({ slug: `demo-a-${run}`, displayName: 'Demo Tenant A (synthetic)' });
    const tenantB = await prov.createTenant({ slug: `demo-b-${run}`, displayName: 'Demo Tenant B (synthetic)' });
    const people = {
      alice: { name: `alice-${run}`, token: `demo_${randomBytes(18).toString('hex')}` }, // owner of A
      bob: { name: `bob-${run}`, token: `demo_${randomBytes(18).toString('hex')}` }, // owner of B
      dave: { name: `dave-${run}`, token: `demo_${randomBytes(18).toString('hex')}` }, // member of A, revoked later
    };
    const alice = await prov.ensureSubject({ issuer: ISSUER, externalId: people.alice.name, displayName: 'Alice (synthetic)' });
    const bob = await prov.ensureSubject({ issuer: ISSUER, externalId: people.bob.name, displayName: 'Bob (synthetic)' });
    const dave = await prov.ensureSubject({ issuer: ISSUER, externalId: people.dave.name, displayName: 'Dave (synthetic)' });
    await prov.grantMembership({ tenantId: tenantA.id, subjectId: alice.id, role: 'owner' });
    await prov.grantMembership({ tenantId: tenantB.id, subjectId: bob.id, role: 'owner' });
    await prov.grantMembership({ tenantId: tenantA.id, subjectId: dave.id, role: 'member' });

    const verifier = new StaticTokenVerifier(
      Object.values(people).map((p) => ({ token: p.token, issuer: ISSUER, subject: p.name })),
      { NODE_ENV: 'development' }, // synthetic identities; production was refused above
    );
    const boundary = new TenantBoundary({ verifier, authorizer: new MembershipAuthorizer(authzPool), appPool });
    server = createTenentisServer({ boundary, onError: (e) => unexpected.push(e) });
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    const call = async (
      method: string,
      path: string,
      opts: { token?: string; body?: unknown; headers?: Record<string, string> } = {},
    ): Promise<HttpResult> => {
      const headers: Record<string, string> = { ...opts.headers };
      if (opts.token) headers.authorization = `Bearer ${opts.token}`;
      if (opts.body !== undefined) headers['content-type'] = 'application/json';
      const res = await fetch(`${base}${path}`, {
        method,
        headers,
        ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
      });
      const text = await res.text();
      return { status: res.status, body: text ? JSON.parse(text) : null };
    };
    const contacts = (tenantId: string) => `/v1/tenants/${tenantId}/contacts`;
    const names = (r: HttpResult): string[] => (Array.isArray(r.body?.data) ? r.body.data.map((c: any) => c.display_name) : []);

    // Seed through the public API, as each tenant's owner.
    const a1 = await call('POST', contacts(tenantA.id), { token: people.alice.token, body: { displayName: 'A-contact-1' } });
    await call('POST', contacts(tenantA.id), { token: people.alice.token, body: { displayName: 'A-contact-2' } });
    const b1 = await call('POST', contacts(tenantB.id), { token: people.bob.token, body: { displayName: 'B-contact-1' } });
    if (a1.status !== 201 || b1.status !== 201) throw new Error(`seeding failed (${a1.status}/${b1.status})`);
    const bId: string = b1.body.data.id;

    // 1-2. Each tenant sees only its own rows.
    {
      const ra = await call('GET', contacts(tenantA.id), { token: people.alice.token });
      const rb = await call('GET', contacts(tenantB.id), { token: people.bob.token });
      const okA = ra.status === 200 && names(ra).every((n) => n.startsWith('A-')) && names(ra).length === 2;
      const okB = rb.status === 200 && names(rb).every((n) => n.startsWith('B-')) && names(rb).length === 1;
      record('tenant-a-own-data', 'Tenant A can access only Tenant A data', okA, `GET A as Alice -> ${ra.status}, rows: ${JSON.stringify(names(ra))}`);
      record('tenant-b-own-data', 'Tenant B can access only Tenant B data', okB, `GET B as Bob -> ${rb.status}, rows: ${JSON.stringify(names(rb))}`);
    }

    // 3. Cross-tenant route: Alice asks for tenant B.
    {
      const r = await call('GET', contacts(tenantB.id), { token: people.alice.token });
      record('cross-tenant-route', "A member of A cannot open tenant B's route", r.status === 403, `GET B as Alice -> ${r.status} ${r.body?.error ?? ''}`.trim());
    }

    // 4. Cross-tenant read/update/delete by id through Alice's own tenant route.
    {
      const read = await call('GET', `${contacts(tenantA.id)}/${bId}`, { token: people.alice.token });
      const upd = await call('PATCH', `${contacts(tenantA.id)}/${bId}`, { token: people.alice.token, body: { displayName: 'hijacked' } });
      const del = await call('DELETE', `${contacts(tenantA.id)}/${bId}`, { token: people.alice.token });
      const after = await call('GET', `${contacts(tenantB.id)}/${bId}`, { token: people.bob.token });
      const intact = after.status === 200 && after.body?.data?.display_name === 'B-contact-1';
      record('cross-tenant-read', "Tenant A cannot read Tenant B's record by id", read.status === 404, `GET B's id via A's route -> ${read.status}`);
      record('cross-tenant-update', "Tenant A cannot update Tenant B's record", upd.status === 404 && intact, `PATCH -> ${upd.status}; B's row afterwards: ${JSON.stringify(after.body?.data?.display_name)}`);
      record('cross-tenant-delete', "Tenant A cannot delete Tenant B's record", del.status === 404 && intact, `DELETE -> ${del.status}; B's row still present: ${intact}`);
    }

    // 5. Cross-tenant insert: tenant_id in the body is ignored, and raw SQL is blocked by RLS.
    {
      const r = await call('POST', contacts(tenantA.id), {
        token: people.alice.token,
        body: { displayName: 'A-smuggle', tenant_id: tenantB.id, tenantId: tenantB.id },
      });
      const bList = names(await call('GET', contacts(tenantB.id), { token: people.bob.token }));
      const raw = await asAppRole(urls.app, tenantA.id, alice.id, (c) =>
        c.query('INSERT INTO tenentis.contacts (tenant_id, display_name) VALUES ($1, $2)', [tenantB.id, 'raw-smuggle']),
      );
      const ok = r.status === 201 && !bList.includes('A-smuggle') && raw.error?.code === '42501';
      record(
        'cross-tenant-insert',
        'Tenant A cannot insert rows into Tenant B',
        ok,
        `body tenant_id ignored (row landed in A, B rows: ${JSON.stringify(bList)}); raw SQL insert as tenentis_app -> ${raw.error ? `${raw.error.code} ${raw.error.message}` : 'succeeded (BAD)'}`,
      );
    }

    // 6. Spoofed headers cannot select or switch tenants.
    {
      const spoof = { 'x-tenant-id': tenantB.id, 'x-organization-id': tenantB.id, 'x-org-id': tenantB.id };
      const own = await call('GET', contacts(tenantA.id), { token: people.alice.token, headers: spoof });
      const other = await call('GET', contacts(tenantB.id), { token: people.alice.token, headers: spoof });
      const anon = await call('GET', contacts(tenantB.id), { headers: spoof });
      const ok = own.status === 200 && names(own).every((n) => n.startsWith('A-')) && other.status === 403 && anon.status === 401;
      record(
        'header-spoofing',
        'Tenant ids in HTTP headers cannot bypass authorization',
        ok,
        `X-Tenant-Id=B on A's route -> ${own.status} with only A rows; on B's route -> ${other.status}; without token -> ${anon.status}`,
      );
    }

    // 7. Missing tenant context fails closed.
    {
      const read = await asAppRole(urls.app, null, null, (c) => c.query('SELECT count(*)::int AS n FROM tenentis.contacts'));
      const write = await asAppRole(urls.app, null, null, (c) =>
        c.query('INSERT INTO tenentis.contacts (tenant_id, display_name) VALUES ($1, $2)', [tenantA.id, 'no-context']),
      );
      const n = read.result?.rows[0]?.n;
      const ok = n === 0 && write.error !== undefined;
      record('missing-context', 'Missing tenant context fails safely', ok, `no context: SELECT sees ${n} rows; INSERT -> ${write.error ? write.error.code : 'succeeded (BAD)'}`);
    }

    // 8. Invalid tenant context fails closed.
    {
      const malformed = await asAppRole(urls.app, 'not-a-uuid', null, (c) => c.query('SELECT count(*) FROM tenentis.contacts'));
      const route = await call('GET', '/v1/tenants/not-a-uuid/contacts', { token: people.alice.token });
      const unknown = await call('GET', contacts('00000000-0000-4000-8000-000000000000'), { token: people.alice.token });
      const ok = malformed.error?.code === '22P02' && route.status === 403 && unknown.status === 403;
      record(
        'invalid-context',
        'Invalid tenant context fails safely',
        ok,
        `malformed context in SQL -> ${malformed.error?.code ?? 'no error (BAD)'}; malformed route id -> ${route.status}; unknown tenant id -> ${unknown.status}`,
      );
    }

    // 9. Inactive memberships are rejected on the next request.
    {
      const before = await call('GET', contacts(tenantA.id), { token: people.dave.token });
      await prov.setMembershipStatus(tenantA.id, dave.id, 'revoked');
      const after = await call('GET', contacts(tenantA.id), { token: people.dave.token });
      record('inactive-membership', 'Inactive memberships are rejected', before.status === 200 && after.status === 403, `Dave active -> ${before.status}; after revocation -> ${after.status}`);
    }

    // 10. Pooled connections do not leak tenant context.
    {
      // The app pool has exactly one connection: alternate tenants on it.
      const seen: string[] = [];
      let alternationOk = true;
      for (let i = 0; i < 6; i++) {
        const asA = i % 2 === 0;
        const r = await call('GET', contacts(asA ? tenantA.id : tenantB.id), { token: asA ? people.alice.token : people.bob.token });
        const prefix = asA ? 'A-' : 'B-';
        if (r.status !== 200 || !names(r).every((n) => n.startsWith(prefix))) alternationOk = false;
        seen.push(`${asA ? 'A' : 'B'}:${r.status}`);
      }
      const idle = await appPool.query<{ t: string | null }>("SELECT NULLIF(current_setting('tenentis.tenant_id', true), '') AS t");
      const idleClean = idle.rows[0]?.t === null;

      // Simulate a bug: someone sets SESSION-level context on the pooled connection.
      const dirty = await appPool.connect();
      const dirtyPid = (await dirty.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid;
      await dirty.query("SELECT set_config('tenentis.tenant_id', $1, false)", [tenantB.id]); // lint-allow: deliberate poisoning to demonstrate detection
      dirty.release();
      const refused = await call('GET', contacts(tenantA.id), { token: people.alice.token });
      const recovered = await call('GET', contacts(tenantA.id), { token: people.alice.token });
      const after = await appPool.query<{ pid: number; t: string | null }>(
        "SELECT pg_backend_pid() AS pid, NULLIF(current_setting('tenentis.tenant_id', true), '') AS t",
      );
      const nextPid = after.rows[0]!.pid;
      // Behind a transaction-mode pooler the server connection (pid) may be
      // reused legitimately; what matters is that the leaked state is gone.
      const ok =
        alternationOk &&
        idleClean &&
        refused.status === 400 &&
        recovered.status === 200 &&
        names(recovered).every((n) => n.startsWith('A-')) &&
        after.rows[0]?.t === null;
      record(
        'pool-no-leak',
        'Pooled connections do not leak tenant context',
        ok,
        `one shared connection, alternating ${seen.join(' ')}; context after COMMIT: ${idle.rows[0]?.t ?? 'empty'}; ` +
          `poisoned connection -> request ${refused.status} (${refused.body?.error ?? ''}), leaked state scrubbed and client connection discarded (server pid ${dirtyPid} -> ${nextPid}), next request ${recovered.status}, context afterwards: ${after.rows[0]?.t ?? 'empty'}`,
      );
    }

    // 11. Database roles stay restricted.
    {
      const attrs = await appPool.query<{ rolname: string; rolsuper: boolean; rolbypassrls: boolean; rolcreaterole: boolean }>(
        `SELECT rolname, rolsuper, rolbypassrls, rolcreaterole FROM pg_roles
          WHERE rolname IN ('tenentis_app', 'tenentis_authz', 'tenentis_admin', 'tenentis_migrator') ORDER BY rolname`,
      );
      const elevated = attrs.rows.filter((r) => r.rolsuper || r.rolbypassrls || r.rolcreaterole).map((r) => r.rolname);
      const owned = await appPool.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM pg_class c JOIN pg_namespace ns ON ns.oid = c.relnamespace
          WHERE ns.nspname = 'tenentis' AND pg_get_userbyid(c.relowner) = 'tenentis_app'`,
      );
      const disable = await asAppRole(urls.app, null, null, (c) => c.query('ALTER TABLE tenentis.contacts DISABLE ROW LEVEL SECURITY'));
      const rowSecOff = await asAppRole(urls.app, null, null, (c) => c.query('SET LOCAL row_security = off').then(() => c.query('SELECT 1 FROM tenentis.contacts')));
      const setRole = await asAppRole(urls.app, null, null, (c) => c.query('SET LOCAL ROLE tenentis_migrator'));
      const authzRead = await asRole(urls.authz, (c) => c.query('SELECT 1 FROM tenentis.contacts LIMIT 1'));
      const authzWrite = await asRole(urls.authz, (c) => c.query("UPDATE tenentis.tenants SET display_name = 'x' WHERE false"));
      const ok =
        attrs.rows.length === 4 &&
        elevated.length === 0 &&
        owned.rows[0]?.n === 0 &&
        disable.error !== undefined &&
        rowSecOff.error !== undefined &&
        setRole.error !== undefined &&
        authzRead.error?.code === '42501' &&
        authzWrite.error?.code === '42501';
      record(
        'roles-restricted',
        'Application and authorization database roles remain restricted',
        ok,
        `superuser/BYPASSRLS/CREATEROLE roles: ${elevated.length ? elevated.join(', ') : 'none'}; tables owned by tenentis_app: ${owned.rows[0]?.n}; ` +
          `app DISABLE RLS -> ${disable.error?.code ?? 'allowed (BAD)'}; app row_security=off -> ${rowSecOff.error?.code ?? 'allowed (BAD)'}; ` +
          `app SET ROLE migrator -> ${setRole.error?.code ?? 'allowed (BAD)'}; authz read module data -> ${authzRead.error?.code ?? 'allowed (BAD)'}; ` +
          `authz write tenants -> ${authzWrite.error?.code ?? 'allowed (BAD)'}`,
      );
    }

    if (unexpected.length > 0) {
      record('no-unexpected-errors', 'No unexpected server errors during the run', false, `${unexpected.length} unexpected error(s): ${String(unexpected[0])}`);
    }

    return { checks, passed: checks.every((c) => c.passed), postgresVersion };
  } finally {
    if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
    await Promise.all([appPool.end(), authzPool.end(), adminPool.end()]);
  }
}

interface Attempt {
  result?: pg.QueryResult<any>;
  error?: { code: string; message: string };
}

function asError(e: unknown): { code: string; message: string } {
  const err = e as { code?: string; message?: string };
  return { code: err.code ?? 'unknown', message: err.message ?? String(e) };
}

/**
 * Runs one statement as tenentis_app inside a transaction that is always
 * rolled back. Optional raw context is set transaction-locally with bind
 * parameters, exactly as an attacker-controlled bug inside the app could.
 */
async function asAppRole(
  url: string,
  tenantId: string | null,
  subjectId: string | null,
  fn: (c: pg.Client) => Promise<pg.QueryResult<any>>,
): Promise<Attempt> {
  const client = new pg.Client({ connectionString: url, application_name: 'tenentis-demo-raw' });
  await client.connect();
  try {
    await client.query('BEGIN');
    try {
      if (tenantId !== null) await client.query("SELECT set_config('tenentis.tenant_id', $1, true)", [tenantId]);
      if (subjectId !== null) await client.query("SELECT set_config('tenentis.subject_id', $1, true)", [subjectId]);
      return { result: await fn(client) };
    } catch (e) {
      return { error: asError(e) };
    } finally {
      await client.query('ROLLBACK');
    }
  } finally {
    await client.end();
  }
}

async function asRole(url: string, fn: (c: pg.Client) => Promise<pg.QueryResult<any>>): Promise<Attempt> {
  return asAppRole(url, null, null, fn);
}

/** Plain-text report for terminals and for pasting into a proposal. */
export function formatEvidenceReport(report: EvidenceReport): string {
  const lines = [
    'Tenentis OS - tenant isolation evidence (synthetic data)',
    `PostgreSQL ${report.postgresVersion}; roles: tenentis_app (runtime), tenentis_authz (membership lookup), tenentis_admin (provisioning)`,
    '',
  ];
  for (const c of report.checks) {
    lines.push(`[${c.passed ? 'PASS' : 'FAIL'}] ${c.property}`);
    lines.push(`       ${c.evidence}`);
  }
  const passed = report.checks.filter((c) => c.passed).length;
  lines.push('', `${passed}/${report.checks.length} properties held.${report.passed ? '' : ' SOME PROPERTIES FAILED.'}`);
  lines.push('Scope: this run demonstrates the listed properties on this database only. It is not an audit or a certification.');
  return lines.join('\n');
}
