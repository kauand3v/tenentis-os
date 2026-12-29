import type { AuditCoverage, RegressionTests } from './audit-coverage.ts';
import { tenantTables, type CatalogSnapshot } from './catalog.ts';
import { SEVERITIES, type AssuranceConfig } from './config.ts';
import type { GrantAudit } from './grants.ts';
import type { MigrationGuardResult } from './migration-guard.ts';
import type { Finding, PolicyAnalysis } from './policy-analyzer.ts';
import type { ScenarioFamily, ScenarioResult } from './scenario.ts';
import type { SourceAudit } from './source-auditor.ts';

/**
 * One line per security control, for people who do not read findings.
 *
 * PASS            something was inspected and nothing was wrong
 * FAIL            a finding of medium or above that nobody accepted, or an attack that worked
 * INCOMPLETE      nothing was inspected, or a check gave no answer
 * NOT APPLICABLE  there is nothing of the kind here, or it was not part of the setup; the text says which
 */
export type ControlStatus = 'PASS' | 'FAIL' | 'INCOMPLETE' | 'NOT APPLICABLE';

export interface ControlResult {
  readonly id: string;
  readonly title: string;
  readonly status: ControlStatus;
  /** What was inspected, with numbers. */
  readonly inspected: string;
  /** Finding or scenario ids that decided a FAIL or INCOMPLETE. */
  readonly because: readonly string[];
}

/** A part that is missing was not run by the command and gets no line. */
export interface ControlInput {
  readonly config: AssuranceConfig;
  /** All findings of the run, after acceptances were applied. */
  readonly findings: readonly Finding[];
  readonly catalog?: { readonly snapshot: CatalogSnapshot; readonly analysis: PolicyAnalysis; readonly grants: GrantAudit };
  readonly source?: { readonly audit: SourceAudit; readonly writes: AuditCoverage | null; readonly regressions: RegressionTests };
  readonly guard?: MigrationGuardResult;
  readonly attacks?: { readonly scenarios: readonly ScenarioResult[]; readonly pooler: boolean };
}

const MEDIUM = SEVERITIES.indexOf('medium');
const n = (count: number, what: string): string => `${count} ${what}${count === 1 ? '' : 's'}`;

const RULES = {
  rls: ['rls-disabled', 'rls-not-forced', 'runtime-role-owns-table', 'no-tenant-tables'],
  policies: ['policy-open', 'policy-unproven', 'undeclared-policy-role'],
  classified: ['table-unclassified', 'table-outside-scope', 'global-table-reachable', 'no-tenant-tables'],
  roles: ['role-missing', 'role-bypasses-rls', 'role-can-create-roles', 'role-can-replicate', 'role-membership', 'cross-tenant-role-excess', 'role-setting'],
  grants: ['public-grant', 'truncate-granted', 'trigger-granted', 'schema-create-granted', 'database-create-granted', 'default-privilege'],
  references: ['fk-crosses-tenants'],
  code: ['materialized-view-exposes-tenants', 'view-runs-as-owner', 'security-definer-reachable'],
} as const;

/** Rules that belong to a control. A test compares this with the rules in the analyzer, so a new rule cannot be forgotten. */
export const CATALOG_RULES: readonly string[] = Object.values(RULES).flat();

