import { readFile } from 'node:fs/promises';

/**
 * What the assurance tools need to know about a database: which column carries
 * the tenant, which roles serve tenant traffic, and which exceptions were
 * accepted on purpose. Every exception carries a written reason, and reports
 * print it, so an accepted risk stays visible.
 */
export type Severity = 'critical' | 'high' | 'medium' | 'low' | 'info';
export const SEVERITIES: readonly Severity[] = ['critical', 'high', 'medium', 'low', 'info'];

export interface CrossTenantRole {
  readonly role: string;
  /** Most access the role may have to tenant tables. */
  readonly access: 'read' | 'write';
  /** Tenant tables the role may touch, as schema.table. */
  readonly tables: readonly string[];
  readonly reason: string;
}

export interface AcceptedFinding {
  /** Exact finding id, as printed in the report. No wildcards. */
  readonly id: string;
  readonly reason: string;
  /** ISO date (YYYY-MM-DD). After this day the finding counts again. */
  readonly expires: string;
}

export interface AssuranceConfig {
  readonly schemas: readonly string[];
  readonly tenantColumn: string;
  /** Tenant tables whose tenant key has another name, e.g. {"app.tenants": "id"}. */
  readonly tenantColumnOverrides: Readonly<Record<string, string>>;
  /** Tables without a tenant key that are not tenant data, with the reason. */
  readonly globalTables: Readonly<Record<string, string>>;
  /** Global tables of which a runtime role may read its caller's own row, with the condition its policies must have, e.g. {"app.users": "id = app.current_user_id()"}. */
  readonly ownRowTables: Readonly<Record<string, string>>;
  /** Roles that serve tenant requests. RLS must bind them to one tenant. */
  readonly runtimeRoles: readonly string[];
  /** Roles that legitimately see several tenants. */
  readonly crossTenantRoles: readonly CrossTenantRole[];
  /** SQL expressions that return the current tenant, as PostgreSQL prints them. */
  readonly tenantContextExpressions: readonly string[];
  /** Setting that carries the tenant, e.g. "app.tenant_id". */
  readonly tenantSetting: string;
  readonly subjectSetting: string | null;
  /** Source audit scope: folders to read, and files allowed to use the database directly, with the reason. */
  readonly source: { readonly include: readonly string[]; readonly trusted: Readonly<Record<string, string>> };
  /** Audit table, and writes that need no audit event: a table, `file#function` or a folder ending in "/", with the reason. */
  readonly audit: { readonly table: string; readonly exempt: Readonly<Record<string, string>> } | null;
  /** Role that erases a tenant, and tenant tables that stay, with the reason. */
  readonly erasure: { readonly role: string; readonly kept: Readonly<Record<string, string>> } | null;
  /** Fixed security defects: a name for each, and its test as "file > start of the title". */
  readonly regressionTests: Readonly<Record<string, string>>;
  /** Migrations up to this version were reviewed; the guard compares only later ones. */
  readonly migrationsReviewedThrough: string | null;
  readonly failOn: Severity;
  readonly accepted: readonly AcceptedFinding[];
}

export class AssuranceConfigError extends Error {}

const KEYS = new Set<string>([
  'schemas', 'tenantColumn', 'tenantColumnOverrides', 'globalTables', 'ownRowTables', 'runtimeRoles', 'crossTenantRoles',
  'tenantContextExpressions', 'tenantSetting', 'subjectSetting', 'source', 'audit', 'erasure', 'regressionTests', 'migrationsReviewedThrough', 'failOn', 'accepted',
]);

const isText = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0;
const isTextList = (v: unknown): v is string[] => Array.isArray(v) && v.length > 0 && v.every(isText);
const isTextMap = (v: unknown): v is Record<string, string> =>
  typeof v === 'object' && v !== null && !Array.isArray(v) && Object.values(v).every(isText);
const isObjectList = (v: unknown): v is Record<string, unknown>[] =>
  Array.isArray(v) && v.every((x) => typeof x === 'object' && x !== null);

