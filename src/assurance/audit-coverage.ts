import { readFile } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import type * as TS from 'typescript';
import type { AssuranceConfig } from './config.ts';
import type { Finding } from './policy-analyzer.ts';

/**
 * Two questions about the sources: does every function that changes a table
 * also write an audit event, and does the regression test of every fixed
 * security defect still exist and run?
 *
 * A write counts as audited when its function, a function it calls, or every
 * function that calls it writes the audit event. The check cannot see whether
 * a condition skips the event, and it does not see SQL that names its table at
 * run time or that lives in a database function.
 */
export interface AuditCoverage {
  readonly findings: Finding[];
  /** Every write found, as file#function -> table. */
  readonly writes: readonly string[];
  readonly exempt: readonly string[];
}

const loadTypeScript = async (): Promise<typeof TS> => ((await import('typescript')) as unknown as { default: typeof TS }).default;

interface Unit {
  readonly name: string;
  readonly file: string;
  readonly writes: Set<string>;
  readonly calls: Set<TS.Node>;
  audits: boolean;
}

export async function auditWrites(root: string, config: AssuranceConfig): Promise<AuditCoverage | null> {
  const { audit } = config;
  if (!audit) return null;
  const ts = await loadTypeScript();
  const configPath = ts.findConfigFile(root, ts.sys.fileExists);
  if (!configPath) throw new Error(`no tsconfig.json found from ${root}`);
  const parsed = ts.parseJsonConfigFileContent(ts.readConfigFile(configPath, ts.sys.readFile).config, ts.sys, root);
  const name = (file: string): string => relative(root, file).split(sep).join('/');
  const included = (file: string): boolean => config.source.include.some((dir) => name(file).startsWith(`${dir}/`));
  const program = ts.createProgram(parsed.fileNames.filter(included), { ...parsed.options, noEmit: true });
  const checker = program.getTypeChecker();
  const schemas = config.schemas.map((s) => s.replace(/\W/g, '\\$&')).join('|');
  const write = new RegExp(`\\b(?:INSERT\\s+INTO|UPDATE|DELETE\\s+FROM|MERGE\\s+INTO)\\s+(?:ONLY\\s+)?((?:${schemas})\\.\\w+)`, 'gi');

  // A unit is a function or method that is declared, not a callback inside one.
  const units = new Map<TS.Node, Unit>();
  const unitOf = (node: TS.Node, file: TS.SourceFile): Unit => {
    let found: TS.Node = file;
    let label = '(module)';
    for (let n: TS.Node = node; n !== file; n = n.parent) {
      if (ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n) || ts.isConstructorDeclaration(n) || ts.isAccessor(n)) {
        [found, label] = [n, ts.isConstructorDeclaration(n) ? 'constructor' : (n.name?.getText(file).replace(/^#/, '') ?? '(default)')];
      } else if (ts.isVariableDeclaration(n) && n.initializer && ts.isFunctionLike(n.initializer)) {
        [found, label] = [n, n.name.getText(file)];
      }
    }
    let unit = units.get(found);
    if (!unit) units.set(found, (unit = { name: `${name(file.fileName)}#${label}`, file: name(file.fileName), writes: new Set(), calls: new Set(), audits: false }));
    return unit;
  };

  for (const file of program.getSourceFiles().filter((f) => !f.isDeclarationFile && included(f.fileName))) {
    const visit = (node: TS.Node): void => {
      const text = ts.isStringLiteralLike(node) ? node.text
        : ts.isTemplateExpression(node) ? [node.head.text, ...node.templateSpans.map((s) => s.literal.text)].join(' ? ') : null;
      if (text !== null) {
        for (const [, table] of text.matchAll(write)) {
          const unit = unitOf(node, file);
          if (table!.toLowerCase() === audit.table) unit.audits = true;
          else unit.writes.add(table!.toLowerCase());
        }
      }
      if (ts.isCallExpression(node)) {
        const id = ts.isPropertyAccessExpression(node.expression) ? node.expression.name : node.expression;
        let symbol = checker.getSymbolAtLocation(id);
        if (symbol && symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
        for (const d of symbol?.declarations ?? []) unitOf(node, file).calls.add(d);
      }
      ts.forEachChild(node, visit);
    };
    visit(file);
  }

  const callees = (u: Unit): Unit[] => [...u.calls].flatMap((d) => units.get(d) ?? []);
  const audits = (u: Unit, seen = new Set<Unit>()): boolean => {
    if (u.audits) return true;
    if (seen.has(u)) return false;
    seen.add(u);
    return callees(u).some((c) => audits(c, seen));
  };
  const all = [...units.values()];
  const covered = (u: Unit, path: readonly Unit[] = []): boolean => {
    if (audits(u)) return true;
    if (path.includes(u)) return false;
    const callers = all.filter((x) => x !== u && callees(x).includes(u));
    return callers.length > 0 && callers.every((x) => covered(x, [...path, u]));
  };

  const used = new Set<string>();
  const findings: Finding[] = [];
  const writes: string[] = [];
  const exempt: string[] = [];
  for (const u of all) {
    for (const table of u.writes) {
      const label = `${u.name} -> ${table}`;
      writes.push(label);
      const exception = Object.keys(audit.exempt).find((k) => k === table || k === u.name || (k.endsWith('/') && u.file.startsWith(k)));
      if (exception) {
        used.add(exception);
        exempt.push(label);
      } else if (!covered(u)) {
        findings.push({
          id: `write-not-audited:${u.name}:${table}`, rule: 'write-not-audited', severity: 'medium', object: u.name, summary: `${u.name} changes ${table} without an audit event`,
          evidence: `writes ${table}; neither it, nor what it calls, nor every caller writes ${audit.table}`,
          why: 'The change cannot be traced to a person afterwards.', fix: 'Call recordAuditEvent in the same transaction, or list the exception under audit.exempt with a reason.',
        });
      }
    }
  }
  for (const k of Object.keys(audit.exempt).filter((x) => !used.has(x))) {
    findings.push({
      id: `stale-audit-exemption:${k}`, rule: 'stale-audit-exemption', severity: 'low', object: k, summary: 'An audit exception matches no write', evidence: audit.exempt[k]!,
      why: 'A later write would be excused without review.', fix: 'Remove it from audit.exempt.',
    });
  }
  return { findings, writes: writes.sort(), exempt: exempt.sort() };
}

export interface RegressionTests {
  readonly findings: Finding[];
  readonly checked: number;
}

const DISABLED = new Set(['skip', 'todo', 'skipIf', 'runIf', 'fails']);

/** Reads the test files; it does not run them. */
export async function findRegressionTests(root: string, config: AssuranceConfig): Promise<RegressionTests> {
  const ts = await loadTypeScript();
  const findings: Finding[] = [];
  const entries = Object.entries(config.regressionTests);
  for (const [defect, where] of entries) {
    const [file, title] = [where.slice(0, where.indexOf(' > ')), where.slice(where.indexOf(' > ') + 3)];
    const text = await readFile(join(root, file!), 'utf8').catch(() => null);
    let state = 'missing' as 'missing' | 'disabled' | 'active';
    if (text !== null) {
      const source = ts.createSourceFile(file!, text, ts.ScriptTarget.Latest, true);
      const visit = (node: TS.Node, off: boolean): void => {
        let disabled = off;
        if (ts.isCallExpression(node)) {
          const words: string[] = [];
          for (let e: TS.Expression = node.expression; ;) {
            if (ts.isPropertyAccessExpression(e)) { words.push(e.name.text); e = e.expression; }
            else if (ts.isCallExpression(e)) e = e.expression;
            else { if (ts.isIdentifier(e)) words.push(e.text); break; }
          }
          const base = words.at(-1);
          if (base === 'it' || base === 'test' || base === 'describe') {
            disabled ||= words.some((w) => DISABLED.has(w));
            const first = node.arguments[0];
            if (first && ts.isStringLiteralLike(first) && first.text.startsWith(title!) && node.arguments.length > 1) state = disabled || state === 'disabled' ? 'disabled' : 'active';
          }
        }
        ts.forEachChild(node, (child) => visit(child, disabled));
      };
      visit(source, false);
    }
    if (state === 'active') continue;
    findings.push({
      id: `regression-test-${state}:${defect}`, rule: `regression-test-${state}`, severity: 'high', object: defect, summary: `The regression test for ${defect} is ${state}`,
      evidence: where, why: 'The defect was real once. Without its test it can return unnoticed.', fix: 'Restore the test, or point regressionTests to its replacement.',
    });
  }
  return { findings, checked: entries.length };
}
