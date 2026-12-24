import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import pg from 'pg';
import { runAttackSimulation } from './attack-simulator.ts';
import { benchmarkTenantTransaction, type Timing } from './benchmark.ts';
import { readCatalog, type CatalogSnapshot } from './catalog.ts';
import type { AssuranceConfig } from './config.ts';
import { auditContextPropagation } from './context-auditor.ts';
import { seedSyntheticTenants, withDisposableDatabase } from './disposable.ts';
import { guardMigrations } from './migration-guard.ts';
import { analyzePolicies } from './policy-analyzer.ts';
import { validatePool } from './pool-validator.ts';
import { buildReport, type AssuranceReport, type EvaluatedPolicy, type ReportInput } from './report.ts';
import { auditSource } from './source-auditor.ts';

export async function toolInfo(root: string): Promise<ReportInput['tool']> {
  const { version } = JSON.parse(await readFile(join(root, 'package.json'), 'utf8')) as { version: string };
  const git = async (...args: string[]): Promise<string | null> => {
    try {
      return (await promisify(execFile)('git', args, { cwd: root })).stdout.trim();
    } catch {
      return null; // not a git checkout
    }
  };
  const status = await git('status', '--porcelain');
  return { version, commit: await git('rev-parse', 'HEAD'), uncommittedChanges: status === null ? null : status !== '' };
}

export const environment = (snapshot: CatalogSnapshot, connectionPaths: string[]): ReportInput['environment'] => ({
  postgres: snapshot.serverVersion, node: process.version, platform: `${process.platform}/${process.arch}`, connectionPaths,
});

export function evaluatedPolicies(snapshot: CatalogSnapshot, tables: readonly string[]): EvaluatedPolicy[] {
  return snapshot.policies.filter((p) => tables.includes(p.table))
    .map(({ table, name, command, roles, using, check }) => ({ table, name, command, roles, using, check }));
}

export async function snapshotDatabase(url: string, config: AssuranceConfig): Promise<CatalogSnapshot> {
  const client = new pg.Client({ connectionString: url, application_name: 'tenentis-assurance-read-only' });
  client.on('error', () => {});
  await client.connect();
  try {
    return await readCatalog(client, config);
  } finally {
    await client.end();
  }
}

/** Static analysis of an existing database. Reads catalogs only, so it may be a remote one. */
export async function analyzeDatabase(root: string, url: string, config: AssuranceConfig, command: string): Promise<AssuranceReport> {
  const startedAt = new Date();
  const snapshot = await snapshotDatabase(url, config);
  const analysis = analyzePolicies(snapshot, config);
  return buildReport({
    tool: await toolInfo(root), command, startedAt, finishedAt: new Date(), environment: environment(snapshot, []), config,
    tenantTables: analysis.tenantTables, policies: evaluatedPolicies(snapshot, analysis.tenantTables), coverage: analysis.coverage,
    migrations: [], source: null, findings: analysis.findings, scenarios: [], timings: [],
    notRun: ['Attack scenarios, connection reuse, context propagation, migrations and source code. This run read the catalogs only.'],
  });
}

export interface GateOptions {
  readonly root: string;
  /** Superuser URL of a local throwaway server. */
  readonly adminUrl: string;
  /** Pooler in front of the same server; runtime roles then use it. */
  readonly poolerUrl?: string;
  readonly benchmark?: boolean;
  readonly command: string;
}

/** Everything, on a disposable database built from the repository's own migrations. */
export async function runGate(options: GateOptions, config: AssuranceConfig): Promise<AssuranceReport> {
  const startedAt = new Date();
  const source = await auditSource(options.root, config);
  const guard = await guardMigrations(options.adminUrl, config);
  return withDisposableDatabase(options.adminUrl, async (db) => {
    const world = await seedSyntheticTenants(db);
    const snapshot = await snapshotDatabase(db.migrator, config);
    const analysis = analyzePolicies(snapshot, config);
    const pair = { a: world.a.context, b: world.b.context };
    const scenarios = [
      ...(await runAttackSimulation({ runtimeUrl: db.app, ownerUrl: db.migrator, tenantA: world.a, tenantB: world.b, dataIsSynthetic: true }, snapshot, config)),
      ...(await validatePool({ appUrl: db.appDirect, ...pair, path: 'direct' })),
      ...(options.poolerUrl ? await validatePool({ appUrl: db.app, ...pair, path: 'pooler' }) : []),
      ...(await auditContextPropagation(db, world)),
    ];
    const timings: Timing[] = options.benchmark ? await benchmarkTenantTransaction({ app: db.app, privileged: db.privileged }, pair.a, pair.b) : [];
    return buildReport({
      tool: await toolInfo(options.root), command: options.command, startedAt, finishedAt: new Date(),
      environment: environment(snapshot, options.poolerUrl ? ['direct', 'pooler'] : ['direct']), config,
      tenantTables: analysis.tenantTables, policies: evaluatedPolicies(snapshot, analysis.tenantTables), coverage: analysis.coverage,
      migrations: guard.migrations, source: { filesChecked: source.filesChecked, entryPoints: source.entryPoints },
      findings: [...analysis.findings, ...guard.findings, ...source.findings], scenarios, timings,
      notRun: [
        ...(options.poolerUrl ? [] : ['Connection reuse through a pooler (set TENENTIS_ASSURANCE_POOLER_URL).']),
        ...(options.benchmark ? [] : ['Timings (add --benchmark).']),
      ],
    });
  }, options.poolerUrl ? { poolerUrl: options.poolerUrl } : {});
}
