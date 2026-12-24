/**
 * Decides whether a policy expression, as printed by pg_get_expr, provably
 * restricts rows to the current tenant.
 *
 * It understands AND, OR and parentheses and recognises one shape of
 * restriction: `<tenant column> = <tenant context expression>`. Everything else
 * is "unproven". That direction is deliberate: a safe but unusual policy is
 * reported for review, and an unsafe one is never called safe.
 */
export type ExpressionVerdict = 'bound' | 'always-true' | 'always-false' | 'unproven';

/** Splits at top-level occurrences of `word`, ignoring quotes and parentheses. */
function splitTopLevel(text: string, word: 'AND' | 'OR'): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  let i = 0;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === "'" || ch === '"') {
      i = endOfQuoted(text, i);
      continue;
    }
    if (ch === '(' || ch === '[') depth += 1;
    else if (ch === ')' || ch === ']') depth -= 1;
    else if (
      depth === 0 &&
      text.slice(i, i + word.length).toUpperCase() === word &&
      !/[\w$]/.test(text[i - 1] ?? ' ') &&
      !/[\w$]/.test(text[i + word.length] ?? ' ')
    ) {
      parts.push(text.slice(start, i));
      i += word.length;
      start = i;
      continue;
    }
    i += 1;
  }
  parts.push(text.slice(start));
  return parts.map((p) => p.trim());
}

function endOfQuoted(text: string, open: number): number {
  const quote = text[open]!;
  let i = open + 1;
  while (i < text.length) {
    if (text[i] === quote) {
      if (text[i + 1] !== quote) return i + 1;
      i += 1;
    }
    i += 1;
  }
  return i;
}

function stripOuterParens(text: string): string {
  let t = text.trim();
  while (t.startsWith('(')) {
    let depth = 0;
    let i = 0;
    while (i < t.length) {
      if (t[i] === "'" || t[i] === '"') {
        i = endOfQuoted(t, i);
        continue;
      }
      if (t[i] === '(') depth += 1;
      if (t[i] === ')') depth -= 1;
      if (depth === 0) break;
      i += 1;
    }
    if (i !== t.length - 1) break;
    t = t.slice(1, -1).trim();
  }
  return t;
}

/** Canonical form for comparison: no outer parentheses, collapsed blanks, `(SELECT x AS y)` reduced to `x`. */
function canonical(text: string): string {
  const t = stripOuterParens(text).replace(/\s+/g, ' ');
  const scalar = /^SELECT (.+?)(?: AS (?:"[^"]+"|\w+))?$/i.exec(t);
  if (scalar && !/\b(FROM|WHERE|UNION|LIMIT|OFFSET|HAVING|EXCEPT|INTERSECT)\b/i.test(scalar[1]!)) return stripOuterParens(scalar[1]!);
  return t;
}

/** The two sides of a comparison whose only top-level operator is `=`. */
function equalitySides(text: string): [string, string] | null {
  let depth = 0;
  let at = -1;
  let i = 0;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === "'" || ch === '"') {
      i = endOfQuoted(text, i);
      continue;
    }
    if (ch === '(' || ch === '[') depth += 1;
    else if (ch === ')' || ch === ']') depth -= 1;
    else if (depth === 0 && /[=<>!~+*/%|&^#@?-]/.test(ch)) {
      if (ch !== '=' || at >= 0 || /[=<>!~+*/%|&^#@?-]/.test(text[i + 1] ?? '')) return null;
      at = i;
    }
    i += 1;
  }
  return at < 0 ? null : [text.slice(0, at), text.slice(at + 1)];
}

export function classifyExpression(
  expression: string | null,
  tenantColumn: string,
  contextExpressions: readonly string[],
): ExpressionVerdict {
  if (expression === null) return 'unproven';
  const text = stripOuterParens(expression);
  if (/^true$/i.test(text)) return 'always-true';
  if (/^false$/i.test(text)) return 'always-false';

  const branches = splitTopLevel(text, 'OR');
  if (branches.length > 1) {
    const verdicts = branches.map((b) => classifyExpression(b, tenantColumn, contextExpressions));
    if (verdicts.includes('always-true')) return 'always-true';
    if (verdicts.includes('unproven')) return 'unproven';
    return verdicts.includes('bound') ? 'bound' : 'always-false';
  }

  // BETWEEN x AND y and CASE ... END would be split in the wrong place.
  if (/\b(BETWEEN|CASE)\b/i.test(text)) return 'unproven';
  const conjuncts = splitTopLevel(text, 'AND');
  if (conjuncts.length > 1) {
    const verdicts = conjuncts.map((c) => classifyExpression(c, tenantColumn, contextExpressions));
    if (verdicts.includes('always-false')) return 'always-false';
    if (verdicts.includes('bound')) return 'bound';
    return verdicts.every((v) => v === 'always-true') ? 'always-true' : 'unproven';
  }

  const sides = equalitySides(text);
  if (!sides) return 'unproven';
  const [left, right] = [canonical(sides[0]), canonical(sides[1])];
  const contexts = new Set(contextExpressions.map(canonical));
  const columns = new Set([tenantColumn, `"${tenantColumn}"`]);
  return (columns.has(left) && contexts.has(right)) || (columns.has(right) && contexts.has(left)) ? 'bound' : 'unproven';
}
