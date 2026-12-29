/**
 * Membership roles and permission checks.
 *
 * Roles are ordered. A permission declares the minimum role that holds it, so
 * modules can add permissions without editing a central matrix.
 */

export const MEMBERSHIP_ROLES = ['viewer', 'member', 'admin', 'owner'] as const;
export type MembershipRole = (typeof MEMBERSHIP_ROLES)[number];

export const MEMBERSHIP_STATUSES = ['invited', 'active', 'suspended', 'revoked'] as const;
export type MembershipStatus = (typeof MEMBERSHIP_STATUSES)[number];

export function isMembershipRole(value: unknown): value is MembershipRole {
  return typeof value === 'string' && (MEMBERSHIP_ROLES as readonly string[]).includes(value);
}

export function roleRank(role: MembershipRole): number {
  return MEMBERSHIP_ROLES.indexOf(role);
}

export interface PermissionDefinition {
  /** Namespaced key, e.g. "contacts.read". */
  readonly key: string;
  readonly minimumRole: MembershipRole;
  readonly description?: string;
}

const PERMISSION_KEY = /^[a-z][a-z0-9_]*\.[a-z][a-z0-9_.]*$/;

export function definePermission(
  key: string,
  minimumRole: MembershipRole,
  description?: string,
): PermissionDefinition {
  if (!PERMISSION_KEY.test(key)) throw new Error(`invalid permission key "${key}"`);
  if (!isMembershipRole(minimumRole)) throw new Error(`invalid role for permission "${key}"`);
  return Object.freeze(description === undefined ? { key, minimumRole } : { key, minimumRole, description });
}

export function roleGrants(role: MembershipRole, permission: PermissionDefinition): boolean {
  return roleRank(role) >= roleRank(permission.minimumRole);
}

/** Core permissions owned by the foundation itself. */
export const CorePermissions = Object.freeze({
  manageFields: definePermission('core.fields.manage', 'admin', 'Define tenant extension fields'),
  readFields: definePermission('core.fields.read', 'viewer', 'Read tenant extension field definitions'),
  readAudit: definePermission('core.audit.read', 'admin', 'Read tenant audit events'),
  readMembers: definePermission('core.members.read', 'member', 'See who has access to the tenant'),
  leaveTenant: definePermission('core.members.leave', 'viewer', 'Give up the own membership'),
  manageMembers: definePermission('core.members.manage', 'admin', 'Invite, change and revoke members'),
  manageJobs: definePermission('core.jobs.manage', 'admin', 'See background jobs and repeat failed ones'),
});
