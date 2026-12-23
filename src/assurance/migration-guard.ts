import { cp, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { loadMigrations, MIGRATIONS_DIR, runMigrations } from '../db/migrate.ts';
import { inScope, isBaseTable, readCatalog, tenantKey, type CatalogSnapshot } from './catalog.ts';
import type { AssuranceConfig, Severity } from './config.ts';
import { withDisposableDatabase } from './disposable.ts';
import { classifyExpression } from './expression.ts';
import type { Finding } from './policy-analyzer.ts';

/**
 * Migration guard: which isolation guarantees did a schema change take away?
 *
 * It compares catalog snapshots instead of guessing from SQL text, so it sees
 * the effect of dynamic SQL and helper functions, and a policy that is dropped
 * and recreated unchanged is not reported. A small text scan adds what a
 * before/after comparison cannot show: protections switched off for part of a
 * migration.
 */
export function compareCatalogs(before: CatalogSnapshot, after: CatalogSnapshot, config: AssuranceConfig, label: string): Finding[] {
  const findings: Finding[] = [];
  const report = (rule: string, severity: Severity, object: string, summary: string, evidence: string, why: string): void => {
    findings.push({
      id: `${rule}:${label}:${object}`, rule, severity, object, summary, evidence, why,
      fix: 'Restore the guarantee in this migration, or accept the finding with a reason and an expiry date.',
    });
  };
  const relations = new Map(after.relations.map((r) => [r.name, r]));
  const kept = new Set<string>();

  for (const old of before.relations.filter((r) => inScope(r.name, config))) {
    const now = relations.get(old.name);
    if (!now) continue; // Dropped with its data; nothing is left to protect.
    kept.add(old.name);
    if (old.securityInvoker && !now.securityInvoker) {
      report('view-invoker-lost', 'high', old.name, `View ${old.name} no longer runs with the caller's rights`, 'security_invoker: true -> false', 'Policies for the runtime role stop applying to reads through the view.');
    }
    if (old.rls && !now.rls) report('rls-removed', 'critical', old.name, `RLS was disabled on ${old.name}`, 'relrowsecurity: true -> false', 'Every role with a grant now sees all tenants.');
    if (old.forceRls && !now.forceRls) report('force-rls-removed', 'high', old.name, `FORCE RLS was removed from ${old.name}`, 'relforcerowsecurity: true -> false', 'The owner, and code that runs as the owner, skips the policies.');
    if (old.owner !== now.owner) {
      report('owner-changed', config.runtimeRoles.includes(now.owner) ? 'critical' : 'medium', old.name, `${old.name} has a new owner`, `${old.owner} -> ${now.owner}`, 'The owner can disable RLS.');
    }
    const key = isBaseTable(old) ? tenantKey(old, config) : null;
    if (key) {
      const [was, is] = [old, now].map((r) => r.columns.find((c) => c.name === key));
      if (!is) report('tenant-key-removed', 'critical', old.name, `${old.name} lost its tenant key`, `column ${key} is gone`, 'Rows can no longer be assigned to a tenant.');
      else if (was!.notNull && !is.notNull) report('tenant-key-nullable', 'medium', old.name, `${old.name}.${key} now allows NULL`, 'NOT NULL was dropped', 'Rows can be written without a tenant.');
    }
    const publicGain = now.publicPrivileges.filter((p) => !old.publicPrivileges.includes(p));
    if (publicGain.length > 0) report('public-grant-added', 'high', old.name, `PUBLIC gained access to ${old.name}`, publicGain.join(', '), 'Every present and future role inherits the grant.');
    for (const [role, held] of Object.entries(now.privileges)) {
      const gain = held.filter((p) => !(old.privileges[role] ?? []).includes(p));
      if (gain.length === 0) continue;
      const severe = gain.includes('TRUNCATE') || !config.runtimeRoles.includes(role);
      report('privilege-added', severe ? 'high' : 'low', `${old.name}/${role}`, `"${role}" gained access to ${old.name}`, gain.join(', '), severe ? 'The new privilege is not limited to one tenant.' : 'The privilege is still limited by the tenant policies; check that it is needed.');
    }
  }

  const policies = new Map(after.policies.map((p) => [`${p.table}.${p.name}`, p]));
  const verdict = (p: { table: string; using: string | null; check: string | null }, of: CatalogSnapshot): string => {
    const relation = of.relations.find((r) => r.name === p.table);
    const key = relation && tenantKey(relation, config);
    return [p.using, p.check].map((e) => (e === null || !key ? 'absent' : classifyExpression(e, key, config.tenantContextExpressions))).join('/');
  };
  for (const old of before.policies.filter((p) => kept.has(p.table))) {
    const object = `${old.table}.${old.name}`;
    const now = policies.get(object);
    if (!now) {
      report(
        'policy-removed', old.permissive ? 'medium' : 'high', object, `Policy "${old.name}" was removed from ${old.table}`,
        `${old.permissive ? 'permissive' : 'restrictive'} FOR ${old.command} TO ${old.roles.join(', ')}`,
        old.permissive ? 'Access normally becomes narrower, but the tenant rule is gone.' : 'A restrictive policy limited every other policy on the table.',
      );
    } else if (JSON.stringify(old) !== JSON.stringify(now)) {
      const [was, is] = [verdict(old, before), verdict(now, after)];
      const weaker = (was.includes('bound') && was !== is) || (!old.permissive && now.permissive) || old.roles.join() !== now.roles.join();
      report('policy-changed', weaker ? 'high' : 'medium', object, `Policy "${old.name}" on ${old.table} was changed`,
        `USING ${old.using ?? 'absent'} CHECK ${old.check ?? 'absent'} TO ${old.roles.join(', ')} -> USING ${now.using ?? 'absent'} CHECK ${now.check ?? 'absent'} TO ${now.roles.join(', ')}; analysis ${was} -> ${is}`,
        'The rule that separates the tenants is different.');
    }
  }
  const oldPolicies = new Set(before.policies.map((p) => `${p.table}.${p.name}`));
  for (const p of after.policies.filter((x) => kept.has(x.table) && !oldPolicies.has(`${x.table}.${x.name}`) && x.permissive)) {
    if (!p.roles.some((r) => r === 'public' || config.runtimeRoles.includes(r))) continue;
    const v = verdict(p, after);
    if (/unproven|always-true/.test(v)) {
      report('open-policy-added', v.includes('always-true') ? 'critical' : 'high', `${p.table}.${p.name}`, `New policy "${p.name}" widens access to ${p.table}`,
        `USING ${p.using ?? 'absent'} CHECK ${p.check ?? 'absent'}; analysis ${v}`, 'Permissive policies are combined with OR.');
    }
  }

  const constraints = new Map(after.constraints.map((c) => [`${c.table}.${c.name}`, c.definition]));
  for (const old of before.constraints.filter((c) => kept.has(c.table))) {
    const object = `${old.table}.${old.name}`;
    const now = constraints.get(object);
    if (now === old.definition) continue;
    const table = before.relations.find((r) => r.name === old.table)!;
    const key = tenantKey(table, config);
    const guardsTenant = key !== null && old.columns.includes(key);
    report('constraint-weakened', guardsTenant && old.type !== 'check' ? 'high' : 'low', object, `Constraint ${old.name} on ${old.table} was ${now ? 'changed' : 'removed'}`,
      `${old.definition} -> ${now ?? 'removed'}`, guardsTenant ? 'It ties rows to their tenant.' : 'It limited what could be stored.');
  }

  const triggers = new Map(after.triggers.map((t) => [`${t.table}.${t.name}`, t]));
  for (const old of before.triggers.filter((t) => kept.has(t.table) && t.enabled)) {
    const object = `${old.table}.${old.name}`;
    const now = triggers.get(object);
    if (now?.enabled && now.definition === old.definition) continue;
    report('trigger-weakened', 'high', object, `Trigger ${old.name} on ${old.table} was ${!now ? 'removed' : now.enabled ? 'changed' : 'disabled'}`,
      `${old.definition} -> ${now?.definition ?? 'removed'}`, 'Triggers here enforce rules such as append-only audit history.');
  }

  const functions = new Map(after.functions.map((f) => [f.name, f]));
  const bare = (name: string): string => name.slice(0, name.indexOf('(') + 1);
  for (const old of before.functions) {
    const now = functions.get(old.name);
    if (!now) continue;
    if (!old.securityDefiner && now.securityDefiner) {
      report('function-became-definer', 'high', old.name, `${old.name} now runs with the rights of its owner`, `SECURITY INVOKER -> DEFINER (owner ${now.owner})`, 'Policies for the caller no longer apply inside it.');
    }
    if (old.definition === now.definition) continue;
    const context = config.tenantContextExpressions.some((e) => e.startsWith(bare(old.name)));
    const trigger = before.triggers.some((t) => t.definition.includes(`EXECUTE FUNCTION ${bare(old.name)}`));
    if (context || trigger) {
      report('guard-function-changed', context ? 'critical' : 'high', old.name, `${old.name} was rewritten`,
        context ? 'every tenant policy calls this function' : 'a trigger calls this function', context ? 'Its result decides which tenant a query sees. The text of the policies stays the same, so only this check shows the change.' : 'The rule the trigger enforces may be different.');
    }
  }

  const roles = new Map(before.roles.map((r) => [r.name, r]));
  for (const now of after.roles) {
    const old = roles.get(now.name);
    if (!old || ![...config.runtimeRoles, ...config.crossTenantRoles.map((r) => r.role)].includes(now.name)) continue;
    const gained = [now.superuser && !old.superuser && 'SUPERUSER', now.bypassRls && !old.bypassRls && 'BYPASSRLS', now.createRole && !old.createRole && 'CREATEROLE', now.replication && !old.replication && 'REPLICATION',
      ...now.memberOf.filter((m) => !old.memberOf.includes(m)).map((m) => `member of ${m}`)].filter(Boolean);
    if (gained.length > 0) report('role-elevated', 'critical', now.name, `Role "${now.name}" gained rights`, gained.join(', '), 'The role can now step around the tenant policies.');
  }
  return findings;
}

const TEXT_RULES: readonly { rule: string; severity: Severity; pattern: RegExp; summary: string }[] = [
  { rule: 'text-rls-switched-off', severity: 'high', pattern: /\b(DISABLE|NO\s+FORCE)\s+ROW\s+LEVEL\s+SECURITY\b/i, summary: 'switches RLS off, at least temporarily' },
  { rule: 'text-trigger-switched-off', severity: 'high', pattern: /\bDISABLE\s+TRIGGER\b|\bsession_replication_role\b/i, summary: 'switches triggers off, at least temporarily' },
  { rule: 'text-row-security-off', severity: 'high', pattern: /\brow_security\s*(=|TO)\s*'?(off|false|0)\b/i, summary: 'turns row_security off' },
  { rule: 'text-bypassrls', severity: 'critical', pattern: /(?<!NO)\bBYPASSRLS\b/i, summary: 'grants BYPASSRLS' },
];

/** Comments are removed first, keeping line numbers. */
export function scanMigrationText(name: string, text: string): Finding[] {
  const code = text.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' ')).replace(/--[^\n]*/g, '');
  return TEXT_RULES.flatMap(({ rule, severity, pattern, summary }) => {
    const m = pattern.exec(code);
    if (!m) return [];
    const line = code.slice(0, m.index).split('\n').length;
    return [{
      id: `${rule}:${name}`, rule, severity, object: name, summary: `${name} ${summary}`, evidence: `line ${line}: ${m[0].replace(/\s+/g, ' ')}`,
      why: 'While it is off, statements in the same migration run without the protection. A before/after comparison does not show this.',
      fix: 'Do the change without switching the protection off, or accept the finding with a reason.',
    }];
  });
}

