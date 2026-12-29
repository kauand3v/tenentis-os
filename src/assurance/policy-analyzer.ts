import {
  COMMANDS,
  inScope,
  isBaseTable,
  tenantKey,
  tenantTables,
  type CatalogSnapshot,
  type Command,
  type PolicyInfo,
  type RelationInfo,
  type RoleInfo,
} from './catalog.ts';
import { SEVERITIES, type AssuranceConfig, type Severity } from './config.ts';
import { classifyExpression, type ExpressionVerdict } from './expression.ts';

/**
 * RLS policy analyzer: a pure function from catalog snapshot to findings.
 *
 * Severity means how directly the observed fact lets a runtime role cross a
 * tenant boundary:
 *   critical  a runtime role can do it now, with ordinary SQL
 *   high      one more mistake or an available privilege is enough
 *   medium    isolation is not proven, or a second layer is missing
 *   low       information leak or hygiene
 *   info      declared exception, listed so that it stays visible
 */
export interface Finding {
  /** Stable: rule, object and qualifier. Used to accept a finding. */
  readonly id: string;
  readonly rule: string;
  readonly severity: Severity;
  readonly object: string;
  readonly summary: string;
  /** The catalog facts that led to the finding. */
  readonly evidence: string;
  readonly why: string;
  readonly fix: string;
  readonly accepted?: { readonly reason: string; readonly expires: string };
}

/** Outcome for one role, table and command. */
export interface PolicyCoverage {
  readonly table: string;
  readonly role: string;
  readonly command: Command;
  readonly verdict: 'tenant-bound' | 'no-privilege' | 'denied-by-rls' | 'unproven' | 'open';
}

export interface PolicyAnalysis {
  readonly findings: readonly Finding[];
  readonly coverage: readonly PolicyCoverage[];
  readonly tenantTables: readonly string[];
  readonly policiesEvaluated: number;
}

type NewFinding = Omit<Finding, 'id' | 'accepted'> & { qualifier?: string };

/** Acceptances are not applied here; see applyAcceptances. */
export function analyzePolicies(snapshot: CatalogSnapshot, config: AssuranceConfig): PolicyAnalysis {
  const findings = new Map<string, Finding>();
  const add = ({ qualifier, ...f }: NewFinding): void => {
    const id = [f.rule, f.object, qualifier].filter(Boolean).join(':');
    if (!findings.has(id)) findings.set(id, { id, ...f });
  };
  const roles = new Map(snapshot.roles.map((r) => [r.name, r]));
  const tables = tenantTables(snapshot, config);
  const coverage: PolicyCoverage[] = [];

  checkRoles(snapshot, config, roles, tables, add);
  for (const table of tables) {
    checkTable(snapshot, config, table, add);
    for (const role of config.runtimeRoles) {
      const info = roles.get(role);
      if (info) for (const command of COMMANDS) coverage.push(checkCommand(snapshot, config, table, info, command, add));
    }
  }
  checkUnclassified(snapshot, config, add);
  checkCrossTenantRoles(snapshot, config, tables, add);
  checkViews(snapshot, config, roles, tables, add);
  checkFunctions(snapshot, config, roles, tables, add);
  if (tables.length === 0) {
    add({
      rule: 'no-tenant-tables', severity: 'critical', object: config.schemas.join(', '),
      summary: 'No tenant tables were found, so nothing was checked',
      evidence: `no table in [${config.schemas.join(', ')}] has column "${config.tenantColumn}" or an override`,
      why: 'An empty scope would otherwise look like a clean result.',
      fix: 'Correct schemas, tenantColumn or tenantColumnOverrides in the config.',
    });
  }

  return {
    findings: [...findings.values()].sort(bySeverity),
    coverage,
    tenantTables: tables.map((t) => t.name),
    policiesEvaluated: snapshot.policies.filter((p) => tables.some((t) => t.name === p.table)).length,
  };
}

type Add = (f: NewFinding) => void;

const bySeverity = (a: Finding, b: Finding): number =>
  SEVERITIES.indexOf(a.severity) - SEVERITIES.indexOf(b.severity) || (a.id < b.id ? -1 : 1);

/** Findings that count: at or above the threshold and not accepted. */
export function blockingFindings(findings: readonly Finding[], failOn: Severity): Finding[] {
  return findings.filter((f) => !f.accepted && SEVERITIES.indexOf(f.severity) <= SEVERITIES.indexOf(failOn));
}

