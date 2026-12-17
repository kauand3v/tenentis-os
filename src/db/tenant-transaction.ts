import type { Pool, PoolClient, QueryResultRow } from 'pg';
import { TenantContextError } from '../errors.ts';
import { assertAuthorizedContext, type AuthorizedTenantContext } from '../tenancy/context.ts';
import { assertTenantSafeStatement, type SqlQuery } from './sql.ts';

/**
 * Database handle that exists only inside a tenant transaction. It accepts
 * only `sql`-tagged queries (always parameterized) and rejects transaction
 * control, session-state changes and DDL.
 */
export interface TenantDb {
  query<R extends QueryResultRow = QueryResultRow>(query: SqlQuery): Promise<R[]>;
  one<R extends QueryResultRow = QueryResultRow>(query: SqlQuery): Promise<R | undefined>;
}

/** What a tenant-scoped handler or module operation receives. */
export interface TenantScope {
  readonly tenantId: string;
  readonly subjectId: string;
  readonly role: AuthorizedTenantContext['role'];
  readonly db: TenantDb;
}

const CONTEXT_SETTING_QUERY =
  "SELECT set_config('tenentis.tenant_id', $1, true) AS tenant_id, " +
  "set_config('tenentis.subject_id', $2, true) AS subject_id";

const LEAK_CHECK_QUERY =
  "SELECT NULLIF(current_setting('tenentis.tenant_id', true), '') AS tenant_id, " +
  "NULLIF(current_setting('tenentis.subject_id', true), '') AS subject_id";

/**
 * Runs `work` inside one explicit transaction whose tenant and subject context
 * are set with transaction-local `set_config(..., true)`.
 *
 * Guarantees:
 *  - `ctx` must come from the membership authorizer (no raw ids accepted).
 *  - Context is set after BEGIN and therefore disappears at COMMIT/ROLLBACK;
 *    nothing persists on the pooled connection.
 *  - Before setting context, the connection is checked for leaked tenant
 *    state (e.g. someone ran a session-level SET). A dirty connection is
 *    destroyed instead of being reused, and the operation fails.
 *  - Any error rolls back. If ROLLBACK itself fails, the connection is
 *    destroyed rather than returned to the pool.
 *  - The TenantDb handle is invalid once the transaction ends.
 */
export async function withTenantTransaction<T>(
  pool: Pool,
  ctx: AuthorizedTenantContext,
  work: (scope: TenantScope) => Promise<T>,
): Promise<T> {
  assertAuthorizedContext(ctx);

  const client = await pool.connect();
  let destroyConnection = false;
  let open = true;

  const db: TenantDb = {
    async query<R extends QueryResultRow>(query: SqlQuery): Promise<R[]> {
      if (!open) throw new TenantContextError('tenant transaction has already ended');
      assertTenantSafeStatement(query);
      const result = await client.query<R>(query.text, query.values as unknown[]);
      return result.rows;
    },
    async one<R extends QueryResultRow>(query: SqlQuery): Promise<R | undefined> {
      const rows = await db.query<R>(query);
      if (rows.length > 1) throw new Error('expected at most one row');
      return rows[0];
    },
  };

  try {
    await client.query('BEGIN');
    await assertCleanConnection(client);
    const set = await client.query<{ tenant_id: string; subject_id: string }>(CONTEXT_SETTING_QUERY, [
      ctx.tenantId,
      ctx.subjectId,
    ]);
    if (set.rows[0]?.tenant_id !== ctx.tenantId || set.rows[0]?.subject_id !== ctx.subjectId) {
      throw new TenantContextError('failed to establish tenant context');
    }

    const result = await work(Object.freeze({ tenantId: ctx.tenantId, subjectId: ctx.subjectId, role: ctx.role, db }));
    open = false;
    await client.query('COMMIT');
    return result;
  } catch (error) {
    open = false;
    if (error instanceof LeakedContextError) destroyConnection = true;
    try {
      await client.query('ROLLBACK');
    } catch {
      destroyConnection = true;
    }
    throw error;
  } finally {
    open = false;
    // release(true) destroys the connection instead of returning it to the pool.
    client.release(destroyConnection);
  }
}

class LeakedContextError extends TenantContextError {}

async function assertCleanConnection(client: PoolClient): Promise<void> {
  const leak = await client.query<{ tenant_id: string | null; subject_id: string | null }>(LEAK_CHECK_QUERY);
  const row = leak.rows[0];
  if (row?.tenant_id != null || row?.subject_id != null) {
    throw new LeakedContextError('pooled connection carried tenant context from a previous use; connection discarded');
  }
}
