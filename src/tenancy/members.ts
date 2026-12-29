import { createHash, randomBytes } from 'node:crypto';
import { recordAuditEvent } from '../audit/audit.ts';
import { readPage, type Page, type PageRequest } from '../db/page.ts';
import { sql } from '../db/sql.ts';
import type { TenantScope } from '../db/tenant-transaction.ts';
import { AuthorizationError, ConflictError, NotFoundError, ValidationError } from '../errors.ts';
import { CorePermissions, isMembershipRole, roleGrants, type MembershipRole, type PermissionDefinition } from '../identity/roles.ts';
import { hasUnstorableText, UNSTORABLE_TEXT } from '../text.ts';
import { isUuid } from './context.ts';

/**
 * Member management by the tenant itself.
 *
 * Runs as `tenentis_members`, a role that reaches one tenant at a time and has
 * no access to business data. The rules (who may change whom, the last owner,
 * joining only by invitation) are enforced by triggers in migration 0005. The
 * checks here give better messages; they are not the protection.
 *
 * Joining is in invitation-acceptance.ts. Every function here runs inside
 * withTenantTransaction on the members pool, and records its audit event in the
 * same transaction.
 */
export interface MemberRow {
  subject_id: string;
  display_name: string | null;
  role: MembershipRole;
  status: string;
  created_at: Date;
  updated_at: Date;
}

export interface InvitationRow {
  id: string;
  role: MembershipRole;
  label: string | null;
  status: 'pending' | 'accepted' | 'revoked' | 'expired';
  created_by: string;
  created_at: Date;
  expires_at: Date;
  accepted_by: string | null;
}

export const DEFAULT_INVITATION_DAYS = 7;
export const MAX_INVITATION_DAYS = 30;

/** @internal Not part of the public API. */
export const hashOf = (token: string): Buffer => createHash('sha256').update(token).digest();

function need(scope: TenantScope, permission: PermissionDefinition): void {
  if (!roleGrants(scope.role, permission)) throw new AuthorizationError(`missing permission ${permission.key}`);
}

/** Translates the refusals of the triggers in migration 0005. */
async function guarded<T>(work: Promise<T>): Promise<T> {
  try {
    return await work;
  } catch (error) {
    const { code, message } = error as { code?: string; message: string };
    if (code === 'TN001') throw new ConflictError('a tenant needs at least one active owner', 'last_owner');
    if (code === '42501') throw new AuthorizationError(message);
    throw error;
  }
}

export async function listMembers(scope: TenantScope, page: PageRequest = {}): Promise<Page<MemberRow>> {
  need(scope, CorePermissions.readMembers);
  return readPage<MemberRow>(scope, {
    sort: 'created', direction: 'asc', key: sql`m.created_at`, keyType: 'timestamp', id: sql`m.subject_id`,
    columns: sql`m.subject_id, s.display_name, m.role, m.status, m.created_at, m.updated_at`,
    from: sql`tenentis.memberships m JOIN tenentis.subjects s ON s.id = m.subject_id`,
    where: [sql`m.status <> 'revoked'`],
  }, page, { fallback: 100, max: 500 });
}

/** Changes the role, or suspends and reactivates. Nobody can change their own access. */
export async function updateMember(scope: TenantScope, subjectId: string, change: { role?: unknown; status?: unknown }): Promise<MemberRow> {
  need(scope, CorePermissions.manageMembers);
  if (!isUuid(subjectId)) throw new NotFoundError();
  const issues: string[] = [];
  if (change.role === undefined && change.status === undefined) issues.push('role or status is required');
  if (change.role !== undefined && !isMembershipRole(change.role)) issues.push('role must be owner, admin, member or viewer');
  if (change.status !== undefined && change.status !== 'active' && change.status !== 'suspended') issues.push('status must be active or suspended');
  if (issues.length) throw new ValidationError(issues);
  return changeMembership(scope, subjectId, (change.role as string | undefined) ?? null, (change.status as string | undefined) ?? null);
}

/** Ends a membership. With the caller's own id it means leaving the tenant. */
export async function revokeMember(scope: TenantScope, subjectId: string): Promise<void> {
  need(scope, subjectId === scope.subjectId ? CorePermissions.leaveTenant : CorePermissions.manageMembers);
  if (!isUuid(subjectId)) throw new NotFoundError();
  await changeMembership(scope, subjectId, null, 'revoked');
}

