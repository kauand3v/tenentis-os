import { recordAuditEvent } from '../audit/audit.ts';
import { sql } from '../db/sql.ts';
import type { TenantScope } from '../db/tenant-transaction.ts';
import { ValidationError } from '../errors.ts';
import { CorePermissions, roleGrants } from '../identity/roles.ts';
import { AuthorizationError } from '../errors.ts';
import { hasUnstorableText } from '../text.ts';
import {
  IDENTIFIER,
  MAX_FIELDS_PER_ENTITY,
  validateFieldDefinition,
  type CustomFieldValue,
  type FieldDefinition,
  type FieldOptions,
} from './fields.ts';

/**
 * Field definitions are tenant-scoped rows protected by RLS; every function
 * here runs inside a tenant transaction and sees only the active tenant's
 * definitions.
 */
interface FieldRow {
  entity_type: string;
  field_key: string;
  label: string;
  data_type: FieldDefinition['dataType'];
  required: boolean;
  options: FieldOptions;
  status: FieldDefinition['status'];
  version: number;
}

function toDefinition(row: FieldRow): FieldDefinition {
  return {
    entityType: row.entity_type,
    key: row.field_key,
    label: row.label,
    dataType: row.data_type,
    required: row.required,
    options: row.options,
    status: row.status,
    version: row.version,
  };
}

export async function listFieldDefinitions(scope: TenantScope, entityType: string): Promise<FieldDefinition[]> {
  if (!IDENTIFIER.test(entityType)) throw new ValidationError(['invalid entity type']);
  const rows = await scope.db.query<FieldRow>(sql`
    SELECT entity_type, field_key, label, data_type, required, options, status, version
      FROM tenentis.field_definitions
     WHERE entity_type = ${entityType}
     ORDER BY field_key`);
  return rows.map(toDefinition);
}

export async function defineField(
  scope: TenantScope,
  input: { entityType: string; key: string; label: string; dataType: string; required?: boolean; options?: unknown },
): Promise<FieldDefinition> {
  if (!roleGrants(scope.role, CorePermissions.manageFields)) throw new AuthorizationError('missing core.fields.manage');
  const def = validateFieldDefinition(input);

  // One at a time per tenant and entity type, so that concurrent requests cannot exceed the limit together.
  await scope.db.query(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`tenentis.fields:${scope.tenantId}:${def.entityType}`}, 0))`);
  const existing = await scope.db.query<{ n: number }>(sql`
    SELECT count(*)::int AS n FROM tenentis.field_definitions WHERE entity_type = ${def.entityType}`);
  if ((existing[0]?.n ?? 0) >= MAX_FIELDS_PER_ENTITY) {
    throw new ValidationError([`an entity type may have at most ${MAX_FIELDS_PER_ENTITY} fields`]);
  }

  // A new required field would make existing records invalid; require it to
  // start optional and be tightened by a later, explicit migration step.
  if (def.required) throw new ValidationError(['new fields must start as optional (required: false)']);

  const row = await scope.db.one<FieldRow>(sql`
    INSERT INTO tenentis.field_definitions (entity_type, field_key, label, data_type, required, options)
    VALUES (${def.entityType}, ${def.key}, ${def.label}, ${def.dataType}, ${def.required}, ${JSON.stringify(def.options)}::jsonb)
    ON CONFLICT (tenant_id, entity_type, field_key) DO NOTHING
    RETURNING entity_type, field_key, label, data_type, required, options, status, version`);
  if (!row) throw new ValidationError([`field "${def.key}" already exists for ${def.entityType}`]);

  await recordAuditEvent(scope, {
    eventType: 'core.field_definition.created',
    targetType: 'field_definition',
    targetId: `${def.entityType}.${def.key}`,
    data: { dataType: def.dataType },
  });
  return toDefinition(row);
}

export async function deprecateField(scope: TenantScope, entityType: string, key: string): Promise<void> {
  if (!roleGrants(scope.role, CorePermissions.manageFields)) throw new AuthorizationError('missing core.fields.manage');
  const rows = await scope.db.query(sql`
    UPDATE tenentis.field_definitions SET status = 'deprecated', version = version + 1
     WHERE entity_type = ${entityType} AND field_key = ${key} AND status = 'active'
    RETURNING field_key`);
  if (rows.length !== 1) throw new ValidationError(['active field not found']);
  await recordAuditEvent(scope, {
    eventType: 'core.field_definition.deprecated',
    targetType: 'field_definition',
    targetId: `${entityType}.${key}`,
  });
}

/**
 * Builds a safe containment filter for a custom field:
 * `custom_fields @> '{"<key>": <value>}'`. It reads all records of the tenant: under
 * row-level security PostgreSQL cannot use an index for `@>` (0008). The key must be a defined field of the right type; the whole JSON
 * document is a bind parameter, so neither key nor value reaches SQL text.
 */
export function customFieldContainment(
  definitions: readonly FieldDefinition[],
  key: string,
  value: CustomFieldValue,
): string {
  const def = definitions.find((d) => d.key === key);
  if (!def) throw new ValidationError([`unknown field "${key}"`]);
  const typeOk =
    (def.dataType === 'number' && typeof value === 'number' && Number.isFinite(value)) ||
    (def.dataType === 'boolean' && typeof value === 'boolean') ||
    (['text', 'date', 'enum'].includes(def.dataType) && typeof value === 'string' && !hasUnstorableText(value));
  if (!typeOk) throw new ValidationError([`filter value for "${key}" has the wrong type`]);
  return JSON.stringify({ [key]: value });
}
