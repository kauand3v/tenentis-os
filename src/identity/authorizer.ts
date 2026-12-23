import type { Pool } from 'pg';
import { isConnectionFailure } from '../db/pools.ts';
import { AuthorizationError, DatabaseUnavailableError } from '../errors.ts';
import { issueAuthorizedContext, isUuid, type AuthorizedTenantContext } from '../tenancy/context.ts';
import { isTrustedPrincipal, type TrustedPrincipal } from './principal.ts';
import { isMembershipRole } from './roles.ts';

/**
 * Turns (trusted principal, requested tenant) into an AuthorizedTenantContext,
 * or throws AuthorizationError.
 *
 * Runs on the dedicated `tenentis_authz` pool: a SELECT-only role that can read
 * tenants, subjects and memberships and nothing else. The application role
 * cannot read other tenants' memberships, so authorization cannot be done with
 * the app pool by mistake.
 *
 * The requested tenant id is client input (route parameter, selector). It is
 * only ever used as a lookup key here; possession of it proves nothing.
 */
export interface TenantAuthorizer {
  authorize(principal: TrustedPrincipal, requestedTenantId: string): Promise<AuthorizedTenantContext>;
}

/**
 * Re-checks a subject that was already authorized once, e.g. when a queued job
 * finally runs. Same rules as TenantAuthorizer; the subject is named by its
 * internal id, which must come from a trusted source.
 */
export interface SubjectAuthorizer {
  authorizeSubject(subjectId: string, requestedTenantId: string): Promise<AuthorizedTenantContext>;
}

interface MembershipRow {
  subject_id: string;
  subject_status: string;
  role: string;
  membership_status: string;
  tenant_status: string;
}

const MEMBERSHIP_COLUMNS = `
  SELECT s.id     AS subject_id,
         s.status AS subject_status,
         m.role,
         m.status AS membership_status,
         t.status AS tenant_status
    FROM tenentis.subjects s
    JOIN tenentis.memberships m ON m.subject_id = s.id
    JOIN tenentis.tenants t     ON t.id = m.tenant_id`;

const BY_PRINCIPAL = `${MEMBERSHIP_COLUMNS} WHERE s.issuer = $1 AND s.external_id = $2 AND m.tenant_id = $3`;
const BY_SUBJECT = `${MEMBERSHIP_COLUMNS} WHERE s.id = $1 AND m.tenant_id = $2`;

export class MembershipAuthorizer implements TenantAuthorizer, SubjectAuthorizer {
  readonly #authzPool: Pool;

  constructor(authzPool: Pool) {
    this.#authzPool = authzPool;
  }

  async authorize(principal: TrustedPrincipal, requestedTenantId: string): Promise<AuthorizedTenantContext> {
    if (!isTrustedPrincipal(principal)) throw new AuthorizationError('principal was not issued by a verifier');
    if (!isUuid(requestedTenantId)) throw new AuthorizationError('requested tenant id is not a valid UUID');

    return this.#resolve(BY_PRINCIPAL, [principal.issuer, principal.subject, requestedTenantId], requestedTenantId);
  }

  async authorizeSubject(subjectId: string, requestedTenantId: string): Promise<AuthorizedTenantContext> {
    if (!isUuid(subjectId)) throw new AuthorizationError('subject id is not a valid UUID');
    if (!isUuid(requestedTenantId)) throw new AuthorizationError('requested tenant id is not a valid UUID');
    return this.#resolve(BY_SUBJECT, [subjectId, requestedTenantId], requestedTenantId);
  }

  async #resolve(query: string, values: readonly string[], requestedTenantId: string): Promise<AuthorizedTenantContext> {
    const { rows } = await this.#authzPool.query<MembershipRow>(query, [...values]).catch((error: unknown) => {
      throw isConnectionFailure(error) ? new DatabaseUnavailableError(error) : error;
    });
    const row = rows[0];

    if (!row) throw new AuthorizationError('no membership');
    if (row.subject_status !== 'active') throw new AuthorizationError(`subject is ${row.subject_status}`);
    if (row.tenant_status !== 'active') throw new AuthorizationError(`tenant is ${row.tenant_status}`);
    if (row.membership_status !== 'active') throw new AuthorizationError(`membership is ${row.membership_status}`);
    if (!isMembershipRole(row.role)) throw new AuthorizationError('unknown membership role');

    return issueAuthorizedContext({ tenantId: requestedTenantId, subjectId: row.subject_id, role: row.role });
  }
}
