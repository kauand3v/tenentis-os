import { createHash } from 'node:crypto';
import type { Timing } from './benchmark.ts';
import type { AssuranceConfig, Severity } from './config.ts';
import { evaluateControls, type ControlInput, type ControlResult } from './controls.ts';
import { applyAcceptances, blockingFindings, type Finding, type PolicyCoverage } from './policy-analyzer.ts';
import type { ScenarioResult, ScenarioStatus } from './scenario.ts';

/**
 * Evidence report. It states what was checked, on what, with which outcome,
 * and what was not checked. There is deliberately no score.
 */
export interface EvaluatedPolicy {
  readonly table: string;
  readonly name: string;
  readonly command: string;
  readonly roles: readonly string[];
  readonly using: string | null;
  readonly check: string | null;
}

export interface ReportInput {
  readonly tool: { readonly version: string; readonly commit: string | null; readonly uncommittedChanges: boolean | null };
  readonly command: string;
  readonly startedAt: Date;
  readonly finishedAt: Date;
  readonly environment: { readonly postgres: string; readonly node: string; readonly platform: string; readonly connectionPaths: readonly string[] };
  readonly config: AssuranceConfig;
  readonly tenantTables: readonly string[];
  readonly policies: readonly EvaluatedPolicy[];
  readonly coverage: readonly PolicyCoverage[];
  readonly migrations: readonly string[];
  readonly source: { readonly filesChecked: number; readonly entryPoints: readonly string[] } | null;
  readonly findings: readonly Finding[];
  readonly scenarios: readonly ScenarioResult[];
  readonly timings: readonly Timing[];
  /** What the run inspected, for the list of controls. A command that runs a part passes that part. */
  readonly controls?: Omit<ControlInput, 'config' | 'findings'>;
  /** Parts of the assurance that this run left out. */
  readonly notRun: readonly string[];
}

/** held: everything that ran held. incomplete: nothing was violated, but some checks gave no answer. */
export type Verdict = 'held' | 'violated' | 'incomplete';

export interface AssuranceReport extends Omit<ReportInput, 'config' | 'controls' | 'startedAt' | 'finishedAt'> {
  readonly controls: readonly ControlResult[];
  readonly format: 'tenentis-assurance/1';
  readonly verdict: Verdict;
  readonly startedAt: string;
  readonly finishedAt: string;
  readonly failOn: Severity;
  readonly configDigest: string;
  /** Digest of outcomes only. Two runs of the same code and config give the same value. */
  readonly outcomeDigest: string;
  readonly blocking: readonly string[];
  readonly limitations: readonly string[];
}

const LIMITATIONS: readonly string[] = [
  'The result covers only the listed scenarios, tables, roles and connection paths, at the time of the run. It is not a certification, and it does not show that no other path exists.',
  'Code that can run arbitrary SQL as the runtime role can set any tenant context. RLS with a session setting cannot prevent that; membership authorization in the application is the control.',
  'Superusers, the migration role and whoever holds their credentials are trusted.',
  'Attacks used synthetic tenants. Rows, volumes and permissions of a production database were not examined.',
  'Timing side channels, statistics, logs, backups, replicas, caches, search indexes and file storage were not examined.',
];

const digest = (value: unknown): string => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const count = (scenarios: readonly ScenarioResult[], status: ScenarioStatus): number => scenarios.filter((s) => s.status === status).length;

export function buildReport(input: ReportInput, today = input.finishedAt): AssuranceReport {
  const { config, controls: inspected, startedAt, finishedAt, ...rest } = input;
  const findings = applyAcceptances(input.findings, config, today);
  const controls = inspected ? evaluateControls({ config, findings, ...inspected }) : [];
  const blocking = [...new Set([...blockingFindings(findings, config.failOn).map((f) => f.id), ...input.scenarios.filter((s) => s.status === 'violated').map((s) => s.id),
    ...controls.filter((c) => c.status === 'FAIL').flatMap((c) => c.because)])];
  const open = count(input.scenarios, 'inconclusive') + count(input.scenarios, 'not-tested') + controls.filter((c) => c.status === 'INCOMPLETE').length;
  return {
    format: 'tenentis-assurance/1',
    verdict: blocking.length > 0 ? 'violated' : open > 0 ? 'incomplete' : 'held',
    ...rest,
    controls,
    findings,
    startedAt: startedAt.toISOString(),
    finishedAt: finishedAt.toISOString(),
    failOn: config.failOn,
    configDigest: digest(config),
    outcomeDigest: digest([
      findings.map((f) => [f.id, f.severity, Boolean(f.accepted)]).sort(),
      input.scenarios.map((s) => [s.id, s.status]).sort(),
      controls.map((c) => [c.id, c.status]),
      input.coverage.map((c) => [c.table, c.role, c.command, c.verdict]),
    ]),
    blocking,
    limitations: LIMITATIONS,
  };
}

export const EXIT_CODE: Readonly<Record<Verdict, number>> = { held: 0, violated: 1, incomplete: 3 };

const VERDICT_TEXT: Readonly<Record<Verdict, string>> = {
  held: 'HELD: every check that ran held.',
  violated: 'VIOLATED: at least one isolation rule does not hold.',
  incomplete: 'INCOMPLETE: nothing was violated, but some checks gave no answer.',
};

const summary = (r: AssuranceReport): string =>
  `${r.scenarios.length} scenarios: ${count(r.scenarios, 'held')} held, ${count(r.scenarios, 'violated')} violated, ` +
  `${count(r.scenarios, 'inconclusive')} inconclusive, ${count(r.scenarios, 'not-tested')} not tested. ` +
  `${r.findings.length} findings, ${r.blocking.length} blocking (threshold: ${r.failOn}).`;

