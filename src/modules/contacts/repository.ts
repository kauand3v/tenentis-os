import { recordAuditEvent } from '../../audit/audit.ts';
import { readPage, type Page, type PageQuery, type PageRequest } from '../../db/page.ts';
import { sql } from '../../db/sql.ts';
import type { TenantScope } from '../../db/tenant-transaction.ts';
import { NotFoundError, ValidationError } from '../../errors.ts';
import { validateCustomFields, type CustomFieldValue } from '../../extensions/fields.ts';
import { customFieldContainment, listFieldDefinitions } from '../../extensions/repository.ts';
import { isUuid } from '../../tenancy/context.ts';
import { hasUnstorableText, UNSTORABLE_TEXT } from '../../text.ts';
import { requirePermission } from '../contract.ts';
import { contactsModule } from './module.ts';

/**
 * Contacts operations. Note what is absent: no tenant_id parameter anywhere.
 * The tenant comes from the transaction context (column defaults + RLS), so a
 * caller cannot even express "write this into tenant X".
 */
export interface Contact {
  id: string;
  display_name: string;
  email: string | null;
  custom_fields: Record<string, CustomFieldValue>;
  created_by: string;
  created_at: Date;
  updated_at: Date;
}

export interface ContactNote {
  id: string;
  contact_id: string;
  body: string;
  created_by: string;
  created_at: Date;
}

const P = contactsModule.permissions;
const ENTITY = 'contact';

function validateCore(input: { displayName?: unknown; email?: unknown }, partial: boolean): string[] {
  const issues: string[] = [];
  if (hasUnstorableText([input.displayName, input.email])) issues.push(UNSTORABLE_TEXT);
  if (!partial || input.displayName !== undefined) {
    if (typeof input.displayName !== 'string' || input.displayName.trim().length < 1 || input.displayName.length > 200) {
      issues.push('displayName must be 1-200 characters');
    }
  }
  if (input.email !== undefined && input.email !== null) {
    if (typeof input.email !== 'string' || input.email.length > 320 || !/^[^\s@]+@[^\s@]+$/.test(input.email)) {
      issues.push('email is invalid');
    }
  }
  return issues;
}

export async function createContact(
  scope: TenantScope,
  input: { displayName: unknown; email?: unknown; customFields?: unknown },
): Promise<Contact> {
  requirePermission(scope, P.write);
  const issues = validateCore(input, false);
  if (issues.length) throw new ValidationError(issues);
  const defs = await listFieldDefinitions(scope, ENTITY);
  const custom = validateCustomFields(defs, input.customFields, 'replace');

  const row = await scope.db.one<Contact>(sql`
    INSERT INTO tenentis.contacts (display_name, email, custom_fields)
    VALUES (${(input.displayName as string).trim()}, ${(input.email as string | undefined) ?? null}, ${JSON.stringify(custom)}::jsonb)
    RETURNING id, display_name, email, custom_fields, created_by, created_at, updated_at`);
  await recordAuditEvent(scope, { eventType: 'contacts.contact.created', targetType: ENTITY, targetId: row!.id });
  return row!;
}

export async function getContact(scope: TenantScope, id: string): Promise<Contact> {
  requirePermission(scope, P.read);
  if (!isUuid(id)) throw new NotFoundError();
  const row = await scope.db.one<Contact>(sql`
    SELECT id, display_name, email, custom_fields, created_by, created_at, updated_at
      FROM tenentis.contacts WHERE id = ${id}`);
  if (!row) throw new NotFoundError();
  return row;
}

const ORDERS = {
  name: { direction: 'asc', key: sql`display_name`, keyType: 'text' },
  created: { direction: 'asc', key: sql`created_at`, keyType: 'timestamp' },
  '-created': { direction: 'desc', key: sql`created_at`, keyType: 'timestamp' },
} as const satisfies Record<string, Pick<PageQuery, 'direction' | 'key' | 'keyType'>>;
export type ContactOrder = keyof typeof ORDERS;
export const CONTACT_ORDERS = Object.keys(ORDERS) as readonly ContactOrder[];

export interface ContactFilter {
  readonly customField?: { readonly key: string; readonly value: CustomFieldValue };
  /** Exactly this address. */
  readonly email?: string;
}

