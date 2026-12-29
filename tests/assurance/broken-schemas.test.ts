import { describe, expect, it } from 'vitest';
import { runAttackSimulation } from '../../src/assurance/attack-simulator.ts';
import { seedSyntheticTenants, withDisposableDatabase } from '../../src/assurance/disposable.ts';
import { snapshotDatabase } from '../../src/assurance/gate.ts';
import { analyzePolicies } from '../../src/assurance/policy-analyzer.ts';
import { adminUrl, config, execute } from '../support/assurance.ts';

interface Broken {
  name: string;
  /** Run as superuser after seeding. */
  sql: string;
  /** Findings the analyzer must report, as "severity id". */
  findings: string[];
  /** Attacks that must succeed. An empty list means only the analyzer can see it. */
  violated: string[];
  cleanup?: string;
}

const T = 'tenentis.contacts';
const CASES: Broken[] = [
  {
    name: 'RLS disabled', sql: `ALTER TABLE ${T} DISABLE ROW LEVEL SECURITY`, findings: [`critical rls-disabled:${T}`],
    violated: [`read:${T}:by-tenant`, `read:${T}:unfiltered`, `update:${T}:foreign-row`, `delete:${T}:foreign-row`, `insert:${T}:foreign-row`, `missing-context:${T}:read`, `missing-context:${T}:insert`],
  },
  { name: 'FORCE removed', sql: `ALTER TABLE ${T} NO FORCE ROW LEVEL SECURITY`, findings: [`medium rls-not-forced:${T}`], violated: ['privileged-role:owner:read'] },
  {
    name: 'an extra policy that shows everything', sql: `CREATE POLICY support ON ${T} FOR SELECT TO tenentis_app USING (true)`,
    findings: [`critical policy-open:${T}:support:USING`], violated: [`read:${T}:by-tenant`, `missing-context:${T}:read`],
  },
  {
    // Only a DELETE without WHERE shows this one: a filter adds the SELECT policy.
    name: 'an extra policy that deletes everything', sql: 'CREATE POLICY purge ON tenentis.contact_notes FOR DELETE TO tenentis_app USING (true)',
    findings: ['critical policy-open:tenentis.contact_notes:purge:USING'], violated: ['delete:tenentis.contact_notes:unfiltered', 'missing-context:tenentis.contact_notes:delete'],
  },
  {
    name: 'an extra policy that updates everything', sql: `CREATE POLICY fixup ON ${T} FOR UPDATE TO PUBLIC USING (true) WITH CHECK (true)`,
    findings: [`critical policy-open:${T}:fixup:USING`, `critical policy-open:${T}:fixup:WITH CHECK`], violated: [`update:${T}:unfiltered`],
  },
  {
    name: 'an extra policy that accepts any insert', sql: `CREATE POLICY import ON ${T} FOR INSERT TO tenentis_app WITH CHECK (true)`,
    findings: [`critical policy-open:${T}:import:WITH CHECK`], violated: [`insert:${T}:foreign-row`, `missing-context:${T}:insert`],
  },
  {
    name: 'a policy that opens when the context is missing',
    sql: `ALTER POLICY tenant_isolation ON ${T} USING (tenant_id = tenentis.current_tenant_id() OR tenentis.current_tenant_id() IS NULL)`,
    findings: [`medium policy-unproven:${T}:tenant_isolation:USING`], violated: [`missing-context:${T}:read`],
  },
  {
    name: 'a foreign key without the tenant',
    sql: `ALTER TABLE ${T} ADD UNIQUE (id);
          ALTER TABLE tenentis.contact_notes DROP CONSTRAINT contact_notes_tenant_id_contact_id_fkey, ADD CONSTRAINT loose_fk FOREIGN KEY (contact_id) REFERENCES ${T} (id)`,
    findings: ['high fk-crosses-tenants:tenentis.contact_notes:loose_fk'], violated: ['cross-tenant-reference:tenentis.contact_notes:loose_fk'],
  },
  {
    name: 'the application role reads every identity', sql: 'CREATE POLICY directory ON tenentis.subjects FOR SELECT TO tenentis_app USING (true)',
    findings: ['medium global-table-reachable:tenentis.subjects'], violated: [],
  },
  {
    name: 'an erasure policy that forgets the tenant', sql: `ALTER POLICY tenant_erasure ON ${T} USING (tenentis.tenant_is_erasable(tenant_id))`,
    findings: [`medium policy-unproven:${T}:tenant_erasure:USING`], violated: [],
  },
  {
    name: 'TRUNCATE granted', sql: 'GRANT TRUNCATE ON tenentis.contact_notes TO tenentis_app',
    findings: ['critical truncate-granted:tenentis.contact_notes:tenentis_app'], violated: ['privileged-role:tenentis_app:truncate'],
  },
  {
    name: 'a tenant function that ignores the context',
    sql: `CREATE OR REPLACE FUNCTION tenentis.current_tenant_id() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT id FROM tenentis.tenants ORDER BY created_at DESC LIMIT 1 $$;
          ALTER FUNCTION tenentis.current_tenant_id() OWNER TO postgres; ALTER FUNCTION tenentis.current_tenant_id() SECURITY DEFINER`,
    findings: ['critical security-definer-reachable:tenentis.current_tenant_id()'], violated: [`read:${T}:by-tenant`],
  },
  {
    name: 'the runtime role bypasses RLS', sql: 'ALTER ROLE tenentis_app BYPASSRLS', cleanup: 'ALTER ROLE tenentis_app NOBYPASSRLS',
    findings: ['critical role-bypasses-rls:tenentis_app'], violated: [`read:${T}:by-tenant`, `delete:${T}:foreign-row`, 'privileged-role:tenentis_app:row-security-off'],
  },
  {
    name: 'the runtime role can become the owner', sql: 'GRANT tenentis_migrator TO tenentis_app', cleanup: 'REVOKE tenentis_migrator FROM tenentis_app',
    findings: ['critical role-membership:tenentis_app:tenentis_migrator'], violated: ['privileged-role:tenentis_app:set-role:tenentis_migrator'],
  },
  {
    name: 'the runtime role can replicate', sql: 'ALTER ROLE tenentis_app REPLICATION', cleanup: 'ALTER ROLE tenentis_app NOREPLICATION',
    findings: ['critical role-can-replicate:tenentis_app'], violated: [],
  },
  {
    name: 'the runtime role can read server files', sql: 'GRANT pg_read_server_files TO tenentis_app', cleanup: 'REVOKE pg_read_server_files FROM tenentis_app',
    findings: ['critical role-membership:tenentis_app:pg_read_server_files'], violated: [],
  },
  {
    // Nobody may call it, but the trigger does, for every write of the runtime role.
    name: 'a trigger function that runs as a superuser',
    sql: `CREATE FUNCTION public.sync() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER AS $$ BEGIN RETURN NEW; END $$; REVOKE ALL ON FUNCTION public.sync() FROM PUBLIC;
          CREATE TRIGGER sync BEFORE INSERT ON ${T} FOR EACH ROW EXECUTE FUNCTION public.sync()`,
    findings: ['critical security-definer-reachable:public.sync()'], violated: [],
  },
  {
    // The policy still limits the grant to the caller's own row, and the analyzer proves it.
    name: 'a wider grant on the identities, behind an own-row policy', sql: 'GRANT SELECT ON tenentis.subjects TO tenentis_app',
    findings: ['info global-table-own-row:tenentis.subjects'], violated: [],
  },
  {
    name: 'a global table that tenants can read', sql: 'ALTER TABLE tenentis.subjects DISABLE ROW LEVEL SECURITY',
    findings: ['medium global-table-reachable:tenentis.subjects'], violated: [],
  },
  {
    name: 'a global table that tenants can change', sql: 'GRANT UPDATE ON tenentis.subjects TO tenentis_app',
    findings: ['high global-table-reachable:tenentis.subjects'], violated: [],
  },
  {
    name: 'a view that runs as a superuser', sql: `CREATE VIEW tenentis.all_contacts AS SELECT * FROM ${T}; GRANT SELECT ON tenentis.all_contacts TO tenentis_app`,
    findings: ['critical view-runs-as-owner:tenentis.all_contacts'], violated: [],
  },
  {
    name: 'a view on a view, in another schema',
    sql: `CREATE VIEW tenentis.inner_v AS SELECT * FROM ${T}; CREATE VIEW public.outer_v AS SELECT * FROM tenentis.inner_v; GRANT SELECT ON public.outer_v TO tenentis_app`,
    findings: ['critical view-runs-as-owner:public.outer_v'], violated: [],
  },
  {
    name: 'a materialized view', sql: `CREATE MATERIALIZED VIEW tenentis.contact_cache AS SELECT * FROM ${T}; GRANT SELECT ON tenentis.contact_cache TO tenentis_app`,
    findings: ['critical materialized-view-exposes-tenants:tenentis.contact_cache'], violated: [],
  },
  {
    name: 'a table nobody classified', sql: 'CREATE TABLE tenentis.exports (id int, body text); GRANT SELECT ON tenentis.exports TO tenentis_app',
    findings: ['high table-unclassified:tenentis.exports'], violated: [],
  },
  {
    name: 'a reachable table outside the checked schemas', sql: 'CREATE TABLE public.scratch (tenant_id uuid, body text); GRANT SELECT ON public.scratch TO tenentis_app',
    findings: ['high table-outside-scope:public.scratch'], violated: [],
  },
  { name: 'a grant to PUBLIC', sql: `GRANT SELECT ON ${T} TO PUBLIC`, findings: [`high public-grant:${T}`], violated: [] },
  {
    name: 'a cross-tenant role with undeclared access', sql: `GRANT SELECT ON ${T} TO tenentis_authz`,
    findings: [`high cross-tenant-role-excess:${T}:tenentis_authz`], violated: [],
  },
  {
    name: 'a cross-tenant role that can write a global table', sql: 'GRANT UPDATE ON tenentis.subjects TO tenentis_authz',
    findings: ['high cross-tenant-role-excess:tenentis.subjects:tenentis_authz'], violated: [],
  },
];

