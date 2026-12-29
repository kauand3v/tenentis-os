import { pageAuditEvents } from '../audit/audit.ts';
import { ValidationError } from '../errors.ts';
import { defineField, listFieldDefinitions } from '../extensions/repository.ts';
import { CorePermissions } from '../identity/roles.ts';
import type { JobQueue } from '../jobs/queue.ts';
import { requestImport } from '../modules/contacts/jobs.ts';
import { contactsModule } from '../modules/contacts/module.ts';
import * as contacts from '../modules/contacts/repository.ts';
import { createInvitation, listInvitations, listMembers, revokeInvitation, revokeMember, updateMember } from '../tenancy/members.ts';
import { asObject, optionalQuery, parsePage, tenantRoute, type RouteDocs, type TenantRoute } from './router.ts';
import * as S from './schemas.ts';

/** Routes of the core and of the bundled example module. */
const P = contactsModule.permissions;

function customFieldFilter(query: URLSearchParams): { key: string; value: string | number | boolean } | undefined {
  const field = query.get('field');
  if (field === null) return undefined;
  const raw = query.get('value');
  let value: unknown;
  try {
    value = raw === null ? undefined : JSON.parse(raw);
  } catch {
    throw new ValidationError(['value must be JSON (e.g. "gold", 3, true)']);
  }
  if (!['string', 'number', 'boolean'].includes(typeof value)) throw new ValidationError(['value must be a JSON scalar']);
  return { key: field, value: value as string | number | boolean };
}

const docs = (summary: string, successStatus: number, response: RouteDocs['response'], more: Pick<RouteDocs, 'query' | 'request'> = {}): RouteDocs => ({ summary, successStatus, response, ...more });
const pageQuery = (fallback: number, max: number) => ({ limit: S.limitParameter(fallback, max), cursor: S.cursorParameter });
const asPage = ({ data, nextCursor }: { data: unknown[]; nextCursor: string | null }) => ({ status: 200, body: { data, page: { nextCursor } } });

export const coreRoutes: readonly TenantRoute[] = [
  tenantRoute('GET', '/v1/tenants/:tenantId/contacts', P.read, async (scope, { query }) => {
    const customField = customFieldFilter(query);
    return asPage(await contacts.pageContacts(scope, { ...parsePage(query, 50, 200), ...optionalQuery(query, 'sort', 'email'), ...(customField ? { customField } : {}) }));
  }, {
    docs: docs('List contacts', 200, S.paged(S.Contact), {
      query: {
        ...pageQuery(50, 200),
        sort: { description: 'By name, oldest first or newest first.', schema: { type: 'string', enum: [...contacts.CONTACT_ORDERS], default: 'name' } },
        email: { description: 'Only contacts with exactly this address.', schema: { type: 'string' } },
        field: { description: 'Key of an extension field. Needs `value`.', schema: { type: 'string' } },
        value: { description: 'JSON scalar the field must equal, such as "gold", 3 or true.', schema: { type: 'string' } },
      },
    }),
  }),
  tenantRoute('POST', '/v1/tenants/:tenantId/contacts', P.write, async (scope, { body }) => {
    const b = asObject(body);
    return { status: 201, body: { data: await contacts.createContact(scope, { displayName: b.displayName, email: b.email, customFields: b.customFields }) } };
  }, { idempotent: true, docs: docs('Create a contact', 201, S.one(S.Contact), { request: S.ContactCreate }) }),
  tenantRoute('GET', '/v1/tenants/:tenantId/contacts/:id', P.read, async (scope, { params }) => ({
    status: 200,
    body: { data: await contacts.getContact(scope, params.id!) },
  }), { docs: docs('Read a contact', 200, S.one(S.Contact)) }),
  tenantRoute('PATCH', '/v1/tenants/:tenantId/contacts/:id', P.write, async (scope, { params, body }) => {
    const b = asObject(body);
    const input: Parameters<typeof contacts.updateContact>[2] = {};
    if ('displayName' in b) input.displayName = b.displayName;
    if ('email' in b) input.email = b.email;
    if ('customFields' in b) input.customFields = b.customFields;
    return { status: 200, body: { data: await contacts.updateContact(scope, params.id!, input) } };
  }, { idempotent: true, docs: docs('Change a contact. Fields that are absent stay as they are', 200, S.one(S.Contact), { request: S.ContactUpdate }) }),
  tenantRoute('DELETE', '/v1/tenants/:tenantId/contacts/:id', P.delete, async (scope, { params }) => {
    await contacts.deleteContact(scope, params.id!);
    return { status: 204, body: null };
  }, { idempotent: true, docs: docs('Delete a contact and its notes', 204, null) }),
  tenantRoute('POST', '/v1/tenants/:tenantId/contacts/:id/notes', P.write, async (scope, { params, body }) => ({
    status: 201,
    body: { data: await contacts.addNote(scope, params.id!, asObject(body).body) },
  }), { idempotent: true, docs: docs('Add a note to a contact', 201, S.one(S.Note), { request: S.NoteCreate }) }),
  tenantRoute('GET', '/v1/tenants/:tenantId/fields/:entityType', CorePermissions.readFields, async (scope, { params }) => ({
    status: 200,
    body: { data: await listFieldDefinitions(scope, params.entityType!) },
  }), { docs: docs('List the extension fields of an entity type', 200, S.list(S.Field)) }),
  tenantRoute('POST', '/v1/tenants/:tenantId/fields/:entityType', CorePermissions.manageFields, async (scope, { params, body }) => {
    const b = asObject(body);
    const input: Parameters<typeof defineField>[1] = {
      entityType: params.entityType!,
      key: String(b.key ?? ''),
      label: String(b.label ?? ''),
      dataType: String(b.dataType ?? ''),
    };
    if (typeof b.required === 'boolean') input.required = b.required;
    if (b.options !== undefined) input.options = b.options;
    return { status: 201, body: { data: await defineField(scope, input) } };
  }, { idempotent: true, docs: docs('Define an extension field', 201, S.one(S.Field), { request: S.FieldCreate }) }),
  tenantRoute('GET', '/v1/tenants/:tenantId/audit-events', CorePermissions.readAudit, async (scope, { query }) =>
    asPage(await pageAuditEvents(scope, { ...parsePage(query, 100, 500), ...optionalQuery(query, 'eventType', 'targetId', 'actorId') })), {
    docs: docs('List audit events, newest first', 200, S.paged(S.AuditEvent), {
      query: {
        ...pageQuery(100, 500),
        eventType: { description: 'Exact type, such as contacts.contact.created.', schema: { type: 'string' } },
        targetId: { description: 'Id of the changed object.', schema: { type: 'string' } },
        actorId: { description: 'Id of the subject who acted.', schema: { type: 'string', format: 'uuid' } },
      },
    }),
  }),
];

