import pg from 'pg';

/**
 * Connection pools, one per database role. A process only creates the pools it
 * needs: an API server needs `app` and `authz`; the migration CLI needs only
 * `migrator`; provisioning tools need `admin`.
 *
 * Credentials come exclusively from environment variables. Nothing here has a
 * default URL, so a missing variable fails at startup instead of silently
 * connecting with the wrong role.
 */
export type DatabaseRole = 'app' | 'authz' | 'admin' | 'migrator';

export const ROLE_ENV: Readonly<Record<DatabaseRole, string>> = Object.freeze({
  app: 'TENENTIS_APP_DATABASE_URL',
  authz: 'TENENTIS_AUTHZ_DATABASE_URL',
  admin: 'TENENTIS_ADMIN_DATABASE_URL',
  migrator: 'TENENTIS_MIGRATOR_DATABASE_URL',
});

export const EXPECTED_DB_USER: Readonly<Record<DatabaseRole, string>> = Object.freeze({
  app: 'tenentis_app',
  authz: 'tenentis_authz',
  admin: 'tenentis_admin',
  migrator: 'tenentis_migrator',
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
  /** Called when an idle pooled connection fails (network drop, server restart). */
  readonly onIdleClientError?: (error: Error) => void;
}

export function createPool(role: DatabaseRole, options: PoolOptions): pg.Pool {
  const pool = new pg.Pool({
    connectionString: options.connectionString,
    max: options.max ?? 10,
    application_name: options.applicationName ?? `tenentis-${role}`,
    // No statement_timeout / idle_in_transaction_session_timeout startup
    // parameters: connection poolers such as PgBouncer reject unknown startup
    // parameters. Timeouts are enforced instead by role defaults set in
    // db/bootstrap (all connection paths) and, for tenant work, transaction-
    // locally by withTenantTransaction.
  });
  // Errors on idle clients must not crash the process; pg removes the client.
  // Report them if the caller asked to (e.g. to a logger).
  pool.on('error', (error) => options.onIdleClientError?.(error));
  return pool;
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