/** Marks accepted findings, and reports acceptances that match nothing. Call once with every finding of a run. */
export function applyAcceptances(findings: readonly Finding[], config: AssuranceConfig, today = new Date()): Finding[] {
  const day = today.toISOString().slice(0, 10);
  const out: Finding[] = findings.map((f) => {
    const match = config.accepted.find((a) => a.id === f.id && a.expires >= day);
    return match ? { ...f, accepted: { reason: match.reason, expires: match.expires } } : f;
  });
  for (const a of config.accepted) {
    if (findings.some((f) => f.id === a.id)) continue;
    out.push({
      id: `stale-acceptance:${a.id}`, rule: 'stale-acceptance', severity: 'low', object: a.id,
      summary: 'An accepted finding no longer exists', evidence: `accepted until ${a.expires}: ${a.reason}`,
      why: 'If the problem returns, the old acceptance would hide it.', fix: 'Remove the entry from "accepted".',
    });
  }
  return out.sort(bySeverity);
}

/** Predefined roles that reach the files or processes of the server, and with them every row. */
const SERVER_ACCESS = new Set(['pg_execute_server_program', 'pg_read_server_files', 'pg_write_server_files']);

function checkRoles(snapshot: CatalogSnapshot, config: AssuranceConfig, roles: Map<string, RoleInfo>, tables: RelationInfo[], add: Add): void {
  const owners = new Set(tables.map((t) => t.owner));
  for (const name of [...config.runtimeRoles, ...config.crossTenantRoles.map((r) => r.role)]) {
    const role = roles.get(name);
    if (!role) {
      add({
        rule: 'role-missing', severity: 'critical', object: name, summary: `Configured role "${name}" does not exist`,
        evidence: 'not present in pg_roles', why: 'Its access was not evaluated, so the result would be incomplete.',
        fix: 'Correct the role name in the config.',
      });
      continue;
    }
    if (role.superuser || role.bypassRls) {
      add({
        rule: 'role-bypasses-rls', severity: 'critical', object: name, summary: `Role "${name}" ignores every RLS policy`,
        evidence: `rolsuper=${role.superuser}, rolbypassrls=${role.bypassRls}`,
        why: 'PostgreSQL does not evaluate policies for superusers and BYPASSRLS roles.',
        fix: `ALTER ROLE ${name} NOSUPERUSER NOBYPASSRLS;`,
      });
    }
    if (role.createRole) {
      add({
        rule: 'role-can-create-roles', severity: 'high', object: name, summary: `Role "${name}" can create and grant roles`,
        evidence: 'rolcreaterole=true', why: 'It can give itself membership in other roles.', fix: `ALTER ROLE ${name} NOCREATEROLE;`,
      });
    }
    if (role.replication) {
      add({
        rule: 'role-can-replicate', severity: 'critical', object: name, summary: `Role "${name}" can copy the whole database`,
        evidence: 'rolreplication=true', why: 'Replication and base backups deliver the rows of every tenant without RLS.', fix: `ALTER ROLE ${name} NOREPLICATION;`,
      });
    }
    for (const target of role.memberOf) {
      const t = roles.get(target);
      const privileged = Boolean(t?.superuser || t?.bypassRls || t?.replication) || owners.has(target) || SERVER_ACCESS.has(target);
      const crossTenant = config.crossTenantRoles.some((r) => r.role === target);
      add({
        rule: 'role-membership', severity: privileged || crossTenant ? 'critical' : 'medium', object: name, qualifier: target,
        summary: `Role "${name}" can act as "${target}"`,
        evidence: `member of ${target} (superuser=${t?.superuser ?? 'unknown'}, bypassrls=${t?.bypassRls ?? 'unknown'}, owns tenant tables=${owners.has(target)})`,
        why: 'SET ROLE, or inheritance, gives it the access of the other role.', fix: `REVOKE ${target} FROM ${name};`,
      });
    }
  }
}