/** Validates untrusted JSON. A typo must stop the run, not silently narrow what is checked. */
export function parseAssuranceConfig(input: unknown): AssuranceConfig {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) throw new AssuranceConfigError('config must be a JSON object');
  const c = input as Record<string, unknown>;
  const issues: string[] = [];
  const need = (ok: boolean, message: string): void => void (ok || issues.push(message));

  for (const key of Object.keys(c)) need(KEYS.has(key), `unknown key "${key}"`);
  need(isTextList(c.schemas), 'schemas must be a non-empty list of names');
  need(isText(c.tenantColumn), 'tenantColumn is required');
  need(isTextList(c.runtimeRoles), 'runtimeRoles must be a non-empty list of role names');
  need(isTextList(c.tenantContextExpressions), 'tenantContextExpressions must be a non-empty list');
  need(isText(c.tenantSetting) && /^[a-z_][\w]*\.[a-z_][\w]*$/i.test(c.tenantSetting), 'tenantSetting must look like "app.tenant_id"');
  need(c.subjectSetting === undefined || c.subjectSetting === null || isText(c.subjectSetting), 'subjectSetting must be text or null');
  need(c.tenantColumnOverrides === undefined || isTextMap(c.tenantColumnOverrides), 'tenantColumnOverrides must map tables to columns');
  need(c.globalTables === undefined || isTextMap(c.globalTables), 'globalTables must map each table to a reason');
  need(c.ownRowTables === undefined || (isTextMap(c.ownRowTables) && Object.values(c.ownRowTables).every((v) => /^\w+ = \S.*$/.test(v))), 'ownRowTables must map each table to a condition such as "id = app.current_user_id()"');
  need(c.failOn === undefined || SEVERITIES.includes(c.failOn as Severity), `failOn must be one of ${SEVERITIES.join(', ')}`);

  const reviewed = c.migrationsReviewedThrough ?? null;
  need(reviewed === null || (typeof reviewed === 'string' && /^\d{4}$/.test(reviewed)), 'migrationsReviewedThrough must be a version such as "0003" or null');
  const source = (c.source ?? { include: ['src'], trusted: {} }) as { include?: unknown; trusted?: unknown };
  need(isTextList(source.include) && isTextMap(source.trusted ?? {}), 'source needs include (folders) and trusted (file to reason)');

  const audit = (c.audit ?? null) as { table?: unknown; exempt?: unknown } | null;
  need(audit === null || (isText(audit.table) && isTextMap(audit.exempt ?? {})), 'audit needs table, and exempt must map each exception to a reason');
  const erasure = (c.erasure ?? null) as { role?: unknown; kept?: unknown } | null;
  need(erasure === null || (isText(erasure.role) && isTextMap(erasure.kept ?? {})), 'erasure needs role, and kept must map each table to a reason');
  need(c.regressionTests === undefined || (isTextMap(c.regressionTests) && Object.values(c.regressionTests).every((v) => /^\S+ > \S/.test(v))), 'regressionTests must map each defect to "file > start of the title"');

  const cross = c.crossTenantRoles ?? [];
  if (!isObjectList(cross)) issues.push('crossTenantRoles must be a list of objects');
  else {
    for (const r of cross) {
      need(
        isText(r.role) && (r.access === 'read' || r.access === 'write') && isTextList(r.tables) && isText(r.reason),
        `crossTenantRoles entry "${String(r.role)}" needs role, access (read|write), tables and reason`,
      );
      need(!(isTextList(c.runtimeRoles) && c.runtimeRoles.includes(String(r.role))), `"${String(r.role)}" cannot be both a runtime and a cross-tenant role`);
    }
  }
  const accepted = c.accepted ?? [];
  if (!isObjectList(accepted)) issues.push('accepted must be a list of objects');
  else {
    for (const a of accepted) {
      need(isText(a.id) && isText(a.reason), `accepted entry "${String(a.id)}" needs id and reason`);
      need(
        isText(a.expires) && /^\d{4}-\d{2}-\d{2}$/.test(a.expires) && !Number.isNaN(Date.parse(a.expires)),
        `accepted entry "${String(a.id)}" needs an expiry date (YYYY-MM-DD)`,
      );
    }
  }
  if (issues.length > 0) throw new AssuranceConfigError(`invalid assurance config: ${issues.join('; ')}`);

  return Object.freeze({
    schemas: c.schemas as string[],
    tenantColumn: c.tenantColumn as string,
    tenantColumnOverrides: (c.tenantColumnOverrides ?? {}) as Record<string, string>,
    globalTables: (c.globalTables ?? {}) as Record<string, string>,
    ownRowTables: (c.ownRowTables ?? {}) as Record<string, string>,
    runtimeRoles: c.runtimeRoles as string[],
    crossTenantRoles: cross as unknown as CrossTenantRole[],
    tenantContextExpressions: c.tenantContextExpressions as string[],
    tenantSetting: c.tenantSetting as string,
    subjectSetting: (c.subjectSetting ?? null) as string | null,
    source: { include: source.include as string[], trusted: (source.trusted ?? {}) as Record<string, string> },
    audit: audit && { table: audit.table as string, exempt: (audit.exempt ?? {}) as Record<string, string> },
    erasure: erasure && { role: erasure.role as string, kept: (erasure.kept ?? {}) as Record<string, string> },
    regressionTests: (c.regressionTests ?? {}) as Record<string, string>,
    migrationsReviewedThrough: reviewed as string | null,
    failOn: (c.failOn ?? 'high') as Severity,
    accepted: accepted as unknown as AcceptedFinding[],
  });
}

export async function loadAssuranceConfig(path: string): Promise<AssuranceConfig> {
  let json: unknown;
  try {
    json = JSON.parse(await readFile(path, 'utf8'));
  } catch (error) {
    throw new AssuranceConfigError(`cannot read assurance config ${path}: ${(error as Error).message}`);
  }
  return parseAssuranceConfig(json);
}
