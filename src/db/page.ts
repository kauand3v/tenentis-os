import { ValidationError } from '../errors.ts';
import { isUuid } from '../tenancy/context.ts';
import { hasUnstorableText } from '../text.ts';
import { joinSql, sql, type SqlQuery } from './sql.ts';
import type { TenantScope } from './tenant-transaction.ts';

/**
 * Lists in pages by position ("keyset"), not by number of rows to skip. The cost
 * of a page does not grow with its distance from the start, and rows added or
 * removed meanwhile cause neither duplicates nor gaps.
 *
 * A cursor names the last row of a page. It is encoded, not signed: whoever
 * changes one only moves their own position, because its values are bind
 * parameters and row-level security limits what the query can see.
 */
export interface Page<T> {
  readonly data: T[];
  /** Pass it as `cursor` for the next page. Null on the last one. */
  readonly nextCursor: string | null;
}

export interface PageRequest {
  readonly limit?: number;
  readonly cursor?: string | undefined;
}

export interface PageQuery {
  /** Name of the order. A cursor is only valid for the order it was made with. */
  readonly sort: string;
  readonly direction: 'asc' | 'desc';
  readonly columns: SqlQuery;
  readonly from: SqlQuery;
  readonly where?: readonly SqlQuery[];
  /** Column the list is ordered by. It must not be NULL. `id` breaks ties. */
  readonly key: SqlQuery;
  readonly keyType: 'text' | 'timestamp';
  readonly id: SqlQuery;
}

const TIMESTAMP = /^\d{4,6}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d{1,6})?[+-]\d{2}(:\d{2}){0,2}$/;

export async function readPage<R extends object>(scope: TenantScope, query: PageQuery, request: PageRequest, bounds: { readonly fallback: number; readonly max: number }): Promise<Page<R>> {
  const limit = Math.min(Math.max(1, Math.trunc(request.limit ?? bounds.fallback)), bounds.max);
  const conditions = [...(query.where ?? [])];
  if (request.cursor !== undefined) {
    const { value, id } = decodeCursor(request.cursor, query);
    const position = query.keyType === 'timestamp' ? sql`(${value}::timestamptz, ${id}::uuid)` : sql`(${value}, ${id}::uuid)`;
    conditions.push(query.direction === 'asc' ? sql`(${query.key}, ${query.id}) > ${position}` : sql`(${query.key}, ${query.id}) < ${position}`);
  }
  const where = conditions.length > 0 ? sql`WHERE ${joinSql(conditions, sql` AND `)}` : sql``;
  const order = query.direction === 'asc' ? sql`${query.key}, ${query.id}` : sql`${query.key} DESC, ${query.id} DESC`;
  // As text: a JavaScript Date would lose the microseconds, and with them rows.
  const rows = await scope.db.query<R & { page_key?: string; page_id?: string }>(sql`
    SELECT ${query.columns}, ${query.key}::text AS page_key, ${query.id} AS page_id
      FROM ${query.from} ${where} ORDER BY ${order} LIMIT ${limit + 1}`).catch((error: unknown) => {
    // Looks like a timestamp and is none, such as the 99th of a month.
    if (request.cursor !== undefined && /^2200[78]$/.test((error as { code?: string }).code ?? '')) throw new ValidationError(['cursor is invalid']);
    throw error;
  });
  const data = rows.slice(0, limit);
  const last = data.at(-1);
  const nextCursor = rows.length > limit && last ? encodeCursor(query.sort, last.page_key!, last.page_id!) : null;
  for (const row of data) {
    delete row.page_key;
    delete row.page_id;
  }
  return { data, nextCursor };
}

const encodeCursor = (sort: string, value: string, id: string): string => Buffer.from(JSON.stringify([sort, value, id])).toString('base64url');

function decodeCursor(cursor: string, query: PageQuery): { value: string; id: string } {
  let parts: unknown;
  try {
    parts = JSON.parse(Buffer.from(cursor, 'base64url').toString());
  } catch {
    parts = null;
  }
  if (!Array.isArray(parts) || parts.length !== 3) throw new ValidationError(['cursor is invalid']);
  const [sort, value, id] = parts as unknown[];
  if (sort !== query.sort) throw new ValidationError(['the cursor belongs to a list in another order']);
  if (typeof value !== 'string' || !isUuid(id) || hasUnstorableText(value) || (query.keyType === 'timestamp' && !TIMESTAMP.test(value))) {
    throw new ValidationError(['cursor is invalid']);
  }
  return { value, id };
}
