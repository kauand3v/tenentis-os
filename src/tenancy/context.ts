import { TenantContextError } from '../errors.ts';
import { isMembershipRole, type MembershipRole } from '../identity/roles.ts';

/**
 * An authorized tenant context: the result of verifying that a trusted
 * principal holds an active membership in an active tenant.
 *
 * Only `issueAuthorizedContext` creates these, and only the membership
 * authorizer calls it. withTenantTransaction refuses any other object, so a
 * tenant id parsed from a header, body or route can never be turned into a
 * database tenant context without passing through authorization.
 */
export interface AuthorizedTenantContext {
  readonly tenantId: string;
  readonly subjectId: string;
  readonly role: MembershipRole;
}

const authorized = new WeakSet<object>();

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID.test(value);
}

export function assertUuid(value: unknown, what: string): asserts value is string {
  if (!isUuid(value)) throw new TenantContextError(`${what} must be a lowercase UUID`);
}

/** @internal Called only by MembershipAuthorizer after a successful check. */
export function issueAuthorizedContext(input: {
  tenantId: string;
  subjectId: string;
  role: MembershipRole;
}): AuthorizedTenantContext {
  assertUuid(input.tenantId, 'tenant id');
  assertUuid(input.subjectId, 'subject id');
  if (!isMembershipRole(input.role)) throw new TenantContextError('invalid membership role');
  const ctx = Object.freeze({ tenantId: input.tenantId, subjectId: input.subjectId, role: input.role });
  authorized.add(ctx);
  return ctx;
}

export function assertAuthorizedContext(value: unknown): asserts value is AuthorizedTenantContext {
  if (typeof value !== 'object' || value === null || !authorized.has(value)) {
    throw new TenantContextError('tenant context is missing or was not issued by the membership authorizer');
  }
}
