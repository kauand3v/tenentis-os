import { relative, sep } from 'node:path';
import type * as TS from 'typescript';
import type { AssuranceConfig } from './config.ts';
import type { Finding } from './policy-analyzer.ts';

/**
 * Tenant context auditor, static half. Reads TypeScript sources with the type
 * checker and reports code that reaches the database outside a tenant
 * transaction, or that lets work continue after the transaction ended.
 *
 * It follows types, not names, so a renamed pool is still a pool. It does not
 * follow values through `any`, and it cannot see SQL sent by other languages
 * or by libraries.
 */
export interface SourceAudit {
  readonly findings: Finding[];
  readonly filesChecked: number;
  /** Places where tenant work starts, as file:line and the call. */
  readonly entryPoints: string[];
}

const DATABASE_TYPES = new Set(['Pool', 'PoolClient', 'Client', 'ClientBase']);
const SCOPE_TYPES = new Set(['TenantScope', 'TenantDb']);
const LATER = new Set(['setTimeout', 'setInterval', 'setImmediate', 'queueMicrotask', 'nextTick']);
const ENTRY_POINTS = new Set(['withTenantTransaction', 'execute', 'run']);
const ENTRY_OWNERS = new Set(['TenantBoundary', 'TenantJobRunner']);
const TENANT_HEADER = /^x-(tenant|org|organization|account|workspace)([-_].*)?$/i;

