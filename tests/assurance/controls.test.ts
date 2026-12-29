import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { auditProductionConfig, auditRouteAccess } from '../../src/assurance/access-auditor.ts';
import { auditWrites, findRegressionTests } from '../../src/assurance/audit-coverage.ts';
import type { AssuranceConfig } from '../../src/assurance/config.ts';
import { CATALOG_RULES, evaluateControls, type ControlInput, type ControlStatus } from '../../src/assurance/controls.ts';
import { seedSyntheticTenants, withDisposableDatabase } from '../../src/assurance/disposable.ts';
import { grantsOfDatabase, snapshotDatabase } from '../../src/assurance/gate.ts';
import { analyzePolicies } from '../../src/assurance/policy-analyzer.ts';
import { InsecureConfigurationError } from '../../src/config/startup-gate.ts';
import { tenantRoute } from '../../src/http/router.ts';
import { definePermission } from '../../src/identity/roles.ts';
import { adminUrl, config, execute, ROOT } from '../support/assurance.ts';

type Result = Record<string, { status: ControlStatus; because: readonly string[] }>;
const evaluate = (input: Omit<ControlInput, 'config'> & { config?: AssuranceConfig }): Result =>
  Object.fromEntries(evaluateControls({ config, ...input }).map(({ id, status, because }) => [id, { status, because }]));

async function catalogControls(url: string, using: AssuranceConfig = config): Promise<Result> {
  const snapshot = await snapshotDatabase(url, using);
  const analysis = analyzePolicies(snapshot, using);
  const grants = await grantsOfDatabase(url, using);
  return evaluate({ config: using, findings: [...analysis.findings, ...grants.findings], catalog: { snapshot, analysis, grants } });
}

describe('nothing inspected is never a PASS', () => {
  it('a schema that does not exist, and roles that do not exist', async () => {
    const elsewhere = { ...config, schemas: ['nowhere'], runtimeRoles: ['nobody'], crossTenantRoles: [] };
    await withDisposableDatabase(adminUrl(), async (db) => {
      const result = await catalogControls(db.migrator, elsewhere);
      expect(Object.values(result).map((r) => r.status)).not.toContain('NOT APPLICABLE' satisfies ControlStatus);
      expect(result).toMatchObject({
        'rls-forced': { status: 'FAIL' }, 'policies-bound': { status: 'INCOMPLETE' }, 'role-privileges': { status: 'FAIL' },
        'dangerous-grants': { status: 'INCOMPLETE' }, references: { status: 'INCOMPLETE' }, erasure: { status: 'INCOMPLETE' },
      });
    });
  });

  it('no attacks, no files, no writes', () => {
    const result = evaluate({
      findings: [], attacks: { scenarios: [], pooler: true }, guard: { findings: [], migrations: [] }, config: { ...config, migrationsReviewedThrough: null },
      source: { audit: { findings: [], filesChecked: 0, entryPoints: [] }, writes: { findings: [], writes: [], exempt: [] }, regressions: { findings: [], checked: 0 } },
    });
    const { 'regression-tests': tests, ...rest } = result;
    expect(tests!.status).toBe('NOT APPLICABLE');
    expect(new Set(Object.values(rest).map((r) => r.status))).toEqual(new Set(['INCOMPLETE']));
    expect(Object.keys(rest)).toHaveLength(9);
  });

  it('one attempt without an answer makes the control incomplete, and one that worked makes it fail', () => {
    const attempt = (id: string, status: 'held' | 'inconclusive' | 'violated') => ({ id, family: 'read' as const, object: 'x', title: id, status, observed: '', durationMs: 0 });
    const status = (...scenarios: ReturnType<typeof attempt>[]) => evaluate({ findings: [], attacks: { scenarios, pooler: false } }).attacks;
    expect(status(attempt('a', 'held'))).toEqual({ status: 'PASS', because: [] });
    expect(status(attempt('a', 'held'), attempt('b', 'inconclusive'))).toEqual({ status: 'INCOMPLETE', because: ['b'] });
    expect(status(attempt('b', 'inconclusive'), attempt('c', 'violated'))).toEqual({ status: 'FAIL', because: ['c'] });
  });
});

