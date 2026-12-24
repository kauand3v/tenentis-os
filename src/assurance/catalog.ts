import type { ClientBase } from 'pg';
import type { AssuranceConfig } from './config.ts';

/**
 * Read-only picture of everything in the PostgreSQL catalogs that decides
 * tenant isolation. It reads catalogs only, never table rows, so it can run
 * with any login role that may connect.
 */
export type Command = 'SELECT' | 'INSERT' | 'UPDATE' | 'DELETE';
export const COMMANDS: readonly Command[] = ['SELECT', 'INSERT', 'UPDATE', 'DELETE'];

export interface RoleInfo {
  name: string;
  superuser: boolean;
  bypassRls: boolean;
  createRole: boolean;
  replication: boolean;
  /** Roles this role can act as, directly or indirectly (excluding itself). */
  memberOf: string[];
}

export interface ColumnInfo {
  name: string;
  type: string;
  notNull: boolean;
  generated: boolean;
}

export interface RelationInfo {
  name: string;
  kind: 'table' | 'partitioned' | 'view' | 'materialized-view' | 'foreign';
  owner: string;
  rls: boolean;
  forceRls: boolean;
  securityInvoker: boolean;
  columns: ColumnInfo[];
  /** Relations a view reads directly. */
  reads: string[];
  publicPrivileges: string[];
  privileges: Record<string, string[]>;
}

export interface PolicyInfo {
  table: string;
  name: string;
  permissive: boolean;
  command: Command | 'ALL';
  /** Role names; "public" means every role. */
  roles: string[];
  using: string | null;
  check: string | null;
}

export interface ConstraintInfo {
  table: string;
  name: string;
  type: 'primary-key' | 'unique' | 'foreign-key' | 'check' | 'exclusion';
  columns: string[];
  references: string | null;
  referencedColumns: string[];
  definition: string;
}

export interface TriggerInfo {
  table: string;
  name: string;
  enabled: boolean;
  definition: string;
}

export interface FunctionInfo {
  name: string;
  owner: string;
  securityDefiner: boolean;
  fixedSearchPath: boolean;
  /** Full CREATE FUNCTION text, used to notice changed behaviour. */
  definition: string;
  executableBy: string[];
}

export interface CatalogSnapshot {
  serverVersion: string;
  serverVersionNum: number;
  roles: RoleInfo[];
  relations: RelationInfo[];
  policies: PolicyInfo[];
  constraints: ConstraintInfo[];
  triggers: TriggerInfo[];
  functions: FunctionInfo[];
}

const USER_SCHEMA = "n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname !~ '^pg_(toast|temp)'";

const VERSION_SQL = `SELECT current_setting('server_version') AS version, current_setting('server_version_num')::int AS num`;

const ROLES_SQL = `
  SELECT r.rolname::text AS name, r.rolsuper AS superuser, r.rolbypassrls AS "bypassRls", r.rolcreaterole AS "createRole", r.rolreplication AS replication,
         ARRAY(SELECT g.rolname::text FROM pg_roles g
                WHERE g.oid <> r.oid AND NOT r.rolsuper AND pg_has_role(r.oid, g.oid, 'MEMBER') ORDER BY 1) AS "memberOf"
    FROM pg_roles r WHERE r.rolname !~ '^pg_' ORDER BY 1`;

