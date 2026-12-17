/**
 * Parameterized SQL construction.
 *
 * `sql` is a tagged template: every interpolated value becomes a bind
 * parameter ($1, $2, ...). There is no API that splices a runtime string into
 * SQL text, so callers cannot build queries by concatenation. Fragments created
 * with `sql` can be nested; their parameters are renumbered.
 *
 *   const q = sql`SELECT id FROM tenentis.contacts WHERE email = ${email}`;
 *   // q.text   === 'SELECT id FROM tenentis.contacts WHERE email = $1'
 *   // q.values === [email]
 */

export interface SqlQuery {
  readonly text: string;
  readonly values: readonly unknown[];
}

interface RawFragment {
  readonly strings: readonly string[];
  readonly params: readonly unknown[];
}

// Only objects produced by `sql` are registered here, so a plain
// `{ text, values }` object literal is never accepted as a query.
const fragments = new WeakMap<object, RawFragment>();

export function isSqlQuery(value: unknown): value is SqlQuery {
  return typeof value === 'object' && value !== null && fragments.has(value);
}

export function sql(strings: TemplateStringsArray, ...params: unknown[]): SqlQuery {
  const outStrings: string[] = [strings[0] ?? ''];
  const outParams: unknown[] = [];
  const appendToLast = (s: string): void => {
    outStrings[outStrings.length - 1] += s;
  };

  params.forEach((param, i) => {
    const next = strings[i + 1] ?? '';
    if (isSqlQuery(param)) {
      const inner = fragments.get(param)!;
      appendToLast(inner.strings[0] ?? '');
      for (let j = 0; j < inner.params.length; j++) {
        outParams.push(inner.params[j]);
        outStrings.push(inner.strings[j + 1] ?? '');
      }
      appendToLast(next);
    } else {
      outParams.push(param);
      outStrings.push(next);
    }
  });

  let text = outStrings[0] ?? '';
  for (let i = 0; i < outParams.length; i++) {
    text += `$${i + 1}${outStrings[i + 1] ?? ''}`;
  }

  const query: SqlQuery = Object.freeze({ text, values: Object.freeze([...outParams]) });
  fragments.set(query, { strings: outStrings, params: outParams });
  return query;
}

/** Joins fragments with a separator fragment, e.g. sql`, ` or sql` AND `. */
export function joinSql(parts: readonly SqlQuery[], separator: SqlQuery): SqlQuery {
  if (parts.length === 0) return sql``;
  let acc = parts[0]!;
  for (const part of parts.slice(1)) acc = sql`${acc}${separator}${part}`;
  return acc;
}

/**
 * Statements a tenant-scoped caller must never run inside a tenant
 * transaction: they could end the transaction (dropping the RLS context
 * mid-flow), change session state that outlives the transaction, switch
 * roles, or change the schema.
 */
const FORBIDDEN_LEADING_KEYWORDS = new Set([
  'BEGIN', 'START', 'COMMIT', 'END', 'ROLLBACK', 'ABORT', 'SAVEPOINT', 'RELEASE', 'PREPARE',
  'EXECUTE', 'DEALLOCATE', 'SET', 'RESET', 'DISCARD', 'LISTEN', 'UNLISTEN', 'NOTIFY', 'LOAD',
  'COPY', 'DO', 'CALL', 'CREATE', 'ALTER', 'DROP', 'GRANT', 'REVOKE', 'TRUNCATE', 'VACUUM',
  'ANALYZE', 'CLUSTER', 'REINDEX', 'LOCK', 'SECURITY', 'COMMENT', 'IMPORT', 'REFRESH',
]);

export function assertTenantSafeStatement(query: SqlQuery): void {
  if (!isSqlQuery(query)) {
    throw new TypeError('queries must be built with the sql`` tagged template');
  }
  const stripped = query.text.replace(/^(?:\s+|--[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/)+/, '');
  const keyword = /^[A-Za-z]+/.exec(stripped)?.[0]?.toUpperCase();
  if (!keyword || FORBIDDEN_LEADING_KEYWORDS.has(keyword)) {
    throw new Error(`statement "${keyword ?? '?'}" is not allowed inside a tenant transaction`);
  }
  if (/set_config|tenentis\.(tenant_id|subject_id)/i.test(query.text)) {
    // Only withTenantTransaction may establish tenant context.
    throw new Error('tenant context may not be changed inside a tenant transaction');
  }
  if (query.text.includes(';')) {
    // Bind parameters never become SQL text, so a ';' in the text means the
    // author wrote a multi-statement string. Reject it explicitly.
    throw new Error('multiple statements are not allowed inside a tenant transaction');
  }
}
