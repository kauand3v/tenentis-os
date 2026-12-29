import pg from 'pg';
import { EXPECTED_DB_USER, CONNECT_TIMEOUT_MS } from './pools.ts';
import { migrationStatus } from './migrate.ts';

/**
 * Operational checks of one database, for an operator, a deployment job, or
 * after a restore. Reads catalogs and statistics only, as tenentis_migrator.
 *
 * "incomplete" means that the check could not see what it needs. It is never
 * reported as a pass. Isolation itself is checked by `pnpm assurance`.
 */
export interface DatabaseCheck {
  readonly name: string;
  readonly status: 'pass' | 'fail' | 'incomplete';
  readonly detail: string;
}

const RUNTIME_ROLES = Object.values(EXPECTED_DB_USER).filter((r) => r !== 'tenentis_migrator');
/** PostgreSQL stops accepting writes at about 2.1 billion. */
const MAX_TRANSACTION_AGE = 1_000_000_000;

export async function checkDatabase(migratorUrl: string, dir?: string): Promise<DatabaseCheck[]> {
  const client = new pg.Client({ connectionString: migratorUrl, application_name: 'tenentis-check', connectionTimeoutMillis: CONNECT_TIMEOUT_MS, query_timeout: 30_000 });
  await client.connect();
  const checks: DatabaseCheck[] = [];
  const run = async (name: string, check: () => Promise<readonly [DatabaseCheck['status'], string]>): Promise<void> => {
    try {
      const [status, detail] = await check();
      checks.push({ name, status, detail });
    } catch (error) {
      checks.push({ name, status: 'incomplete', detail: `could not be checked: ${(error as Error).message}` });
    }
  };
  const list = async (query: string, params: unknown[] = []): Promise<string[]> => (await client.query<{ name: string }>(query, params)).rows.map((r) => r.name);
  const none = (found: readonly string[], good: string, bad: string) => (found.length === 0 ? (['pass', good] as const) : (['fail', `${bad}: ${found.join(', ')}`] as const));
  try {
    await run('primary', async () => {
      const { rows } = await client.query<{ standby: boolean; read_only: string }>("SELECT pg_is_in_recovery() AS standby, current_setting('default_transaction_read_only') AS read_only");
      if (rows[0]!.standby) return ['fail', 'this server is a standby; authorization must read from the primary'];
      return rows[0]!.read_only === 'on' ? ['fail', 'the database is read-only'] : ['pass', 'accepts writes'];
    });
    await run('migrations', async () => {
      const { applied, pending } = await migrationStatus(migratorUrl, dir).catch((error: Error) => ({ applied: [], pending: [error.message] }));
      return none(pending, `${applied.length} applied, none pending`, 'the schema does not match this version');
    });
    await run('indexes', async () =>
      none(await list(`SELECT i.indexrelid::regclass::text AS name FROM pg_index i JOIN pg_class c ON c.oid = i.indrelid
                        WHERE c.relnamespace = 'tenentis'::regnamespace AND NOT (i.indisvalid AND i.indisready)`), 'all valid', 'invalid, rebuild with REINDEX'));
    await run('constraints', async () =>
      none(await list(`SELECT conrelid::regclass || '.' || conname AS name FROM pg_constraint WHERE connamespace = 'tenentis'::regnamespace AND NOT convalidated`), 'all validated', 'never checked against existing rows'));
    await run('roles', async () => {
      const wrong = await list('SELECT rolname AS name FROM pg_roles WHERE rolname = ANY ($1) AND (rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb OR rolreplication)', [RUNTIME_ROLES]);
      const present = await list('SELECT rolname AS name FROM pg_roles WHERE rolname = ANY ($1)', [RUNTIME_ROLES]);
      const missing = RUNTIME_ROLES.filter((r) => !present.includes(r));
      return missing.length > 0 ? ['fail', `missing, run the bootstrap: ${missing.join(', ')}`] : none(wrong, 'present, without elevated rights', 'elevated rights, run the bootstrap');
    });
    // Neither of the next two is in a pg_dump file, so a restore loses them.
    await run('timeouts', async () => {
      const set = await list(
        `SELECT r.rolname AS name FROM pg_db_role_setting s JOIN pg_roles r ON r.oid = s.setrole JOIN pg_database d ON d.oid = s.setdatabase
          WHERE d.datname = current_database() AND EXISTS (SELECT 1 FROM unnest(s.setconfig) c WHERE c LIKE 'statement_timeout=%')`);
      const needed = ['tenentis_app', 'tenentis_authz', 'tenentis_admin', 'tenentis_members', 'tenentis_worker'];
      return none(needed.filter((r) => !set.includes(r)), 'set for the runtime roles', 'no statement timeout, run the bootstrap');
    });
    await run('connect', async () => {
      const { rows } = await client.query<{ open: boolean }>(
        `SELECT EXISTS (SELECT 1 FROM aclexplode(COALESCE(datacl, acldefault('d', datdba))) a WHERE a.grantee = 0 AND a.privilege_type = 'CONNECT') AS open
           FROM pg_database WHERE datname = current_database()`);
      return rows[0]!.open ? ['fail', 'every role of the server may connect, run the bootstrap'] : ['pass', 'limited to named roles'];
    });
    await run('transaction age', async () => {
      const { rows } = await client.query<{ age: number }>('SELECT age(datfrozenxid)::int AS age FROM pg_database WHERE datname = current_database()');
      const { age } = rows[0]!;
      return [age < MAX_TRANSACTION_AGE ? 'pass' : 'fail', `${age}, limit ${MAX_TRANSACTION_AGE}${age < MAX_TRANSACTION_AGE ? '' : '; autovacuum does not keep up'}`];
    });
    await run('connections', async () => {
      const { rows } = await client.query<{ used: number; max: number }>("SELECT sum(numbackends)::int AS used, current_setting('max_connections')::int AS max FROM pg_stat_database");
      const { used, max } = rows[0]!;
      return [used <= max * 0.8 ? 'pass' : 'fail', `${used} of ${max} in use`];
    });
    await run('long transactions', async () => {
      const { rows } = await client.query<{ visible: boolean; n: number }>(
        `SELECT pg_has_role(current_user, 'pg_read_all_stats', 'USAGE') AS visible,
                count(*) FILTER (WHERE xact_start < now() - interval '5 minutes')::int AS n FROM pg_stat_activity WHERE datname = current_database()`);
      if (rows[0]!.n > 0) return ['fail', `${rows[0]!.n} open for more than 5 minutes; they block vacuum and migrations`];
      return rows[0]!.visible ? ['pass', 'none over 5 minutes'] : ['incomplete', 'tenentis_migrator cannot see other sessions; look at pg_stat_activity as an operator'];
    });
  } finally {
    await client.end();
  }
  return checks;
}