it('every rule of the analyzer and the grant audit belongs to a control, or is only a note', async () => {
  const text = (await Promise.all(['policy-analyzer', 'grants'].map((f) => readFile(`${ROOT}src/assurance/${f}.ts`, 'utf8')))).join('\n');
  const rules = new Set([...text.matchAll(/rule: ([^\n]*?)(?:, severity|, object)/g)].flatMap(([, expression]) => [...expression!.matchAll(/'([a-z-]+)'/g)].map((m) => m[1]!)));
  expect(rules.size).toBeGreaterThan(25);
  const notes = ['tenant-key-nullable', 'unique-across-tenants', 'cross-tenant-role', 'global-table-own-row', 'stale-acceptance'];
  expect([...rules].filter((r) => !CATALOG_RULES.includes(r)).sort()).toEqual(notes.sort());
  expect(CATALOG_RULES.filter((r) => !rules.has(r))).toEqual([]);
});

const role = 'tenentis_app';
const BROKEN: { sql: string; control: string; because: string; undo?: string }[] = [
  { sql: 'ALTER TABLE tenentis.contacts NO FORCE ROW LEVEL SECURITY', control: 'rls-forced', because: 'rls-not-forced:tenentis.contacts' },
  { sql: 'CREATE TABLE tenentis.forgotten (id int); GRANT SELECT ON tenentis.forgotten TO tenentis_app', control: 'tables-classified', because: 'table-unclassified:tenentis.forgotten' },
  { sql: 'CREATE POLICY open ON tenentis.contacts FOR SELECT TO tenentis_app USING (true)', control: 'policies-bound', because: 'policy-open:tenentis.contacts:open:USING' },
  { sql: 'GRANT CREATE ON SCHEMA public TO PUBLIC', control: 'dangerous-grants', because: 'schema-create-granted:public:PUBLIC' },
  { sql: `GRANT CREATE ON SCHEMA tenentis TO ${role}`, control: 'dangerous-grants', because: `schema-create-granted:tenentis:${role}` },
  { sql: `DO $$ BEGIN EXECUTE format('GRANT CREATE ON DATABASE %I TO ${role}', current_database()); END $$`, control: 'dangerous-grants', because: `database-create-granted:${role}` },
  { sql: `ALTER DEFAULT PRIVILEGES IN SCHEMA tenentis GRANT SELECT ON TABLES TO ${role}`, control: 'dangerous-grants', because: `default-privilege:tenentis:${role}` },
  {
    sql: `DO $$ BEGIN EXECUTE format('ALTER ROLE ${role} IN DATABASE %I SET tenentis.tenant_id = %L', current_database(), gen_random_uuid()); END $$`,
    control: 'role-privileges', because: `role-setting:${role}:tenentis.tenant_id`,
  },
  {
    sql: `DO $$ BEGIN EXECUTE format('ALTER DATABASE %I SET row_security = off', current_database()); END $$`,
    control: 'role-privileges', because: 'role-setting:every role:row_security',
  },
  { sql: 'REVOKE DELETE ON tenentis.contacts FROM tenentis_eraser', control: 'erasure', because: 'tenentis.contacts' },
];

it('each weakness fails its own control and no other', async () => {
  await withDisposableDatabase(adminUrl(), async (db) => {
    const clean = await catalogControls(db.migrator);
    expect(new Set(Object.values(clean).map((r) => r.status))).toEqual(new Set(['PASS']));
  });
  const run = async ({ sql, control, because }: (typeof BROKEN)[number]) => withDisposableDatabase(adminUrl(), async (db) => {
    await execute(db.privileged, sql);
    const failed = Object.entries(await catalogControls(db.migrator)).filter(([, r]) => r.status !== 'PASS');
    expect(failed, sql).toEqual([[control, { status: 'FAIL', because: [because] }]]);
  });
  for (const broken of BROKEN) await run(broken);
}, 60_000);

it('a route that lets a low role in is found, and so is one that is broken', async () => {
  const routes = [
    tenantRoute('GET', '/v1/tenants/:tenantId/open', definePermission('test.open', 'viewer'), async () => ({ status: 200, body: null })),
    tenantRoute('GET', '/v1/tenants/:tenantId/broken', definePermission('test.broken', 'admin'), async () => { throw new Error('synthetic'); }),
  ];
  await withDisposableDatabase(adminUrl(), async (db) => {
    const world = await seedSyntheticTenants(db);
    // Demands more than the server enforces, as if the server had forgotten the check.
    const results = await auditRouteAccess(db, world, routes, (route) => (route.path.endsWith('/open') ? 'admin' : route.permission.minimumRole));
    expect(results.filter((s) => s.status !== 'held').map((s) => [s.id, s.status])).toEqual([
      ['route-access:GET /v1/tenants/:tenantId/open:lower-role', 'violated'],
      ['route-access:GET /v1/tenants/:tenantId/broken:allowed', 'inconclusive'],
    ]);
  });
}, 60_000);

