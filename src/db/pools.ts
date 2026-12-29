import pg from 'pg';

/**
 * Connection pools, one per database role. A process only creates the pools it
 * needs: an API server needs `app` and `authz`; the migration CLI needs only
 * `migrator`; provisioning tools need `admin`. `members` (member management),
 * `worker` (job hand-out) and `eraser` (tenant deletion) are optional.
 *
 * Credentials come exclusively from environment variables. Nothing here has a
 * default URL, so a missing variable fails at startup instead of silently
 * connecting with the wrong role.
 */
export type DatabaseRole = 'app' | 'authz' | 'admin' | 'migrator' | 'members' | 'worker' | 'eraser';

export const ROLE_ENV: Readonly<Record<DatabaseRole, string>> = Object.freeze({
  app: 'TENENTIS_APP_DATABASE_URL',
  authz: 'TENENTIS_AUTHZ_DATABASE_URL',
  admin: 'TENENTIS_ADMIN_DATABASE_URL',
  migrator: 'TENENTIS_MIGRATOR_DATABASE_URL',
  members: 'TENENTIS_MEMBERS_DATABASE_URL',
  worker: 'TENENTIS_WORKER_DATABASE_URL',
  eraser: 'TENENTIS_ERASER_DATABASE_URL',
});

export const EXPECTED_DB_USER: Readonly<Record<DatabaseRole, string>> = Object.freeze({
  app: 'tenentis_app',
  authz: 'tenentis_authz',
  admin: 'tenentis_admin',
  migrator: 'tenentis_migrator',
  members: 'tenentis_members',
  worker: 'tenentis_worker',
  eraser: 'tenentis_eraser',
});

export function databaseUrlFromEnv(role: DatabaseRole, env: NodeJS.ProcessEnv = process.env): string {
  const name = ROLE_ENV[role];
  const value = env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

export interface PoolOptions {
  readonly connectionString: string;
  readonly max?: number;
  readonly applicationName?: string;
  /** Longest wait for a free or new connection. Default 5 s. */
  readonly connectTimeoutMs?: number;
  /**
   * Longest wait for one answer from the server. Default 35 s, a little more
   * than the 30 s server-side statement timeout, so it only acts when the
   * network or the server has stalled. No limit for the migrator and the eraser.
   */
  readonly queryTimeoutMs?: number;
  /** Called when an idle pooled connection fails (network drop, server restart). */
  readonly onIdleClientError?: (error: Error) => void;
  /** Called when a new connection cannot be made, or none becomes free in time. The caller still gets the error. */
  readonly onConnectError?: (error: Error) => void;
}

export const CONNECT_TIMEOUT_MS = 5_000;
export const QUERY_TIMEOUT_MS = 35_000;

export function createPool(role: DatabaseRole, options: PoolOptions): pg.Pool {
  const queryTimeoutMs = options.queryTimeoutMs ?? (role === 'migrator' || role === 'eraser' ? undefined : QUERY_TIMEOUT_MS);
  const pool = new pg.Pool({
    connectionString: options.connectionString,
    max: options.max ?? 10,
    application_name: options.applicationName ?? `tenentis-${role}`,
    // Client-side limits. Without them a stalled database keeps every
    // connection busy, and requests of all tenants wait without end.
    connectionTimeoutMillis: options.connectTimeoutMs ?? CONNECT_TIMEOUT_MS,
    ...(queryTimeoutMs === undefined ? {} : { query_timeout: queryTimeoutMs }),
    keepAlive: true,
    // No statement_timeout / idle_in_transaction_session_timeout startup
    // parameters: connection poolers such as PgBouncer reject unknown startup
    // parameters. Timeouts are enforced instead by role defaults set in
    // db/bootstrap (all connection paths) and, for tenant work, transaction-
    // locally by withTenantTransaction.
  });
  // Errors on idle clients must not crash the process; pg removes the client.
  // Report them if the caller asked to (e.g. to a logger).
  pool.on('error', (error) => options.onIdleClientError?.(error));
  // pg-pool drops that protection while a client is checked out. Without a
  // listener, a backend that dies inside a transaction (restart, failover, idle
  // timeout) ends the process. The next query on the client still rejects, so
  // the operation fails and the connection is discarded.
  pool.on('connect', (client) => client.on('error', () => {}));
  const { onConnectError } = options;
  if (onConnectError) {
    const connect = pool.connect.bind(pool) as (...args: unknown[]) => unknown;
    // pool.query() calls connect(callback); everything here calls connect().
    pool.connect = ((callback?: (error: Error | undefined, ...rest: unknown[]) => void) => {
      if (callback) {
        return connect((error: Error | undefined, ...rest: unknown[]) => {
          if (error) onConnectError(error);
          callback(error, ...rest);
        });
      }
      return (connect() as Promise<unknown>).catch((error: Error) => {
        onConnectError(error);
        throw error;
      });
    }) as typeof pool.connect;
  }
  return pool;
}

/**
 * True when the database could not be reached or closed the connection, as
 * opposed to refusing a statement. Only for errors thrown by `pg` calls.
 */
export function isConnectionFailure(error: unknown): boolean {
  if (error instanceof pg.DatabaseError) return /^(08|57P0|53300)/.test(error.code ?? '');
  return error instanceof Error;
}

/**
 * Verifies the pool really connects as the expected role and that the role has
 * no elevated attributes. Call once at startup: it turns a misconfigured
 * connection string (e.g. the migrator URL used for the app) into a hard error.
 */
export async function assertPoolRole(pool: pg.Pool, role: DatabaseRole): Promise<void> {
  const { rows } = await pool.query<{
    current_user: string;
    rolsuper: boolean;
    rolbypassrls: boolean;
    rolcreaterole: boolean;
    rolcreatedb: boolean;
  }>(
    `SELECT current_user, r.rolsuper, r.rolbypassrls, r.rolcreaterole, r.rolcreatedb
       FROM pg_roles r WHERE r.rolname = current_user`,
  );
  const row = rows[0];
  const expected = EXPECTED_DB_USER[role];
  if (!row || row.current_user !== expected) {
    throw new Error(`pool "${role}" must connect as ${expected}, got ${row?.current_user ?? 'unknown'}`);
  }
  if (row.rolsuper || row.rolbypassrls || row.rolcreaterole || row.rolcreatedb) {
    throw new Error(`database role ${expected} has elevated attributes; refusing to start`);
  }
}

/** Rejects when the pool cannot get an answer from the database. For readiness checks. */
export async function pingPool(pool: pg.Pool): Promise<void> {
  await pool.query('SELECT 1');
}

/**
 * Verifies that PostgreSQL itself sees an encrypted connection. The URL check
 * covers the first hop; this also catches a pooler that forwards to the server
 * in plain text over a network. A hop inside the server's own machine (Unix
 * socket or loopback) is accepted.
 */
export async function assertEncryptedSession(pool: pg.Pool, role: DatabaseRole): Promise<void> {
  const { rows } = await pool.query<{ ssl: boolean; local: boolean }>(
    `SELECT s.ssl,
            inet_client_addr() IS NULL OR inet_client_addr() <<= '127.0.0.0/8' OR inet_client_addr() = '::1' AS local
       FROM pg_stat_ssl s WHERE s.pid = pg_backend_pid()`,
  );
  const row = rows[0];
  if (row?.ssl !== true && row?.local !== true) {
    throw new Error(`PostgreSQL reports an unencrypted connection for pool "${role}"; enable TLS between the pooler and the server`);
  }
}
