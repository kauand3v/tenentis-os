import type { ClientBase } from 'pg';
import type { AssuranceConfig } from './config.ts';
import type { Finding } from './policy-analyzer.ts';

/**
 * Rights that no table shows: on the database and its schemas, defaults for
 * tables that do not exist yet, and settings stored with a role. Reads
 * catalogs only.
 */
export interface GrantAudit {
  readonly findings: Finding[];
  readonly schemasChecked: number;
  readonly rolesChecked: number;
}

const CREATE_SQL = `
  SELECT n.nspname::text AS schema, g.name AS role FROM pg_namespace n
   CROSS JOIN (SELECT 0::oid AS oid, 'PUBLIC'::text AS name UNION ALL SELECT oid, rolname::text FROM pg_roles WHERE rolname = ANY ($1::text[])) g
   WHERE n.nspname !~ '^pg_' AND n.nspname <> 'information_schema'
     AND CASE WHEN g.oid = 0 THEN EXISTS (SELECT 1 FROM aclexplode(n.nspacl) x WHERE x.grantee = 0 AND x.privilege_type = 'CREATE')
              ELSE has_schema_privilege(g.oid, n.oid, 'CREATE') -- its own, not the one everybody has
                   AND NOT EXISTS (SELECT 1 FROM aclexplode(n.nspacl) x WHERE x.grantee = 0 AND x.privilege_type = 'CREATE') END
   ORDER BY 1, 2`;
const DATABASE_SQL = `
  SELECT rolname::text AS role FROM pg_roles WHERE rolname = ANY ($1::text[]) AND has_database_privilege(oid, current_database(), 'CREATE') ORDER BY 1`;
const DEFAULTS_SQL = `
  SELECT pg_get_userbyid(d.defaclrole)::text AS creator, COALESCE(n.nspname::text, 'every schema') AS schema,
         CASE WHEN x.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(x.grantee)::text END AS role, string_agg(DISTINCT x.privilege_type, ', ') AS privileges
    FROM pg_default_acl d LEFT JOIN pg_namespace n ON n.oid = d.defaclnamespace CROSS JOIN LATERAL aclexplode(d.defaclacl) x
   WHERE d.defaclobjtype = 'r' AND (x.grantee = 0 OR pg_get_userbyid(x.grantee) = ANY ($1::text[])) GROUP BY 1, 2, 3 ORDER BY 1, 2, 3`;
const SETTINGS_SQL = `
  SELECT CASE WHEN s.setrole = 0 THEN 'every role' ELSE pg_get_userbyid(s.setrole)::text END AS role, split_part(c, '=', 1) AS name, substr(c, strpos(c, '=') + 1) AS value
    FROM pg_db_role_setting s CROSS JOIN LATERAL unnest(s.setconfig) c
   WHERE (s.setrole = 0 OR pg_get_userbyid(s.setrole) = ANY ($1::text[]))
     AND (s.setdatabase = 0 OR s.setdatabase = (SELECT oid FROM pg_database WHERE datname = current_database())) ORDER BY 1, 2`;

/** `client` must not be inside a transaction. */
export async function auditGrants(client: ClientBase, config: AssuranceConfig): Promise<GrantAudit> {
  const roles = [...config.runtimeRoles, ...config.crossTenantRoles.map((r) => r.role)];
  await client.query('BEGIN READ ONLY');
  try {
    const all = async <T>(text: string, values: unknown[] = [roles]): Promise<T[]> => (await client.query(text, values)).rows as T[];
    const findings: Finding[] = [];
    for (const { schema, role } of await all<{ schema: string; role: string }>(CREATE_SQL)) {
      findings.push({
        id: `schema-create-granted:${schema}:${role}`, rule: 'schema-create-granted', severity: 'high', object: schema, summary: `${role} can create objects in schema ${schema}`,
        evidence: `CREATE on ${schema}`, why: 'It can create a table without policies, or a function that others call by mistake.', fix: `REVOKE CREATE ON SCHEMA ${schema} FROM ${role};`,
      });
    }
    for (const { role } of await all<{ role: string }>(DATABASE_SQL)) {
      findings.push({
        id: `database-create-granted:${role}`, rule: 'database-create-granted', severity: 'high', object: role, summary: `"${role}" can create schemas in the database`,
        evidence: 'CREATE on the database', why: 'It owns what it creates there, outside every policy.', fix: `REVOKE CREATE ON DATABASE ... FROM ${role};`,
      });
    }
    for (const d of await all<{ creator: string; schema: string; role: string; privileges: string }>(DEFAULTS_SQL)) {
      findings.push({
        id: `default-privilege:${d.schema}:${d.role}`, rule: 'default-privilege', severity: 'medium', object: d.schema, summary: `Tables that "${d.creator}" creates in ${d.schema} are open to ${d.role} from the start`,
        evidence: d.privileges, why: 'A new table is reachable before somebody gave it a policy.', fix: 'ALTER DEFAULT PRIVILEGES ... REVOKE, and grant in the migration that creates the table.',
      });
    }
    for (const s of await all<{ role: string; name: string; value: string }>(SETTINGS_SQL)) {
      const context = s.name === config.tenantSetting || s.name === config.subjectSetting;
      const off = s.name === 'row_security' && /^(off|false|no|0)$/i.test(s.value);
      if (!context && !off) continue;
      findings.push({
        id: `role-setting:${s.role}:${s.name}`, rule: 'role-setting', severity: context ? 'critical' : 'medium', object: s.role, summary: `${s.name} is preset for ${s.role}`,
        evidence: context ? 'the value is not printed' : `row_security=${s.value}`,
        why: context ? 'A query that forgot its tenant context runs in this tenant instead of finding nothing.' : 'Queries fail instead of being filtered, which invites people to switch policies off.',
        fix: `ALTER ROLE ... RESET ${s.name};`,
      });
    }
    const [schemas] = await all<{ n: number }>("SELECT count(*)::int AS n FROM pg_namespace WHERE nspname !~ '^pg_' AND nspname <> 'information_schema'", []);
    const [found] = await all<{ n: number }>('SELECT count(*)::int AS n FROM pg_roles WHERE rolname = ANY ($1::text[])');
    return { findings, schemasChecked: schemas!.n, rolesChecked: found!.n };
  } finally {
    await client.query('ROLLBACK');
  }
}