const RELATIONS_SQL = `
  SELECT format('%s.%s', n.nspname, c.relname) AS name,
         CASE c.relkind WHEN 'r' THEN 'table' WHEN 'p' THEN 'partitioned' WHEN 'v' THEN 'view'
                        WHEN 'm' THEN 'materialized-view' ELSE 'foreign' END AS kind,
         pg_get_userbyid(c.relowner)::text AS owner, c.relrowsecurity AS rls, c.relforcerowsecurity AS "forceRls",
         COALESCE((SELECT lower(o.option_value) IN ('true', 'on', '1', 'yes') FROM pg_options_to_table(c.reloptions) o
                    WHERE o.option_name = 'security_invoker'), false) AS "securityInvoker",
         COALESCE((SELECT json_agg(json_build_object('name', a.attname, 'type', format_type(a.atttypid, a.atttypmod),
                          'notNull', a.attnotnull, 'generated', a.attgenerated <> '' OR a.attidentity = 'a') ORDER BY a.attnum)
                     FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped), '[]') AS columns,
         ARRAY(SELECT DISTINCT format('%s.%s', rn.nspname, rc.relname)
                 FROM pg_rewrite w JOIN pg_depend d ON d.classid = 'pg_rewrite'::regclass AND d.objid = w.oid
                 JOIN pg_class rc ON d.refclassid = 'pg_class'::regclass AND rc.oid = d.refobjid AND rc.oid <> c.oid
                 JOIN pg_namespace rn ON rn.oid = rc.relnamespace
                WHERE w.ev_class = c.oid AND c.relkind IN ('v', 'm') ORDER BY 1) AS reads,
         ARRAY(SELECT DISTINCT x.privilege_type::text FROM aclexplode(c.relacl) x WHERE x.grantee = 0 ORDER BY 1) AS "publicPrivileges",
         COALESCE((SELECT json_object_agg(r.rolname, ARRAY(
                     SELECT p FROM unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'TRIGGER']) AS p
                      WHERE has_table_privilege(r.oid, c.oid, p)
                         OR (p IN ('SELECT', 'INSERT', 'UPDATE') AND has_any_column_privilege(r.oid, c.oid, p))) ORDER BY r.rolname)
                     FROM pg_roles r WHERE r.rolname = ANY ($1::text[]) AND has_schema_privilege(r.oid, n.oid, 'USAGE')), '{}') AS privileges
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f') AND ${USER_SCHEMA} ORDER BY 1`;

const POLICIES_SQL = `
  SELECT format('%s.%s', n.nspname, c.relname) AS "table", p.polname::text AS name, p.polpermissive AS permissive,
         CASE p.polcmd WHEN 'r' THEN 'SELECT' WHEN 'a' THEN 'INSERT' WHEN 'w' THEN 'UPDATE' WHEN 'd' THEN 'DELETE' ELSE 'ALL' END AS command,
         ARRAY(SELECT CASE WHEN o = 0 THEN 'public' ELSE pg_get_userbyid(o)::text END FROM unnest(p.polroles) o ORDER BY 1) AS roles,
         pg_get_expr(p.polqual, p.polrelid) AS "using", pg_get_expr(p.polwithcheck, p.polrelid) AS "check"
    FROM pg_policy p JOIN pg_class c ON c.oid = p.polrelid JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE ${USER_SCHEMA} ORDER BY 1, 2`;

// Unique indexes created without a constraint enforce the same thing, so both are listed.
const CONSTRAINTS_SQL = `
  SELECT format('%s.%s', n.nspname, c.relname) AS "table", k.conname::text AS name,
         CASE k.contype WHEN 'p' THEN 'primary-key' WHEN 'u' THEN 'unique' WHEN 'f' THEN 'foreign-key'
                        WHEN 'c' THEN 'check' ELSE 'exclusion' END AS type,
         ARRAY(SELECT a.attname::text FROM unnest(k.conkey) WITH ORDINALITY u(num, ord)
                 JOIN pg_attribute a ON a.attrelid = k.conrelid AND a.attnum = u.num ORDER BY u.ord) AS columns,
         CASE WHEN k.contype = 'f' THEN (SELECT format('%s.%s', rn.nspname, rc.relname) FROM pg_class rc
                JOIN pg_namespace rn ON rn.oid = rc.relnamespace WHERE rc.oid = k.confrelid) END AS "references",
         ARRAY(SELECT a.attname::text FROM unnest(k.confkey) WITH ORDINALITY u(num, ord)
                 JOIN pg_attribute a ON a.attrelid = k.confrelid AND a.attnum = u.num ORDER BY u.ord) AS "referencedColumns",
         pg_get_constraintdef(k.oid) || CASE WHEN k.convalidated THEN '' ELSE ' (not validated)' END AS definition
    FROM pg_constraint k JOIN pg_class c ON c.oid = k.conrelid JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE k.contype IN ('p', 'u', 'f', 'c', 'x') AND ${USER_SCHEMA}
  UNION ALL
  SELECT format('%s.%s', n.nspname, c.relname), ic.relname::text, 'unique',
         ARRAY(SELECT pg_get_indexdef(i.indexrelid, g, true) FROM generate_series(1, i.indnkeyatts) g),
         NULL, ARRAY[]::text[], pg_get_indexdef(i.indexrelid)
    FROM pg_index i JOIN pg_class c ON c.oid = i.indrelid JOIN pg_class ic ON ic.oid = i.indexrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE i.indisunique AND NOT EXISTS (SELECT 1 FROM pg_constraint k WHERE k.conindid = i.indexrelid AND k.contype IN ('p', 'u', 'x'))
     AND ${USER_SCHEMA} ORDER BY 1, 2`;