export async function listContacts(scope: TenantScope, options: { limit?: number } & ContactFilter = {}): Promise<Contact[]> {
  return (await pageContacts(scope, options)).data;
}

export async function pageContacts(scope: TenantScope, options: PageRequest & ContactFilter & { sort?: string } = {}): Promise<Page<Contact>> {
  requirePermission(scope, P.read);
  const sort = options.sort ?? 'name';
  if (!Object.hasOwn(ORDERS, sort)) throw new ValidationError([`sort must be one of ${CONTACT_ORDERS.join(', ')}`]);
  const where = options.email === undefined ? [] : [sql`email = ${options.email}`];
  if (options.customField) {
    const defs = await listFieldDefinitions(scope, ENTITY);
    const containment = customFieldContainment(defs, options.customField.key, options.customField.value);
    where.push(sql`custom_fields @> ${containment}::jsonb`);
  }
  return readPage<Contact>(scope, {
    sort, ...ORDERS[sort as ContactOrder], where, id: sql`id`, from: sql`tenentis.contacts`,
    columns: sql`id, display_name, email, custom_fields, created_by, created_at, updated_at`,
  }, options, { fallback: 50, max: 200 });
}

export async function updateContact(
  scope: TenantScope,
  id: string,
  input: { displayName?: unknown; email?: unknown; customFields?: unknown },
): Promise<Contact> {
  requirePermission(scope, P.write);
  if (!isUuid(id)) throw new NotFoundError();
  const issues = validateCore(input, true);
  if (issues.length) throw new ValidationError(issues);
  const defs = await listFieldDefinitions(scope, ENTITY);
  const patch = input.customFields === undefined ? {} : validateCustomFields(defs, input.customFields, 'patch');

  // jsonb_strip_nulls removes keys explicitly cleared with null.
  const row = await scope.db.one<Contact>(sql`
    UPDATE tenentis.contacts
       SET display_name = COALESCE(${typeof input.displayName === 'string' ? input.displayName.trim() : null}, display_name),
           email = CASE WHEN ${input.email !== undefined} THEN ${(input.email as string | null | undefined) ?? null} ELSE email END,
           custom_fields = jsonb_strip_nulls(custom_fields || ${JSON.stringify(patch)}::jsonb)
     WHERE id = ${id}
     RETURNING id, display_name, email, custom_fields, created_by, created_at, updated_at`);
  if (!row) throw new NotFoundError();
  await recordAuditEvent(scope, {
    eventType: 'contacts.contact.updated',
    targetType: ENTITY,
    targetId: id,
    data: { fields: Object.keys(input) },
  });
  return row;
}

export async function deleteContact(scope: TenantScope, id: string): Promise<void> {
  requirePermission(scope, P.delete);
  if (!isUuid(id)) throw new NotFoundError();
  const rows = await scope.db.query(sql`DELETE FROM tenentis.contacts WHERE id = ${id} RETURNING id`);
  if (rows.length !== 1) throw new NotFoundError();
  await recordAuditEvent(scope, { eventType: 'contacts.contact.deleted', targetType: ENTITY, targetId: id });
}

export async function addNote(scope: TenantScope, contactId: string, body: unknown): Promise<ContactNote> {
  requirePermission(scope, P.write);
  if (!isUuid(contactId)) throw new NotFoundError();
  if (typeof body !== 'string' || body.length < 1 || body.length > 10_000) {
    throw new ValidationError(['body must be 1-10000 characters']);
  }
  if (hasUnstorableText(body)) throw new ValidationError([UNSTORABLE_TEXT]);
  // The composite FK (tenant_id, contact_id) rejects contacts of other tenants
  // even though FK checks bypass RLS.
  let row: ContactNote | undefined;
  try {
    row = await scope.db.one<ContactNote>(sql`
      INSERT INTO tenentis.contact_notes (contact_id, body) VALUES (${contactId}, ${body})
      RETURNING id, contact_id, body, created_by, created_at`);
  } catch (error) {
    if ((error as { code?: string }).code === '23503') throw new NotFoundError('contact not found');
    throw error;
  }
  await recordAuditEvent(scope, { eventType: 'contacts.note.created', targetType: 'contact_note', targetId: row!.id });
  return row!;
}