export interface MigrationGuardResult {
  readonly findings: Finding[];
  /** Migrations that were compared, in order. */
  readonly migrations: readonly string[];
}

/** Applies the migrations one by one in a disposable database and compares each step. */
export async function guardMigrations(adminUrl: string, config: AssuranceConfig, dir = MIGRATIONS_DIR): Promise<MigrationGuardResult> {
  const files = await loadMigrations(dir);
  const staged = await mkdtemp(join(tmpdir(), 'tenentis-guard-'));
  try {
    return await withDisposableDatabase(adminUrl, async (db) => {
      const snapshot = async (): Promise<CatalogSnapshot> => {
        const client = new pg.Client({ connectionString: db.migrator, application_name: 'tenentis-assurance-guard' });
        await client.connect();
        try {
          return await readCatalog(client, config);
        } finally {
          await client.end();
        }
      };
      const findings: Finding[] = [];
      const compared: string[] = [];
      let previous = await snapshot();
      for (const file of files) {
        await cp(join(dir, file.name), join(staged, file.name));
        await runMigrations(db.migrator, staged);
        const current = await snapshot();
        if (config.migrationsReviewedThrough === null || file.version > config.migrationsReviewedThrough) {
          findings.push(...scanMigrationText(file.name, file.sql), ...compareCatalogs(previous, current, config, file.name));
          compared.push(file.name);
        }
        previous = current;
      }
      return { findings, migrations: compared };
    }, { migrationsDir: null });
  } finally {
    await rm(staged, { recursive: true, force: true });
  }
}
