import type { Pool, PoolClient, QueryResultRow } from 'pg';
import { DatabaseUnavailableError, TenantContextError, TenentisError } from '../errors.ts';
import { assertAuthorizedContext, type AuthorizedTenantContext } from '../tenancy/context.ts';
import { isConnectionFailure } from './pools.ts';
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

/** Upper bounds for one tenant transaction, applied transaction-locally (pooler safe). */
export const TENANT_STATEMENT_TIMEOUT = '30s';
export const TENANT_IDLE_IN_TRANSACTION_TIMEOUT = '30s';

const CONTEXT_SETTING_QUERY =
  "SELECT set_config('tenentis.tenant_id', $1, true) AS tenant_id, " +
  "set_config('tenentis.subject_id', $2, true) AS subject_id, " +
  "set_config('statement_timeout', $3, true) AS statement_timeout, " +
  "set_config('idle_in_transaction_session_timeout', $4, true) AS idle_timeout";

// Session-level (is_local = false) on purpose: it overwrites leaked
// session-level values. Empty string reads as "no context" (fail closed).
const SCRUB_SESSION_CONTEXT_QUERY =
  "SELECT set_config('tenentis.tenant_id', '', false), set_config('tenentis.subject_id', '', false)"; // lint-allow: scrubs leaked session state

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
 *    state (e.g. someone ran a session-level SET). On a dirty connection the
 *    operation fails, the leaked values are scrubbed on the server connection
 *    (so a transaction-mode pooler does not hand them to the next client), and
 *    the client connection is destroyed instead of being reused.
 *  - Any error rolls back. If ROLLBACK itself fails, the connection is
 *    destroyed rather than returned to the pool.
 *  - It never retries. DatabaseUnavailableError means that `work` never started,
 *    so a retry is safe. After any other lost connection the caller must not
 *    assume either outcome: the connection may have died during COMMIT.
 *  - It resolves only if PostgreSQL really committed.
 *  - The TenantDb handle is invalid once the transaction ends.
 */
export async function withTenantTransaction<T>(
  pool: Pool,
  ctx: AuthorizedTenantContext,
  work: (scope: TenantScope) => Promise<T>,
): Promise<T> {
  assertAuthorizedContext(ctx);

  const client = await pool.connect().catch((error: unknown) => {
    throw new DatabaseUnavailableError(error);
  });
  let started = false;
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
      TENANT_STATEMENT_TIMEOUT,
      TENANT_IDLE_IN_TRANSACTION_TIMEOUT,
    ]);
    if (set.rows[0]?.tenant_id !== ctx.tenantId || set.rows[0]?.subject_id !== ctx.subjectId) {
      throw new TenantContextError('failed to establish tenant context');
    }

    started = true;
    const result = await work(Object.freeze({ tenantId: ctx.tenantId, subjectId: ctx.subjectId, role: ctx.role, db }));
    open = false;
    // After a failed statement PostgreSQL answers COMMIT with ROLLBACK and no
    // error. If `work` caught that failure, its result must not look saved.
    const end = await client.query('COMMIT');
    if (end.command !== 'COMMIT') {
      throw new Error('tenant transaction was rolled back: a statement failed and its error was ignored');
    }
    return result;
  } catch (error) {
    open = false;
    let ended = false;
    if (error instanceof LeakedContextError) {
      destroyConnection = true;
      // Behind a transaction-mode pooler (PgBouncer) destroying our client
      // does NOT close the server connection: the leaked session state would
      // be handed to the next client, which would fail closed again and again.
      // So scrub the session-level values on THIS server connection (we are
      // still inside its transaction) and COMMIT so the scrub persists. No
      // tenant work has run in this transaction. The operation still fails.
      try {
        await client.query(SCRUB_SESSION_CONTEXT_QUERY);
        await client.query('COMMIT');
        ended = true;
      } catch {
        // fall through to ROLLBACK; the connection is destroyed regardless
      }
    }
    if (!ended) {
      try {
        await client.query('ROLLBACK');
      } catch {
        destroyConnection = true;
      }
    }
    if (!started && !(error instanceof TenentisError) && isConnectionFailure(error)) throw new DatabaseUnavailableError(error);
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