const TRIGGERS_SQL = `
  SELECT format('%s.%s', n.nspname, c.relname) AS "table", t.tgname::text AS name, t.tgenabled IN ('O', 'A') AS enabled,
         pg_get_triggerdef(t.oid) AS definition
    FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE NOT t.tgisinternal AND ${USER_SCHEMA} ORDER BY 1, 2`;

const FUNCTIONS_SQL = `
  SELECT format('%s.%s(%s)', n.nspname, p.proname, pg_get_function_identity_arguments(p.oid)) AS name,
         pg_get_userbyid(p.proowner)::text AS owner, p.prosecdef AS "securityDefiner",
         EXISTS (SELECT 1 FROM unnest(p.proconfig) s WHERE s LIKE 'search_path=%') AS "fixedSearchPath",
         pg_get_functiondef(p.oid) AS definition,
         ARRAY(SELECT r.rolname::text FROM pg_roles r WHERE r.rolname = ANY ($1::text[])
                  AND has_schema_privilege(r.oid, n.oid, 'USAGE') AND has_function_privilege(r.oid, p.oid, 'EXECUTE') ORDER BY 1) AS "executableBy"
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE p.prokind IN ('f', 'p') AND ${USER_SCHEMA}
     AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e')
   ORDER BY 1`;

/** `client` must not be inside a transaction; the snapshot opens its own READ ONLY one. */
export async function readCatalog(client: ClientBase, config: AssuranceConfig): Promise<CatalogSnapshot> {
  const roles = [...config.runtimeRoles, ...config.crossTenantRoles.map((r) => r.role)];
  await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  try {
    // Empty path: every name PostgreSQL prints is schema-qualified, whatever the caller's path is.
    await client.query("SELECT set_config('search_path', '', true)");
    const all = async <T>(text: string, values: unknown[] = []): Promise<T[]> => (await client.query(text, values)).rows as T[];
    const version = (await all<{ version: string; num: number }>(VERSION_SQL))[0]!;
    return {
      serverVersion: version.version,
      serverVersionNum: version.num,
      roles: await all<RoleInfo>(ROLES_SQL),
      relations: await all<RelationInfo>(RELATIONS_SQL, [roles]),
      policies: await all<PolicyInfo>(POLICIES_SQL),
      constraints: await all<ConstraintInfo>(CONSTRAINTS_SQL),
      triggers: await all<TriggerInfo>(TRIGGERS_SQL),
      functions: await all<FunctionInfo>(FUNCTIONS_SQL, [roles]),
    };
  } finally {
    await client.query('ROLLBACK');
  }
}

/** Tenant key column of a relation, or null when it has none. */
export function tenantKey(relation: RelationInfo, config: AssuranceConfig): string | null {
  const column = config.tenantColumnOverrides[relation.name] ?? config.tenantColumn;
  return relation.columns.some((c) => c.name === column) ? column : null;
}

export function inScope(name: string, config: AssuranceConfig): boolean {
  return config.schemas.some((s) => name.startsWith(`${s}.`));
}

export function isBaseTable(relation: RelationInfo): boolean {
  return relation.kind === 'table' || relation.kind === 'partitioned';
}

/** Base tables in scope that carry a tenant key. */
export function tenantTables(snapshot: CatalogSnapshot, config: AssuranceConfig): RelationInfo[] {
  return snapshot.relations.filter((r) => isBaseTable(r) && inScope(r.name, config) && tenantKey(r, config) !== null);
}