export function formatText(r: AssuranceReport): string {
  const lines = [`Tenentis isolation assurance on PostgreSQL ${r.environment.postgres} (${r.environment.connectionPaths.join(', ') || 'catalog only'})`, ''];
  for (const f of r.findings) {
    lines.push(`[${f.accepted ? 'accepted' : f.severity}] ${f.summary}`, `    ${f.id}`, `    ${f.evidence}`);
    if (f.accepted) lines.push(`    accepted until ${f.accepted.expires}: ${f.accepted.reason}`);
    else if (f.severity !== 'info') lines.push(`    why: ${f.why}`, `    fix: ${f.fix}`);
  }
  const families = [...new Set(r.scenarios.map((s) => s.family))];
  if (families.length > 0) lines.push('');
  for (const family of families) {
    const of = r.scenarios.filter((s) => s.family === family);
    lines.push(`${family}: ${count(of, 'held')}/${of.length} held`);
    for (const s of of.filter((x) => x.status !== 'held')) lines.push(`  [${s.status}] ${s.title} (${s.id})`, `      ${s.observed}`);
  }
  if (r.controls.length > 0) {
    lines.push('', 'Controls:');
    for (const c of r.controls) lines.push(`  ${c.status.padEnd(14)}  ${c.title} (${c.inspected})`, ...c.because.map((id) => `                    ${id}`));
  }
  if (r.timings.length > 0) lines.push('', ...r.timings.map((t) => `${t.name}: p50 ${t.p50Ms} ms, p95 ${t.p95Ms} ms (${t.samples} samples)`));
  for (const n of r.notRun) lines.push('', `Not run: ${n}`);
  lines.push('', summary(r), VERDICT_TEXT[r.verdict], r.limitations[0]!);
  return lines.join('\n');
}

const cell = (text: string): string => text.replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/\s+/g, ' ').replace(/</g, '&lt;');

function table(head: readonly string[], rows: readonly (readonly string[])[]): string[] {
  if (rows.length === 0) return ['None.', ''];
  return [`| ${head.join(' | ')} |`, `|${head.map(() => '---').join('|')}|`, ...rows.map((r) => `| ${r.map(cell).join(' | ')} |`), ''];
}

export function formatMarkdown(r: AssuranceReport): string {
  const tables = r.tenantTables.map((t) => {
    const of = r.scenarios.filter((s) => s.object === t);
    const policy = [...new Set(r.coverage.filter((c) => c.table === t).map((c) => c.role))]
      .map((role) => `${role}: ${r.coverage.filter((c) => c.table === t && c.role === role).map((c) => `${c.command} ${c.verdict}`).join(', ')}`).join('; ');
    return [t, policy || 'no runtime role', of.length === 0 ? 'none' : `${count(of, 'held')}/${of.length} held`];
  });
  return [
    '# Tenant isolation evidence', '',
    `**${VERDICT_TEXT[r.verdict]}** ${summary(r)}`, '',
    '## Environment', '',
    ...table(['Item', 'Value'], [
      ['Started', r.startedAt], ['Finished', r.finishedAt], ['PostgreSQL', r.environment.postgres], ['Node.js', `${r.environment.node} on ${r.environment.platform}`],
      ['Connection paths', r.environment.connectionPaths.join(', ') || 'catalog only'], ['Tool version', r.tool.version],
      ['Commit', `${r.tool.commit ?? 'unknown'}${r.tool.uncommittedChanges ? ' with uncommitted changes' : ''}`],
      ['Command', r.command], ['Config digest', r.configDigest], ['Outcome digest', r.outcomeDigest],
    ]),
    ...(r.controls.length > 0 ? ['## Controls', '', ...table(['Result', 'Control', 'Inspected', 'Because of'], r.controls.map((c) => [c.status, c.title, c.inspected, c.because.join(', ')]))] : []),
    '## Tenant tables', '', ...table(['Table', 'Policy analysis', 'Attack scenarios'], tables),
    '## Findings', '',
    ...table(['Severity', 'Finding', 'Evidence', 'Fix'], r.findings.map((f) => [f.accepted ? `accepted (${f.severity})` : f.severity, `${f.summary}. ${f.why}`, f.evidence,
      f.accepted ? `Accepted until ${f.accepted.expires}: ${f.accepted.reason}` : f.fix])),
    '## Scenarios', '', ...table(['Result', 'Scenario', 'Object', 'Observed', 'ms'], r.scenarios.map((s) => [s.status, s.title, s.object, s.observed, String(s.durationMs)])),
    '## Policies evaluated', '',
    ...table(['Table', 'Policy', 'For', 'Roles', 'USING', 'WITH CHECK'], r.policies.map((p) => [p.table, p.name, p.command, p.roles.join(', '), p.using ?? 'absent', p.check ?? 'absent'])),
    ...(r.migrations.length > 0 ? ['## Migrations compared', '', ...r.migrations.map((m) => `- ${m}`), ''] : []),
    ...(r.source ? ['## Source audit', '', `${r.source.filesChecked} files. Tenant work starts at:`, '', ...r.source.entryPoints.map((e) => `- \`${e}\``), ''] : []),
    ...(r.timings.length > 0 ? ['## Timings', '', 'For comparing versions on one machine. Not a capacity estimate.', '',
      ...table(['Operation', 'p50 ms', 'p95 ms', 'Samples'], r.timings.map((t) => [t.name, String(t.p50Ms), String(t.p95Ms), String(t.samples)]))] : []),
    '## Not run', '', ...(r.notRun.length > 0 ? r.notRun.map((n) => `- ${n}`) : ['Nothing was skipped.']), '',
    '## Known limitations', '', ...r.limitations.map((l) => `- ${l}`), '',
  ].join('\n');
}