async function changeMembership(scope: TenantScope, subjectId: string, role: string | null, status: string | null): Promise<MemberRow> {
  const before = await scope.db.one<{ role: string; status: string }>(sql`
    SELECT role, status FROM tenentis.memberships WHERE subject_id = ${subjectId} AND status <> 'revoked' FOR UPDATE`);
  if (!before) throw new NotFoundError('member not found');
  await guarded(scope.db.query(sql`
    UPDATE tenentis.memberships SET role = COALESCE(${role}, role), status = COALESCE(${status}, status)
     WHERE subject_id = ${subjectId}`));
  await recordAuditEvent(scope, {
    eventType: status === 'revoked' ? 'core.membership.revoked' : 'core.membership.changed',
    targetType: 'subject',
    targetId: subjectId,
    data: { from: before, to: { role: role ?? before.role, status: status ?? before.status }, self: subjectId === scope.subjectId },
  });
  const row = await scope.db.one<MemberRow>(sql`
    SELECT m.subject_id, s.display_name, m.role, m.status, m.created_at, m.updated_at
      FROM tenentis.memberships m JOIN tenentis.subjects s ON s.id = m.subject_id WHERE m.subject_id = ${subjectId}`);
  return row!;
}

const INVITATION_COLUMNS = sql`id, role, label, created_by, created_at, expires_at, accepted_by,
  CASE WHEN accepted_at IS NOT NULL THEN 'accepted' WHEN revoked_at IS NOT NULL THEN 'revoked'
       WHEN expires_at <= now() THEN 'expired' ELSE 'pending' END AS status`;

export async function listInvitations(scope: TenantScope, page: PageRequest = {}): Promise<Page<InvitationRow>> {
  need(scope, CorePermissions.manageMembers);
  return readPage<InvitationRow>(scope, {
    sort: '-created', direction: 'desc', key: sql`created_at`, keyType: 'timestamp', id: sql`id`, columns: INVITATION_COLUMNS, from: sql`tenentis.invitations`,
  }, page, { fallback: 100, max: 500 });
}

/**
 * The token is returned here and nowhere else. Whoever holds it can join with
 * the given role, once, until it expires: send it only to the invited person.
 */
export async function createInvitation(
  scope: TenantScope,
  input: { role: unknown; label?: unknown; expiresInDays?: unknown },
): Promise<InvitationRow & { token: string }> {
  need(scope, CorePermissions.manageMembers);
  const issues: string[] = [];
  const days = input.expiresInDays ?? DEFAULT_INVITATION_DAYS;
  if (!isMembershipRole(input.role) || input.role === 'owner') issues.push('role must be admin, member or viewer; an owner can promote a member later');
  if (!Number.isInteger(days) || (days as number) < 1 || (days as number) > MAX_INVITATION_DAYS) issues.push(`expiresInDays must be a whole number from 1 to ${MAX_INVITATION_DAYS}`);
  if (input.label !== undefined && (typeof input.label !== 'string' || input.label.length < 1 || input.label.length > 200)) issues.push('label must be 1-200 characters');
  if (hasUnstorableText(input.label)) issues.push(UNSTORABLE_TEXT);
  if (issues.length) throw new ValidationError(issues);

  const token = `tti_${scope.tenantId.replaceAll('-', '')}_${randomBytes(32).toString('base64url')}`;
  const row = await guarded(scope.db.one<InvitationRow>(sql`
    INSERT INTO tenentis.invitations (role, label, token_hash, expires_at)
    VALUES (${input.role as string}, ${(input.label as string | undefined) ?? null}, ${hashOf(token)}, now() + make_interval(days => ${days as number}))
    RETURNING ${INVITATION_COLUMNS}`));
  await recordAuditEvent(scope, { eventType: 'core.invitation.created', targetType: 'invitation', targetId: row!.id, data: { role: row!.role, expiresInDays: days } });
  return { ...row!, token };
}

export async function revokeInvitation(scope: TenantScope, id: string): Promise<void> {
  need(scope, CorePermissions.manageMembers);
  if (!isUuid(id)) throw new NotFoundError();
  const row = await guarded(scope.db.one(sql`
    UPDATE tenentis.invitations SET revoked_at = now() WHERE id = ${id} AND accepted_at IS NULL AND revoked_at IS NULL RETURNING id`));
  if (!row) throw new NotFoundError('open invitation not found');
  await recordAuditEvent(scope, { eventType: 'core.invitation.revoked', targetType: 'invitation', targetId: id });
}