export async function auditSource(root: string, config: AssuranceConfig): Promise<SourceAudit> {
  let ts: typeof TS;
  try {
    ts = ((await import('typescript')) as unknown as { default: typeof TS }).default;
  } catch {
    throw new Error('the source audit needs the "typescript" development dependency (pnpm install)');
  }
  const configPath = ts.findConfigFile(root, ts.sys.fileExists);
  if (!configPath) throw new Error(`no tsconfig.json found from ${root}`);
  const parsed = ts.parseJsonConfigFileContent(ts.readConfigFile(configPath, ts.sys.readFile).config, ts.sys, root);
  const name = (file: string): string => relative(root, file).split(sep).join('/');
  const included = (file: string): boolean => config.source.include.some((dir) => name(file).startsWith(`${dir}/`));
  const program = ts.createProgram(parsed.fileNames.filter(included), { ...parsed.options, noEmit: true });
  const checker = program.getTypeChecker();

  const findings: Finding[] = [];
  const entryPoints: string[] = [];
  const files = program.getSourceFiles().filter((f) => !f.isDeclarationFile && included(f.fileName));
  const counts = new Map<string, number>();

  const typeNames = (node: TS.Node): string[] => {
    const type = checker.getTypeAtLocation(node);
    const parts = type.isUnionOrIntersection() ? type.types : [type];
    return parts.flatMap((t) => [t.aliasSymbol?.name, t.symbol?.name].filter((n): n is string => Boolean(n)));
  };
  const isDatabase = (node: TS.Node): boolean => {
    const type = checker.getTypeAtLocation(node);
    const parts = type.isUnionOrIntersection() ? type.types : [type];
    return parts.some((t) => DATABASE_TYPES.has(t.symbol?.name ?? '') && (t.symbol?.declarations ?? []).some((d) => /[\\/](@types[\\/]pg|pg)[\\/]/.test(d.getSourceFile().fileName)));
  };
  const isScope = (node: TS.Node): boolean => typeNames(node).some((n) => SCOPE_TYPES.has(n));

  // `new Promise((resolve) => setTimeout(resolve, 10))` only delays; the promise itself must be awaited.
  const insidePromiseExecutor = (node: TS.CallExpression): boolean => {
    const callback = node.arguments[0];
    const executor = ts.findAncestor(node, (n): n is TS.ArrowFunction => ts.isArrowFunction(n));
    const resolve = executor?.parameters[0]?.name;
    return Boolean(
      callback && ts.isIdentifier(callback) && resolve && ts.isIdentifier(resolve) && resolve.text === callback.text &&
        ts.isNewExpression(executor!.parent) && executor!.parent.expression.getText() === 'Promise',
    );
  };

  for (const file of files) {
    const path = name(file.fileName);
    const trusted = path in config.source.trusted;
    const report = (node: TS.Node, rule: string, severity: Finding['severity'], summary: string, why: string, fix: string): void => {
      const line = file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1;
      // Line numbers move; the running number per rule and file keeps ids stable enough to accept.
      const n = (counts.get(`${rule}:${path}`) ?? 0) + 1;
      counts.set(`${rule}:${path}`, n);
      findings.push({ id: `${rule}:${path}:${n}`, rule, severity, object: `${path}:${line}`, summary, evidence: node.getText(file).replace(/\s+/g, ' ').slice(0, 140), why, fix });
    };

    // The name it was declared with, so `import { x as y }` does not hide a call.
    const originalName = (id: TS.Identifier): string => {
      const symbol = checker.getSymbolAtLocation(id);
      if (!symbol || !(symbol.flags & ts.SymbolFlags.Alias)) return id.text;
      const target = checker.getAliasedSymbol(symbol);
      return target.declarations?.length ? target.name : id.text;
    };

    const visit = (node: TS.Node, insideTenantWork: boolean): void => {
      let inside = insideTenantWork;
      if (ts.isFunctionLike(node) && node.parameters.some((p) => isScope(p.name))) inside = true;

      if (ts.isNewExpression(node) && !trusted && isDatabase(node)) {
        report(node, 'raw-connection', 'high', 'Opens its own database connection', 'Queries on it run without a verified tenant context.', 'Take a TenantScope instead, or list the file under source.trusted with a reason.');
      }
      if (ts.isCallExpression(node)) {
        const callee = node.expression;
        const method = ts.isPropertyAccessExpression(callee) ? callee.name.text : ts.isIdentifier(callee) ? originalName(callee) : '';
        if (ts.isPropertyAccessExpression(callee) && (method === 'query' || method === 'connect') && !trusted && isDatabase(callee.expression)) {
          report(node, 'raw-query', 'high', 'Uses a pool or client directly', 'The query runs outside withTenantTransaction, so it has no tenant context or somebody set it by hand.', 'Use scope.db inside withTenantTransaction, or list the file under source.trusted with a reason.');
        }
        if (method === 'issueAuthorizedContext' && !trusted) {
          report(node, 'context-forged', 'critical', 'Creates an authorized tenant context itself', 'Only the membership authorizer may do this, after checking the membership.', 'Call MembershipAuthorizer.authorize.');
        }
        if (method === 'createTrustedPrincipal' && !trusted) {
          report(node, 'principal-forged', 'high', 'Creates a trusted principal itself', 'Only an authentication adapter that verified credentials may do this.', 'Implement PrincipalVerifier, or list the adapter under source.trusted with a reason.');
        }
        if (method === 'createVerifiedSubject' && !trusted) {
          report(node, 'subject-forged', 'high', 'Names a verified subject itself', 'Only code that checked a signed source, such as a job envelope, may do this.', 'Use TenantJobRunner, or MembershipAuthorizer.authorize with a verified principal.');
        }
        if (inside && LATER.has(method) && !insidePromiseExecutor(node)) {
          report(node, 'work-after-transaction', 'high', `Schedules work with ${method} inside tenant work`, 'The callback can run after the transaction, and its tenant context, have ended.', 'Await the work, or hand it over with sealTenantJob.');
        }
        const owner = ts.isPropertyAccessExpression(callee) ? typeNames(callee.expression) : [];
        if (ENTRY_POINTS.has(method) && (method === 'withTenantTransaction' || owner.some((o) => ENTRY_OWNERS.has(o)))) {
          entryPoints.push(`${path}:${file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1} ${callee.getText(file)}`);
        }
      }
      if (ts.isExpressionStatement(node)) {
        const call = ts.isVoidExpression(node.expression) ? node.expression.expression : node.expression;
        if (ts.isCallExpression(call) && typeNames(call).includes('Promise')) {
          const receiver = ts.isPropertyAccessExpression(call.expression) ? [call.expression.expression] : [];
          if ([...receiver, ...call.arguments].some(isScope)) {
            report(node, 'unawaited-tenant-work', 'high', 'Starts tenant work without awaiting it', 'The transaction can commit first, so the work fails or its error is lost.', 'Await the call.');
          }
        }
      }
      if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken && !trusted && isScope(node.right)) {
        report(node, 'scope-stored', 'medium', 'Stores a tenant scope in an existing variable', 'It can be used after its transaction, or by a request of another tenant.', 'Pass the scope as an argument.');
      }
      if (ts.isStringLiteralLike(node) && TENANT_HEADER.test(node.text) && ts.isElementAccessExpression(node.parent)) {
        report(node.parent, 'tenant-from-header', 'critical', 'Reads the tenant from a request header', 'The client controls headers.', 'Take the tenant from the route as a selector and authorize it.');
      }
      ts.forEachChild(node, (child) => visit(child, inside));
    };
    visit(file, false);
  }
  for (const path of Object.keys(config.source.trusted)) {
    if (files.some((f) => name(f.fileName) === path)) continue;
    findings.push({
      id: `stale-trust:${path}`, rule: 'stale-trust', severity: 'low', object: path, summary: 'A trusted file no longer exists', evidence: config.source.trusted[path]!,
      why: 'A new file with this name would be trusted without review.', fix: 'Remove it from source.trusted.',
    });
  }
  return { findings, filesChecked: files.length, entryPoints };
}