export const ACCEPT_INVITATION_PATH = '/v1/invitations/accept';

const SENSITIVE = { runAs: 'members', sensitive: true } as const;

/** Served only when the server has a pool for the role tenentis_members. */
export const memberRoutes: readonly TenantRoute[] = [
  tenantRoute('GET', '/v1/tenants/:tenantId/members', CorePermissions.readMembers, async (scope, { query }) => asPage(await listMembers(scope, parsePage(query, 100, 500))), {
    runAs: 'members', docs: docs('List members', 200, S.paged(S.MemberSchema), { query: pageQuery(100, 500) }),
  }),
  tenantRoute('PATCH', '/v1/tenants/:tenantId/members/:subjectId', CorePermissions.manageMembers, async (scope, { params, body }) => {
    const b = asObject(body);
    return { status: 200, body: { data: await updateMember(scope, params.subjectId!, { role: b.role, status: b.status }) } };
  }, { ...SENSITIVE, docs: docs('Change the role or status of a member', 200, S.one(S.MemberSchema), { request: S.MemberUpdate }) }),
  // Any member may leave; revoking someone else needs core.members.manage, checked in revokeMember.
  tenantRoute('DELETE', '/v1/tenants/:tenantId/members/:subjectId', CorePermissions.leaveTenant, async (scope, { params }) => {
    await revokeMember(scope, params.subjectId!);
    return { status: 204, body: null };
  }, { ...SENSITIVE, docs: docs('End a membership, or leave with your own id', 204, null) }),
  tenantRoute('GET', '/v1/tenants/:tenantId/invitations', CorePermissions.manageMembers, async (scope, { query }) => asPage(await listInvitations(scope, parsePage(query, 100, 500))), {
    runAs: 'members', docs: docs('List invitations, newest first', 200, S.paged(S.Invitation), { query: pageQuery(100, 500) }),
  }),
  tenantRoute('POST', '/v1/tenants/:tenantId/invitations', CorePermissions.manageMembers, async (scope, { body }) => {
    const b = asObject(body);
    return { status: 201, body: { data: await createInvitation(scope, { role: b.role, label: b.label, expiresInDays: b.expiresInDays }) } };
  }, { ...SENSITIVE, docs: docs('Create an invitation. The token is shown only in this answer', 201, S.one(S.InvitationCreated), { request: S.InvitationCreate }) }),
  tenantRoute('DELETE', '/v1/tenants/:tenantId/invitations/:id', CorePermissions.manageMembers, async (scope, { params }) => {
    await revokeInvitation(scope, params.id!);
    return { status: 204, body: null };
  }, { ...SENSITIVE, docs: docs('Revoke an invitation', 204, null) }),
];

/** Served only when the server has a job signing key. */
export const jobRoutes = (queue: JobQueue): readonly TenantRoute[] => [
  tenantRoute('GET', '/v1/tenants/:tenantId/jobs', CorePermissions.manageJobs, async (scope, { query }) =>
    asPage(await queue.list(scope, { ...parsePage(query, 100, 500), ...optionalQuery(query, 'status') })), {
    docs: docs('List background jobs, newest first', 200, S.paged(S.Job), {
      query: { ...pageQuery(100, 500), status: { description: 'Only jobs in this state.', schema: { type: 'string', enum: ['queued', 'running', 'completed', 'dead'] } } },
    }),
  }),
  tenantRoute('POST', '/v1/tenants/:tenantId/jobs/:id/requeue', CorePermissions.manageJobs, async (scope, { params }) => ({
    status: 200,
    body: { data: await queue.requeue(scope, params.id!) },
  }), { idempotent: true, docs: docs('Repeat a dead job with your own rights', 200, S.one(S.Job)) }),
  tenantRoute('POST', '/v1/tenants/:tenantId/contact-imports', P.write, async (scope, { body }) => ({
    status: 202,
    body: { data: await requestImport(scope, queue, asObject(body)) },
  }), { idempotent: true, docs: docs('Import contacts in the background, all or none', 202, S.one(S.JobAccepted), { request: S.ContactImport }) }),
];