describe('production settings', () => {
  it('a start-up check that forgot one rule is found', async () => {
    const forgetful = (env: NodeJS.ProcessEnv): void => {
      if (env.TENENTIS_AUTH !== 'oidc') throw new InsecureConfigurationError(['auth']);
    };
    const results = await auditProductionConfig(forgetful);
    expect(results.filter((r) => r.status === 'held').map((r) => r.id)).toEqual(['production-config:baseline', 'production-config:dev-auth']);
    expect(results.filter((r) => r.status === 'violated')).toHaveLength(11);
  });

  it('a start-up check that refuses everything proves nothing', async () => {
    const results = await auditProductionConfig(() => { throw new InsecureConfigurationError(['no']); });
    expect(results.some((r) => r.status === 'held')).toBe(false);
  });
});

describe('source checks', () => {
  const inProject = async (files: Record<string, string>, work: (root: string) => Promise<void>): Promise<void> => {
    const root = await mkdtemp(join(tmpdir(), 'assurance-source-'));
    try {
      await mkdir(join(root, 'src'));
      await writeFile(join(root, 'tsconfig.json'), JSON.stringify({ compilerOptions: { target: 'es2023', module: 'nodenext', strict: true, noEmit: true, allowImportingTsExtensions: true, types: [] }, include: ['src'] }));
      await symlink(join(ROOT, 'node_modules'), join(root, 'node_modules'));
      for (const [name, text] of Object.entries(files)) await writeFile(join(root, name), text);
      await work(root);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  };

  it('finds writes without an audit event, through callers and callees', async () => {
    await inProject({
      'src/a.ts': `
        declare function query(text: string): Promise<void>;
        const audit = () => query('INSERT INTO tenentis.audit_events (x) VALUES (1)');
        const helper = () => query('UPDATE tenentis.contacts SET x = 1');
        export async function direct() { await query('DELETE FROM tenentis.contacts'); await audit(); }
        export async function viaCaller() { await helper(); await audit(); }
        export async function silent() { [1].map(() => query(\`insert  into tenentis.contacts (x) values (\${1})\`)); }
        const shared = () => query('UPDATE tenentis.tenants SET x = 1');
        export async function good() { await shared(); await audit(); }
        export async function bad() { await shared(); }
        export async function excused() { await query('UPDATE tenentis.jobs SET x = 1'); }
        export const reads = () => query('SELECT 1 FROM tenentis.contacts FOR UPDATE');`,
    }, async (root) => {
      const using = { ...config, audit: { table: 'tenentis.audit_events', exempt: { 'tenentis.jobs': 'test', 'src/gone.ts#f': 'test' } } };
      const result = (await auditWrites(root, using))!;
      expect(result.findings.map((f) => f.id)).toEqual([
        'write-not-audited:src/a.ts#silent:tenentis.contacts', 'write-not-audited:src/a.ts#shared:tenentis.tenants', 'stale-audit-exemption:src/gone.ts#f',
      ]);
      expect([result.writes.length, result.exempt.length]).toEqual([5, 1]);
    });
  }, 30_000);

  it('a regression test that is gone, skipped or commented out is found', async () => {
    await inProject({
      'src/x.test.ts': `
        it('D1: runs', () => {});
        it.skip('D2: off', () => {});
        describe.skip('group', () => { it('D3: off with its group', () => {}); });
        // it('D4: commented out', () => {});
        it.todo('D5: planned');
        describe('D6: a group', () => {});
        it.each([1])('D7: table %s', () => {});`,
    }, async (root) => {
      const regressionTests = Object.fromEntries([1, 2, 3, 4, 5, 6, 7, 8].map((i) => [`D${i}`, i === 8 ? 'src/gone.test.ts > D8' : `src/x.test.ts > D${i}:`]));
      expect((await findRegressionTests(root, { ...config, regressionTests })).findings.map((f) => f.id)).toEqual([
        'regression-test-disabled:D2', 'regression-test-disabled:D3', 'regression-test-missing:D4', 'regression-test-missing:D5', 'regression-test-missing:D8',
      ]);
    });
  });
});