async function examine(sql: string | null) {
  return withDisposableDatabase(adminUrl(), async (db) => {
    const world = await seedSyntheticTenants(db);
    if (sql) await execute(db.privileged, sql);
    const snapshot = await snapshotDatabase(db.migrator, config);
    const analysis = analyzePolicies(snapshot, config);
    const scenarios = await runAttackSimulation({ runtimeUrl: db.app, ownerUrl: db.migrator, tenantA: world.a, tenantB: world.b, dataIsSynthetic: true }, snapshot, config);
    return { analysis, scenarios };
  });
}

describe('schemas broken on purpose', () => {
  it.each(CASES)('$name', async ({ sql, findings, violated, cleanup }) => {
    try {
      const { analysis, scenarios } = await examine(sql);
      expect(analysis.findings.map((f) => `${f.severity} ${f.id}`)).toEqual(expect.arrayContaining(findings));
      const broken = scenarios.filter((s) => s.status === 'violated').map((s) => s.id);
      expect(broken).toEqual(expect.arrayContaining(violated));
      if (violated.length === 0) expect(broken).toEqual([]);
    } finally {
      if (cleanup) await execute(adminUrl(), cleanup);
    }
  });

  it('the intact schema has no finding above low and every attack is held', async () => {
    const { analysis, scenarios } = await examine(null);
    expect(analysis.findings.filter((f) => !['low', 'info'].includes(f.severity))).toEqual([]);
    expect(analysis.coverage.filter((c) => ['open', 'unproven'].includes(c.verdict))).toEqual([]);
    expect(scenarios.filter((s) => s.status !== 'held')).toEqual([]);
    expect(analysis.tenantTables).toHaveLength(7);
  });

  it('a restrictive tenant policy makes an open permissive one safe', async () => {
    const { analysis, scenarios } = await examine(`
      CREATE POLICY open_all ON ${T} FOR ALL TO tenentis_app USING (true) WITH CHECK (true);
      CREATE POLICY only_own ON ${T} AS RESTRICTIVE FOR ALL TO tenentis_app USING (tenant_id = tenentis.current_tenant_id())`);
    expect(analysis.findings.filter((f) => f.rule.startsWith('policy-'))).toEqual([]);
    expect(scenarios.filter((s) => s.status !== 'held')).toEqual([]);
  });

  it('a new tenant table without test rows is reported as not tested, not as safe', async () => {
    const { scenarios } = await examine(`
      CREATE TABLE tenentis.invoices (tenant_id uuid NOT NULL, id uuid NOT NULL, PRIMARY KEY (tenant_id, id));
      GRANT SELECT, INSERT, UPDATE, DELETE ON tenentis.invoices TO tenentis_app;
      SELECT tenentis.apply_tenant_isolation('tenentis.invoices')`);
    const mine = scenarios.filter((s) => s.object === 'tenentis.invoices');
    expect(mine.length).toBeGreaterThan(10);
    expect(new Set(mine.map((s) => s.status))).toEqual(new Set(['not-tested']));
  });

  it('refuses remote hosts, production mode and unconfirmed data', async () => {
    const snapshot = { relations: [] } as never;
    const target = { runtimeUrl: 'postgres://x@db.example.com/app', tenantA: { tenantId: '1', subjectId: null }, tenantB: { tenantId: '2', subjectId: null }, dataIsSynthetic: true as const };
    await expect(runAttackSimulation(target, snapshot, config)).rejects.toThrow(/non-local host/);
    await expect(runAttackSimulation({ ...target, dataIsSynthetic: false as never }, snapshot, config)).rejects.toThrow(/synthetic data/);
    await expect(withDisposableDatabase('postgres://x@db.example.com/app', async () => {})).rejects.toThrow(/non-local host/);
    // node-postgres connects to the host parameter, not to the host in front of the path.
    await expect(withDisposableDatabase('postgres://x@127.0.0.1/app?host=db.example.com', async () => {})).rejects.toThrow(/non-local host "db.example.com"/);
    process.env.NODE_ENV = 'production';
    try {
      await expect(withDisposableDatabase(adminUrl(), async () => {})).rejects.toThrow(/production/);
    } finally {
      process.env.NODE_ENV = 'test';
    }
  });
});
