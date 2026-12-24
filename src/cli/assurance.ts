/**
 * pnpm assurance <command> [options]
 *
 *   gate       Everything, on a disposable database built from db/migrations.
 *              TENENTIS_ASSURANCE_ADMIN_URL   superuser URL of a LOCAL throwaway server
 *              TENENTIS_ASSURANCE_POOLER_URL  optional pooler in front of that server
 *              --benchmark                    also measure the tenant transaction
 *   analyze    Policy analysis of an existing database. Reads catalogs only.
 *              TENENTIS_ASSURANCE_DATABASE_URL  any role that may connect
 *   attack     Attack scenarios on an existing LOCAL database that holds synthetic data.
 *              TENENTIS_ASSURANCE_RUNTIME_URL   one of the configured runtime roles
 *              TENENTIS_ASSURANCE_OWNER_URL     optional table owner
 *              --tenant-a <id> --tenant-b <id> --synthetic-data
 *   snapshot   Catalog snapshot as JSON (TENENTIS_ASSURANCE_DATABASE_URL).
 *   compare    <before.json> <after.json>: isolation guarantees lost between two snapshots.
 *   source     Source audit only; needs no database.
 *
 * Options: --config <file> (default assurance.config.json), --format text|json|markdown,
 *          --out <folder> writes evidence.json and evidence.md.
 *
 * Exit codes: 0 held, 1 violated, 2 the run failed, 3 incomplete.
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { runAttackSimulation } from '../assurance/attack-simulator.ts';
import type { CatalogSnapshot } from '../assurance/catalog.ts';
import { loadAssuranceConfig, type AssuranceConfig } from '../assurance/config.ts';
import { analyzeDatabase, environment, evaluatedPolicies, runGate, snapshotDatabase, toolInfo } from '../assurance/gate.ts';
import { compareCatalogs } from '../assurance/migration-guard.ts';
import { analyzePolicies } from '../assurance/policy-analyzer.ts';
import { buildReport, EXIT_CODE, formatMarkdown, formatText, type AssuranceReport, type ReportInput } from '../assurance/report.ts';
import { auditSource } from '../assurance/source-auditor.ts';

const root = fileURLToPath(new URL('../../', import.meta.url));

function env(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

async function readSnapshot(path: string | undefined): Promise<CatalogSnapshot> {
  if (!path) throw new Error('compare needs <before.json> <after.json>');
  const snapshot = JSON.parse(await readFile(path, 'utf8')) as CatalogSnapshot;
  if (!Array.isArray(snapshot.relations) || !Array.isArray(snapshot.policies)) throw new Error(`${path} is not a catalog snapshot`);
  return snapshot;
}

async function main(): Promise<number> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      config: { type: 'string' }, format: { type: 'string', default: 'text' }, out: { type: 'string' }, benchmark: { type: 'boolean', default: false },
      'tenant-a': { type: 'string' }, 'tenant-b': { type: 'string' }, 'synthetic-data': { type: 'boolean', default: false },
    },
  });
  const [command, ...rest] = positionals;
  const formats: Record<string, (r: AssuranceReport) => string> = { text: formatText, markdown: formatMarkdown, json: (r) => JSON.stringify(r, null, 2) };
  const format = Object.hasOwn(formats, values.format) ? formats[values.format]! : null;
  if (!format) throw new Error('--format must be text, json or markdown');
  const config: AssuranceConfig = await loadAssuranceConfig(values.config ? resolve(values.config) : join(root, 'assurance.config.json'));
  const line = `pnpm assurance ${process.argv.slice(2).join(' ')}`;

  /** For commands that run only a part. */
  const partial = async (part: Partial<ReportInput>, startedAt: Date, notRun: string): Promise<AssuranceReport> =>
    buildReport({
      tool: await toolInfo(root), command: line, startedAt, finishedAt: new Date(), config,
      environment: { postgres: 'not used', node: process.version, platform: `${process.platform}/${process.arch}`, connectionPaths: [] },
      tenantTables: [], policies: [], coverage: [], migrations: [], source: null, findings: [], scenarios: [], timings: [], notRun: [notRun], ...part,
    });

  const startedAt = new Date();
  let report: AssuranceReport;
  switch (command) {
    case 'gate': {
      const poolerUrl = process.env.TENENTIS_ASSURANCE_POOLER_URL;
      report = await runGate({ root, adminUrl: env('TENENTIS_ASSURANCE_ADMIN_URL'), ...(poolerUrl ? { poolerUrl } : {}), benchmark: values.benchmark, command: line }, config);
      break;
    }
    case 'analyze':
      report = await analyzeDatabase(root, env('TENENTIS_ASSURANCE_DATABASE_URL'), config, line);
      break;
    case 'attack': {
      const [a, b] = [values['tenant-a'], values['tenant-b']];
      if (!a || !b) throw new Error('attack needs --tenant-a and --tenant-b');
      if (!values['synthetic-data']) throw new Error('attack runs UPDATE, DELETE and TRUNCATE attempts. Use a disposable database and confirm with --synthetic-data');
      const runtimeUrl = env('TENENTIS_ASSURANCE_RUNTIME_URL');
      const ownerUrl = process.env.TENENTIS_ASSURANCE_OWNER_URL;
      const snapshot = await snapshotDatabase(runtimeUrl, config);
      const analysis = analyzePolicies(snapshot, config);
      const scenarios = await runAttackSimulation(
        { runtimeUrl, ...(ownerUrl ? { ownerUrl } : {}), tenantA: { tenantId: a, subjectId: null }, tenantB: { tenantId: b, subjectId: null }, dataIsSynthetic: true }, snapshot, config);
      report = await partial({
        environment: environment(snapshot, ['as given']), tenantTables: analysis.tenantTables, policies: evaluatedPolicies(snapshot, analysis.tenantTables),
        coverage: analysis.coverage, findings: analysis.findings, scenarios,
      }, startedAt, 'Connection reuse, context propagation, migrations and source code.');
      break;
    }
    case 'snapshot':
      console.log(JSON.stringify(await snapshotDatabase(env('TENENTIS_ASSURANCE_DATABASE_URL'), config), null, 2));
      return 0;
    case 'compare': {
      const [before, after] = [await readSnapshot(rest[0]), await readSnapshot(rest[1])];
      report = await partial({ environment: environment(after, []), findings: compareCatalogs(before, after, config, 'compare') }, startedAt, 'Everything except the comparison of the two snapshots.');
      break;
    }
    case 'source': {
      const audit = await auditSource(root, config);
      report = await partial({ source: audit, findings: audit.findings }, startedAt, 'Everything except the source audit.');
      break;
    }
    default:
      throw new Error('usage: pnpm assurance gate|analyze|attack|snapshot|compare|source (see src/cli/assurance.ts)');
  }

  if (values.out) {
    await mkdir(values.out, { recursive: true });
    await writeFile(join(values.out, 'evidence.json'), `${JSON.stringify(report, null, 2)}\n`);
    await writeFile(join(values.out, 'evidence.md'), formatMarkdown(report));
  }
  console.log(format(report));
  return EXIT_CODE[report.verdict];
}

try {
  process.exitCode = await main();
} catch (error) {
  console.error(`assurance: ${(error as Error).message}`);
  process.exitCode = 2;
}
