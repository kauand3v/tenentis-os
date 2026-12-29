import { FIELD_DATA_TYPES } from '../extensions/fields.ts';
import { MEMBERSHIP_ROLES } from '../identity/roles.ts';
import type { JsonSchema } from './router.ts';

/** JSON Schemas of the bundled routes. tests/integration/api-contract.test.ts checks real answers against them. */
const text = (maxLength?: number): JsonSchema => ({ type: 'string', ...(maxLength ? { minLength: 1, maxLength } : {}) });
const nullable = (schema: JsonSchema): JsonSchema => ({ ...schema, type: [schema.type, 'null'] });
const uuid: JsonSchema = { type: 'string', format: 'uuid' };
const time: JsonSchema = { type: 'string', format: 'date-time' };
const int: JsonSchema = { type: 'integer' };
/** Every property is always present. */
const object = (properties: Record<string, JsonSchema>): JsonSchema => ({ type: 'object', required: Object.keys(properties), additionalProperties: false, properties });
const input = (properties: Record<string, JsonSchema>, required: readonly string[] = []): JsonSchema => ({ type: 'object', ...(required.length ? { required } : {}), properties });

export const one = (schema: JsonSchema): JsonSchema => object({ data: schema });
export const list = (schema: JsonSchema): JsonSchema => object({ data: { type: 'array', items: schema } });
export const paged = (schema: JsonSchema): JsonSchema =>
  object({ data: { type: 'array', items: schema }, page: object({ nextCursor: { type: ['string', 'null'], description: 'Pass it as `cursor` for the next page. Null on the last page.' } }) });

const customFields: JsonSchema = { type: 'object', additionalProperties: { type: ['string', 'number', 'boolean', 'null'] }, description: 'Values of the fields this tenant defined.' };

export const Contact = object({ id: uuid, display_name: text(), email: nullable(text()), custom_fields: customFields, created_by: uuid, created_at: time, updated_at: time });
const contactInput = { displayName: text(200), email: { type: ['string', 'null'], maxLength: 320 }, customFields };
export const ContactCreate = input(contactInput, ['displayName']);
export const ContactUpdate = input(contactInput);
export const ContactImport = input({ contacts: { type: 'array', minItems: 1, maxItems: 500, items: ContactCreate } }, ['contacts']);
export const Note = object({ id: uuid, contact_id: uuid, body: text(), created_by: uuid, created_at: time });
export const NoteCreate = input({ body: text(10_000) }, ['body']);

const fieldOptions: JsonSchema = {
  type: 'object',
  properties: { maxLength: int, min: { type: 'number' }, max: { type: 'number' }, choices: { type: 'array', items: text(100), maxItems: 100 } },
};
export const Field = object({
  entityType: text(), key: text(), label: text(), dataType: { type: 'string', enum: [...FIELD_DATA_TYPES] }, required: { type: 'boolean' }, options: fieldOptions,
  status: { type: 'string', enum: ['active', 'deprecated'] }, version: int,
});
export const FieldCreate = input(
  { key: { type: 'string', pattern: '^[a-z][a-z0-9_]{0,62}$' }, label: text(200), dataType: { type: 'string', enum: [...FIELD_DATA_TYPES] }, required: { type: 'boolean', const: false }, options: fieldOptions },
  ['key', 'label', 'dataType'],
);

export const AuditEvent = object({
  id: uuid, event_type: text(), actor_kind: text(), actor_subject_id: nullable(uuid), target_type: nullable(text()), target_id: nullable(text()), data: { type: 'object' }, occurred_at: time,
});

const role: JsonSchema = { type: 'string', enum: [...MEMBERSHIP_ROLES] };
export const MemberSchema = object({ subject_id: uuid, display_name: nullable(text()), role, status: { type: 'string', enum: ['active', 'suspended', 'revoked'] }, created_at: time, updated_at: time });
export const MemberUpdate = input({ role, status: { type: 'string', enum: ['active', 'suspended'] } });
const invitation = {
  id: uuid, role, label: nullable(text()), created_by: uuid, created_at: time, expires_at: time, accepted_by: nullable(uuid),
  status: { type: 'string', enum: ['pending', 'accepted', 'revoked', 'expired'] },
};
export const Invitation = object(invitation);
export const InvitationCreated = object({ ...invitation, token: { type: 'string', description: 'Shown once. Whoever holds it can join.' } });
export const InvitationCreate = input({ role: { type: 'string', enum: ['admin', 'member', 'viewer'] }, label: text(200), expiresInDays: { type: 'integer', minimum: 1, maximum: 30 } }, ['role']);

export const Job = object({
  id: uuid, type: text(), status: { type: 'string', enum: ['queued', 'running', 'completed', 'dead'] }, attempts: int, max_attempts: int, run_at: time,
  last_error: nullable(text()), created_by: uuid, created_at: time, finished_at: nullable(time),
});
export const JobAccepted = object({ jobId: uuid });

export const limitParameter = (fallback: number, max: number) => ({ description: `Rows per page. More than ${max} means ${max}.`, schema: { type: 'integer', minimum: 1, default: fallback } }) as const;
export const cursorParameter = { description: 'The `nextCursor` of the previous page. Keep the other parameters the same.', schema: { type: 'string' } } as const;