function checkTable(snapshot: CatalogSnapshot, config: AssuranceConfig, table: RelationInfo, add: Add): void {
  const key = tenantKey(table, config)!;
  const reachable = config.runtimeRoles.filter((r) => (table.privileges[r] ?? []).length > 0);
  if (!table.rls) {
    add({
      rule: 'rls-disabled', severity: reachable.length > 0 ? 'critical' : 'high', object: table.name,
      summary: `RLS is not enabled on ${table.name}`,
      evidence: `relrowsecurity=false; runtime roles with privileges: ${reachable.join(', ') || 'none'}`,
      why: 'Policies on this table, if any, are not evaluated. Every tenant row is visible to any role with a grant.',
      fix: `ALTER TABLE ${table.name} ENABLE ROW LEVEL SECURITY; then add a tenant policy.`,
    });
  } else if (!table.forceRls) {
    const ownerIsRuntime = config.runtimeRoles.includes(table.owner);
    add({
      rule: 'rls-not-forced', severity: ownerIsRuntime ? 'critical' : 'medium', object: table.name,
      summary: `RLS is not forced on ${table.name}`, evidence: `relforcerowsecurity=false; owner=${table.owner}`,
      why: 'The owner skips the policies, and so do views and SECURITY DEFINER functions the owner creates.',
      fix: `ALTER TABLE ${table.name} FORCE ROW LEVEL SECURITY;`,
    });
  }
  if (config.runtimeRoles.includes(table.owner)) {
    add({
      rule: 'runtime-role-owns-table', severity: 'high', object: table.name, summary: `Runtime role "${table.owner}" owns ${table.name}`,
      evidence: `owner=${table.owner}`, why: 'An owner can disable RLS or drop policies.',
      fix: `ALTER TABLE ${table.name} OWNER TO <migration role>;`,
    });
  }
  const column = table.columns.find((c) => c.name === key)!;
  if (!column.notNull) {
    add({
      rule: 'tenant-key-nullable', severity: 'low', object: table.name, summary: `${table.name}.${key} allows NULL`,
      evidence: `attnotnull=false for ${key}`, why: 'Rows without a tenant belong to nobody and are invisible to tenant policies.',
      fix: `ALTER TABLE ${table.name} ALTER COLUMN ${key} SET NOT NULL; or record why NULL is needed.`,
    });
  }
  if (table.publicPrivileges.length > 0) {
    add({
      rule: 'public-grant', severity: 'high', object: table.name, summary: `PUBLIC has privileges on ${table.name}`,
      evidence: `granted to PUBLIC: ${table.publicPrivileges.join(', ')}`, why: 'Every present and future role inherits the grant.',
      fix: `REVOKE ALL ON ${table.name} FROM PUBLIC;`,
    });
  }
  for (const role of config.runtimeRoles) {
    const held = table.privileges[role] ?? [];
    if (held.includes('TRUNCATE')) {
      add({
        rule: 'truncate-granted', severity: 'critical', object: table.name, qualifier: role, summary: `"${role}" can TRUNCATE ${table.name}`,
        evidence: `TRUNCATE granted to ${role}`, why: 'TRUNCATE is not subject to RLS: it removes the rows of every tenant.',
        fix: `REVOKE TRUNCATE ON ${table.name} FROM ${role};`,
      });
    }
    if (held.includes('TRIGGER')) {
      add({
        rule: 'trigger-granted', severity: 'medium', object: table.name, qualifier: role, summary: `"${role}" can create triggers on ${table.name}`,
        evidence: `TRIGGER granted to ${role}`, why: 'Its trigger function would run with the rights of other roles that write to the table.',
        fix: `REVOKE TRIGGER ON ${table.name} FROM ${role};`,
      });
    }
  }

  const byName = new Map(snapshot.relations.map((r) => [r.name, r]));
  for (const c of snapshot.constraints.filter((k) => k.table === table.name)) {
    const parent = c.references ? byName.get(c.references) : undefined;
    const parentKey = parent && tenantKey(parent, config);
    if (c.type === 'foreign-key' && parentKey) {
      const paired = c.columns.some((col, i) => col === key && c.referencedColumns[i] === parentKey);
      if (!paired) {
        add({
          rule: 'fk-crosses-tenants', severity: 'high', object: table.name, qualifier: c.name,
          summary: `Foreign key ${c.name} can point at another tenant's row`, evidence: c.definition,
          why: 'Foreign key checks do not apply RLS, so a row can reference, and probe for, a parent of another tenant.',
          fix: `Reference (${parentKey}, ...) together with ${key} in a composite foreign key.`,
        });
      }
    }
    // A lone uuid key is not guessable; anything else tells one tenant what another one stored.
    const soleType = c.columns.length === 1 ? table.columns.find((col) => col.name === c.columns[0])?.type : undefined;
    if ((c.type === 'unique' || c.type === 'primary-key') && !c.columns.includes(key) && soleType !== 'uuid') {
      add({
        rule: 'unique-across-tenants', severity: 'low', object: table.name, qualifier: c.name,
        summary: `Unique rule ${c.name} spans all tenants`, evidence: c.definition,
        why: 'A duplicate-key error reveals that another tenant already uses the value.',
        fix: `Add ${key} to the key, or accept it if the value is meant to be globally unique.`,
      });
    }
  }
}