export function evaluateControls(input: ControlInput): ControlResult[] {
  const { config, findings } = input;
  const out: ControlResult[] = [];
  const add = (id: string, title: string, count: number, inspected: string, decisive: readonly Finding[]): void => {
    const bad = decisive.filter((f) => !f.accepted && SEVERITIES.indexOf(f.severity) <= MEDIUM);
    out.push({ id, title, status: bad.length > 0 ? 'FAIL' : count > 0 ? 'PASS' : 'INCOMPLETE', inspected, because: bad.map((f) => f.id) });
  };
  const none = (id: string, title: string, inspected: string): void => void out.push({ id, title, status: 'NOT APPLICABLE', inspected, because: [] });
  const by = (rules: readonly string[]): Finding[] => findings.filter((f) => rules.includes(f.rule));
  const from = (some: readonly Finding[]): Finding[] => findings.filter((f) => some.some((s) => s.id === f.id));

  if (input.catalog) {
    const { snapshot, analysis, grants } = input.catalog;
    const tables = tenantTables(snapshot, config);
    const missing = by(['role-missing']);
    add('rls-forced', 'Row level security is on and forced', tables.length, n(tables.length, 'tenant table'), by(RULES.rls));
    add('policies-bound', 'Every policy ties rows to the tenant', analysis.policiesEvaluated, `${analysis.policiesEvaluated} policies on ${n(tables.length, 'table')}`, by(RULES.policies));
    add('tables-classified', 'Every table is tenant data or declared global', snapshot.relations.length, n(snapshot.relations.length, 'relation'), by(RULES.classified));
    add('role-privileges', 'Database roles have no rights that skip policies', grants.rolesChecked, n(grants.rolesChecked, 'role'), by(RULES.roles));
    // A role that does not exist has no grants. That is not a good result.
    add('dangerous-grants', 'No dangerous grants on tables, schemas, the database or by default', missing.length > 0 ? 0 : grants.rolesChecked,
      `${n(snapshot.relations.length, 'relation')}, ${n(grants.schemasChecked, 'schema')}, ${n(grants.rolesChecked, 'role')}`, by(RULES.grants));
    const keys = snapshot.constraints.filter((c) => c.type === 'foreign-key' && tables.some((t) => t.name === c.table));
    if (keys.length > 0 || tables.length === 0) add('references', 'Foreign keys cannot point into another tenant', keys.length, n(keys.length, 'foreign key'), by(RULES.references));
    else none('references', 'Foreign keys cannot point into another tenant', 'no foreign keys on tenant tables');
    const views = snapshot.relations.filter((r) => r.kind === 'view' || r.kind === 'materialized-view').length;
    if (views + snapshot.functions.length > 0) add('views-and-functions', 'Views and functions do not skip policies', views + snapshot.functions.length, `${n(views, 'view')}, ${n(snapshot.functions.length, 'function')}`, by(RULES.code));
    else none('views-and-functions', 'Views and functions do not skip policies', 'the schema has none');

    const title = 'A tenant can be erased from every table';
    if (!config.erasure) none('erasure', title, 'no erasure role is configured');
    else {
      const { role, kept } = config.erasure;
      const due = tables.filter((t) => !(t.name in kept));
      const out_of_reach = due.filter((t) => !(t.privileges[role] ?? []).includes('DELETE')).map((t) => t.name);
      out.push({
        id: 'erasure', title, status: out_of_reach.length > 0 ? 'FAIL' : due.length > 0 ? 'PASS' : 'INCOMPLETE', because: out_of_reach,
        inspected: `${n(due.length, 'table')}; kept on purpose: ${Object.keys(kept).join(', ') || 'none'}`,
      });
    }
  }

  if (input.guard) {
    const compared = input.guard.migrations.length;
    const title = 'Migrations take no protection away';
    const reviewed = config.migrationsReviewedThrough;
    if (compared === 0 && reviewed !== null) none('migrations', title, `no migration after ${reviewed}; the earlier ones are declared as reviewed`);
    else add('migrations', title, compared, `${n(compared, 'migration')} compared step by step${reviewed ? `; up to ${reviewed} declared as reviewed` : ''}`, from(input.guard.findings));
  }

  if (input.source) {
    const { audit, writes, regressions } = input.source;
    add('tenant-transaction', 'Code reaches the database only through a tenant transaction', audit.filesChecked, `${n(audit.filesChecked, 'file')}, ${Object.keys(config.source.trusted).length} trusted with a reason`, from(audit.findings));
    const title = 'Every change is audited';
    if (writes) add('audit-coverage', title, writes.writes.length - writes.exempt.length, `${n(writes.writes.length, 'write')}, ${writes.exempt.length} excused with a reason`, from(writes.findings));
    else none('audit-coverage', title, 'no audit table is configured');
    const tests = 'Fixed security defects keep their regression test';
    if (regressions.checked > 0) add('regression-tests', tests, regressions.checked, `${n(regressions.checked, 'defect')}; this checks that the tests exist, the test run shows that they pass`, from(regressions.findings));
    else none('regression-tests', tests, 'none are configured');
  }

  if (input.attacks) {
    const { scenarios, pooler } = input.attacks;
    const group = (id: string, title: string, families: readonly ScenarioFamily[], pick: (s: ScenarioResult) => boolean = () => true): void => {
      const of = scenarios.filter((s) => families.includes(s.family) && pick(s));
      const bad = of.filter((s) => s.status === 'violated');
      const open = of.filter((s) => s.status === 'inconclusive' || s.status === 'not-tested');
      out.push({
        id, title, status: bad.length > 0 ? 'FAIL' : of.length === 0 || open.length > 0 ? 'INCOMPLETE' : 'PASS',
        inspected: `${of.filter((s) => s.status === 'held').length} of ${n(of.length, 'attempt')} held`, because: (bad.length > 0 ? bad : open).map((s) => s.id),
      });
    };
    group('attacks', 'SQL attacks between two tenants fail', ['read', 'insert', 'update', 'delete', 'missing-context', 'invalid-context', 'context-switch', 'cross-tenant-reference', 'privileged-role']);
    group('connection-reuse', 'A reused connection carries nothing over', ['connection-reuse'], (s) => s.object === 'direct');
    if (pooler) group('connection-reuse-pooler', 'The same behind the connection pooler', ['connection-reuse'], (s) => s.object === 'pooler');
    else none('connection-reuse-pooler', 'The same behind the connection pooler', 'no pooler was given. This says nothing about one');
    group('context', 'Requests, parallel work and jobs keep their tenant', ['api', 'async', 'background-job']);
    group('route-access', 'Every route checks credentials, tenant and role', ['route-access']);
    group('production-config', 'Unsafe production settings stop the start', ['production-config']);
  }
  return out;
}
