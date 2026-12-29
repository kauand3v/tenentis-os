import pg, { type Pool, type PoolClient, type QueryResultRow } from 'pg';
import { AuthorizationError, DatabaseUnavailableError, TenantContextError, TenentisError, TransactionRefusedError } from '../errors.ts';
import { isMembershipRole, roleRank } from '../identity/roles.ts';
import { SPAN_KIND, traced, type Tracing } from '../observability/tracing.ts';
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

const contexts = new WeakMap<TenantScope, AuthorizedTenantContext>();

/** @internal The authorized context a running tenant transaction belongs to. */
export function contextOf(scope: TenantScope): AuthorizedTenantContext {
  const ctx = contexts.get(scope);
  if (!ctx) throw new TenantContextError('the scope does not belong to a tenant transaction');
  return ctx;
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

// Runs with the tenant context set, so RLS shows only this tenant and subject.
const CURRENT_ACCESS_QUERY =
  "SELECT m.role FROM tenentis.memberships m " +
  "JOIN tenentis.tenants t ON t.id = m.tenant_id AND t.status = 'active' " +
  "JOIN tenentis.subjects s ON s.id = m.subject_id AND s.status = 'active' " +
  "WHERE m.tenant_id = $1 AND m.subject_id = $2 AND m.status = 'active'";

// Deadlock, serialization failure, lock timeout, statement timeout: PostgreSQL answered, and rolled back.
const RETRYABLE = new Set(['40P01', '40001', '55P03', '57014']);

export interface TenantTransactionOptions {
  readonly tracing?: Tracing;
}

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
 *  - Access is checked again as the first step of the transaction. The caller
 *    was authorized earlier, on another connection, and may have waited for
 *    this one since. A membership, tenant or subject deactivated in between is
 *    refused, and so is a role that was lowered. A change committed later than
 *    this check does not stop the transaction that is already running.
 *  - Any error rolls back. If ROLLBACK itself fails, the connection is
 *    destroyed rather than returned to the pool.
 *  - It never retries. DatabaseUnavailableError means that `work` never started,
 *    and TransactionRefusedError that PostgreSQL rolled it back because of a
 *    deadlock or a timeout, so a retry is safe after both. After any other lost connection the caller must not
 *    assume either outcome: the connection may have died during COMMIT.
 *  - It resolves only if PostgreSQL really committed.
 *  - The TenantDb handle is invalid once the transaction ends.
 */
export async function withTenantTransaction<T>(
  pool: Pool,
  ctx: AuthorizedTenantContext,
  work: (scope: TenantScope) => Promise<T>,
  options: TenantTransactionOptions = {},
): Promise<T> {
  assertAuthorizedContext(ctx);
  return traced(options.tracing, 'tenentis.tenant_transaction', { kind: SPAN_KIND.client, attributes: { 'db.system.name': 'postgresql' } }, () =>
    runTenantTransaction(pool, ctx, work, options),
  );
}

async function runTenantTransaction<T>(
  pool: Pool,
  ctx: AuthorizedTenantContext,
  work: (scope: TenantScope) => Promise<T>,
  { tracing }: TenantTransactionOptions,
): Promise<T> {
  const client = await pool.connect().catch((error: unknown) => {
    throw new DatabaseUnavailableError(error);
  });
  let started = false;
  let destroyConnection = false;
  let open = true;

  // One statement at a time, in the order of the calls. The driver used to queue
  // them itself; it has deprecated that and pg 9 will refuse.
  let last: Promise<unknown> = Promise.resolve();
  const inTurn = <R>(run: () => Promise<R>): Promise<R> => {
    const turn = last.then(run);
    last = turn.catch(() => {});
    return turn;
  };

  const db: TenantDb = {
    async query<R extends QueryResultRow>(query: SqlQuery): Promise<R[]> {
      if (!open) throw new TenantContextError('tenant transaction has already ended');
      assertTenantSafeStatement(query);
      // The verb only: SQL text names no values here, but it would be noise in every trace.
      const verb = /^\s*([a-z]+)/i.exec(query.text)?.[1]?.toUpperCase() ?? 'QUERY';
      const result = await inTurn(() => traced(tracing, verb, { kind: SPAN_KIND.client, attributes: { 'db.system.name': 'postgresql', 'db.operation.name': verb } }, () =>
        client.query<R>(query.text, query.values as unknown[]),
      ));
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
    const access = await client.query<{ role: string }>(CURRENT_ACCESS_QUERY, [ctx.tenantId, ctx.subjectId]);
    const role = access.rows[0]?.role;
    if (!isMembershipRole(role) || roleRank(role) < roleRank(ctx.role)) {
      throw new AuthorizationError('membership changed since authorization');
    }

    started = true;
    const scope: TenantScope = Object.freeze({ tenantId: ctx.tenantId, subjectId: ctx.subjectId, role: ctx.role, db });
    contexts.set(scope, ctx);
    const result = await work(scope);
    open = false;
    // After a failed statement PostgreSQL answers COMMIT with ROLLBACK and no
    // error. If `work` caught that failure, its result must not look saved.
    await last; // a statement nobody awaited still belongs to this transaction
    const end = await client.query('COMMIT');
    if (end.command !== 'COMMIT') {
      throw new Error('tenant transaction was rolled back: a statement failed and its error was ignored');
    }
    return result;
  } catch (error) {
    open = false;
    await last;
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
    if (error instanceof pg.DatabaseError && RETRYABLE.has(error.code ?? '')) throw new TransactionRefusedError(error);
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