const appliesTo = (policy: PolicyInfo, role: RoleInfo, command: Command): boolean =>
  (policy.command === 'ALL' || policy.command === command) &&
  // A policy for a role that `role` can become may widen access, so it counts
  // when permissive. It is not certain to apply, so it never counts as a limit.
  policy.roles.some((r) => r === 'public' || r === role.name || (policy.permissive && role.memberOf.includes(r)));

function checkCommand(
  snapshot: CatalogSnapshot, config: AssuranceConfig, table: RelationInfo, role: RoleInfo, command: Command, add: Add,
): PolicyCoverage {
  const done = (verdict: PolicyCoverage['verdict']): PolicyCoverage => ({ table: table.name, role: role.name, command, verdict });
  if (!(table.privileges[role.name] ?? []).includes(command)) return done('no-privilege');
  if (!table.rls || role.superuser || role.bypassRls || (table.owner === role.name && !table.forceRls)) return done('open');

  const key = tenantKey(table, config)!;
  const policies = snapshot.policies.filter((p) => p.table === table.name && appliesTo(p, role, command));
  const permissive = policies.filter((p) => p.permissive);
  if (permissive.length === 0) return done('denied-by-rls');

  // Which rows are visible (USING) and which may be written (WITH CHECK, or USING when absent).
  const clauses: { label: 'USING' | 'WITH CHECK'; of: (p: PolicyInfo) => string | null }[] = [];
  if (command !== 'INSERT') clauses.push({ label: 'USING', of: (p) => p.using });
  if (command === 'INSERT' || command === 'UPDATE') clauses.push({ label: 'WITH CHECK', of: (p) => p.check ?? p.using });

  let worst: PolicyCoverage['verdict'] = 'tenant-bound';
  for (const clause of clauses) {
    const verdict = (p: PolicyInfo): ExpressionVerdict => {
      const expression = clause.of(p);
      // A missing clause adds no restriction of its own.
      return expression === null ? 'always-true' : classifyExpression(expression, key, config.tenantContextExpressions);
    };
    const restrictive = policies.filter((p) => !p.permissive).map(verdict);
    if (restrictive.includes('bound') || restrictive.includes('always-false')) continue;
    for (const p of permissive) {
      const v = verdict(p);
      if (v === 'bound' || v === 'always-false') continue;
      const open = v === 'always-true';
      if (open || worst === 'tenant-bound') worst = open ? 'open' : 'unproven';
      add({
        rule: open ? 'policy-open' : 'policy-unproven', severity: open ? 'critical' : 'medium', object: table.name,
        qualifier: `${p.name}:${clause.label}`,
        summary: open
          ? `Policy "${p.name}" lets "${role.name}" ${command} rows of every tenant`
          : `Policy "${p.name}" is not provably limited to one tenant`,
        evidence: `${p.name} FOR ${p.command} TO ${p.roles.join(', ')} ${clause.label} (${clause.of(p) ?? 'absent'})`,
        why: open
          ? 'Permissive policies are combined with OR, so one open policy defeats the others.'
          : `The analyzer only accepts "${key} = <tenant context>" joined with AND. Other shapes need a person to review them and an attack test.`,
        fix: `Use ${clause.label} (${key} = ${config.tenantContextExpressions[0]}), or accept the finding with a reason.`,
      });
    }
  }
  return done(worst);
}

function checkUnclassified(snapshot: CatalogSnapshot, config: AssuranceConfig, add: Add): void {
  for (const r of snapshot.relations) {
    if (r.kind === 'view' || r.kind === 'materialized-view') continue; // see checkViews
    const reachable = config.runtimeRoles.filter((role) => (r.privileges[role] ?? []).length > 0);
    const scoped = inScope(r.name, config);
    if (scoped && isBaseTable(r) && tenantKey(r, config)) continue;
    if (r.name in config.globalTables) {
      if (reachable.length > 0 && r.name in config.ownRowTables && onlyOwnRow(snapshot, config, r, reachable)) {
        add({
          rule: 'global-table-own-row', severity: 'info', object: r.name, summary: `Runtime roles can read one row of ${r.name}, the caller's own`,
          evidence: `every policy that applies has "${config.ownRowTables[r.name]}"; reachable by ${reachable.join(', ')}`,
          why: 'Declared in ownRowTables, and confirmed from the policies.', fix: 'Nothing to do while the policies stay this way.',
        });
        continue;
      }
      const writes = reachable.filter((role) => r.privileges[role]!.some((p) => p !== 'SELECT'));
      if (reachable.length > 0) {
        add({
          rule: 'global-table-reachable', severity: writes.length > 0 ? 'high' : 'medium', object: r.name,
          summary: writes.length > 0 ? `Any tenant can change ${r.name}, which all tenants share` : `Every tenant can read ${r.name}`,
          evidence: `declared global: ${config.globalTables[r.name]}; reachable by ${reachable.map((role) => `${role} (${r.privileges[role]!.join(', ')})`).join('; ')}`,
          why: 'A global table has no tenant key, so no tenant rule limits this access.',
          fix: `REVOKE the privileges, or accept the finding if the rows are meant for every tenant.`,
        });
      }
      continue;
    }
    if (!scoped && reachable.length === 0) continue;
    add({
      rule: scoped ? 'table-unclassified' : 'table-outside-scope', severity: reachable.length > 0 ? 'high' : 'low', object: r.name,
      summary: scoped ? `${r.name} has no tenant key and is not declared global` : `Runtime roles can reach ${r.name}, which is outside the checked schemas`,
      evidence: `kind=${r.kind}; runtime roles with privileges: ${reachable.join(', ') || 'none'}`,
      why: 'If it holds tenant data, nothing separates the tenants.',
      fix: 'Add a tenant key and policy, add its schema to the config, or declare it in globalTables with a reason.',
    });
  }
}

/** SELECT only, FORCE RLS, and every permissive policy limited by the declared condition. */
function onlyOwnRow(snapshot: CatalogSnapshot, config: AssuranceConfig, table: RelationInfo, reachable: readonly string[]): boolean {
  const [column, expression] = config.ownRowTables[table.name]!.split(/ = (.*)/s) as [string, string];
  if (!table.rls || !table.forceRls) return false;
  return reachable.every((name) => {
    const role = snapshot.roles.find((r) => r.name === name);
    if (!role || role.superuser || role.bypassRls || table.owner === name || table.privileges[name]!.some((p) => p !== 'SELECT')) return false;
    const policies = snapshot.policies.filter((p) => p.table === table.name && p.permissive && appliesTo(p, role, 'SELECT'));
    return policies.every((p) => p.using !== null && classifyExpression(p.using, column, [expression]) === 'bound');
  });
}

function checkCrossTenantRoles(snapshot: CatalogSnapshot, config: AssuranceConfig, tables: RelationInfo[], add: Add): void {
  // Global tables have no tenant key, but a write there still reaches every tenant.
  const shared = [...tables, ...snapshot.relations.filter((r) => r.name in config.globalTables && !tables.includes(r))];
  for (const cross of config.crossTenantRoles) {
    add({
      rule: 'cross-tenant-role', severity: 'info', object: cross.role, summary: `"${cross.role}" is declared to see several tenants (${cross.access})`,
      evidence: `tables: ${cross.tables.join(', ')}`, why: cross.reason, fix: 'Keep its credentials away from code that handles tenant requests.',
    });
    for (const table of shared) {
      const held = table.privileges[cross.role] ?? [];
      const excess = cross.tables.includes(table.name) ? held.filter((p) => cross.access === 'read' && p !== 'SELECT') : held;
      if (excess.length === 0) continue;
      add({
        rule: 'cross-tenant-role-excess', severity: 'high', object: table.name, qualifier: cross.role,
        summary: `"${cross.role}" has more access to ${table.name} than declared`, evidence: `undeclared privileges: ${excess.join(', ')}`,
        why: 'This role is not limited to one tenant, so each extra privilege reaches every tenant.',
        fix: `REVOKE ${excess.join(', ')} ON ${table.name} FROM ${cross.role}; or declare the access.`,
      });
    }
  }
  const known = new Set([...config.runtimeRoles, ...config.crossTenantRoles.map((r) => r.role)]);
  for (const p of snapshot.policies) {
    const table = tables.find((t) => t.name === p.table);
    if (!table) continue;
    for (const role of p.roles.filter((r) => r !== 'public' && !known.has(r))) {
      add({
        rule: 'undeclared-policy-role', severity: 'medium', object: p.table, qualifier: `${p.name}:${role}`,
        summary: `Policy "${p.name}" serves role "${role}", which the config does not mention`,
        evidence: `${p.name} FOR ${p.command} TO ${p.roles.join(', ')}`, why: 'Access by that role was not evaluated.',
        fix: 'Declare the role as a runtime or cross-tenant role.',
      });
    }
  }
}

function checkViews(snapshot: CatalogSnapshot, config: AssuranceConfig, roles: Map<string, RoleInfo>, tables: RelationInfo[], add: Add): void {
  const byName = new Map(snapshot.relations.map((r) => [r.name, r]));
  const tenant = new Set(tables.map((t) => t.name));
  const reach = (name: string, seen = new Set<string>()): string[] => {
    if (seen.has(name)) return [];
    seen.add(name);
    return (byName.get(name)?.reads ?? []).flatMap((r) => (tenant.has(r) ? [r] : reach(r, seen)));
  };
  for (const view of snapshot.relations.filter((r) => r.kind === 'view' || r.kind === 'materialized-view')) {
    const readers = config.runtimeRoles.filter((r) => (view.privileges[r] ?? []).length > 0);
    const sources = [...new Set(reach(view.name))].sort();
    if (readers.length === 0 || sources.length === 0) continue;
    const evidence = `reads ${sources.join(', ')}; owner=${view.owner}; granted to ${readers.join(', ')}`;
    if (view.kind === 'materialized-view') {
      add({
        rule: 'materialized-view-exposes-tenants', severity: 'critical', object: view.name,
        summary: `Materialized view ${view.name} stores tenant rows without RLS`, evidence,
        why: 'PostgreSQL does not support RLS on materialized views, so readers see whatever was stored at refresh.',
        fix: 'Revoke access from runtime roles, or replace it with a table that has a tenant policy.',
      });
    } else if (!view.securityInvoker) {
      const owner = roles.get(view.owner);
      const skips = Boolean(owner?.superuser || owner?.bypassRls) || sources.some((s) => byName.get(s)!.owner === view.owner && !byName.get(s)!.forceRls);
      add({
        rule: 'view-runs-as-owner', severity: skips ? 'critical' : 'high', object: view.name,
        summary: `View ${view.name} checks policies as its owner, not as the caller`, evidence: `${evidence}; security_invoker=false; owner skips RLS=${skips}`,
        why: 'Policies written for the runtime role do not apply when it reads through this view.',
        fix: `ALTER VIEW ${view.name} SET (security_invoker = true); (PostgreSQL 15+), or revoke access.`,
      });
    }
  }
}

function checkFunctions(snapshot: CatalogSnapshot, config: AssuranceConfig, roles: Map<string, RoleInfo>, tables: RelationInfo[], add: Add): void {
  for (const f of snapshot.functions.filter((x) => x.securityDefiner)) {
    const callers = f.executableBy.filter((r) => config.runtimeRoles.includes(r));
    // A trigger runs its function without checking EXECUTE, for whoever writes to the table.
    const call = `EXECUTE FUNCTION ${f.name.slice(0, f.name.indexOf('(') + 1)}`;
    for (const t of snapshot.triggers.filter((x) => x.enabled && x.definition.includes(call))) {
      const table = snapshot.relations.find((r) => r.name === t.table);
      const writers = config.runtimeRoles.filter((r) => (table?.privileges[r] ?? []).some((p) => p !== 'SELECT'));
      callers.push(...writers.map((r) => `${r} through trigger ${t.name}`));
    }
    if (callers.length === 0) continue;
    const owner = roles.get(f.owner);
    const skips = Boolean(owner?.superuser || owner?.bypassRls) || tables.some((t) => t.owner === f.owner && !t.forceRls);
    add({
      rule: 'security-definer-reachable', severity: skips ? 'critical' : 'high', object: f.name,
      summary: `Runtime roles can run ${f.name} with the rights of "${f.owner}"`,
      evidence: `SECURITY DEFINER; owner=${f.owner}; owner skips RLS=${skips}; fixed search_path=${f.fixedSearchPath}; callable by ${callers.join(', ')}`,
      why: 'The body runs with the access of its owner, so tenant policies for the caller do not apply.',
      fix: 'Use SECURITY INVOKER, or revoke EXECUTE. If it is needed, fix search_path, check the tenant inside, and accept the finding with a reason.',
    });
  }
}
