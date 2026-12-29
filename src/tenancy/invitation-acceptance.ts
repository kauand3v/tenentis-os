import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { isConnectionFailure } from '../db/pools.ts';
import { AuthorizationError, ConflictError, DatabaseUnavailableError, TenentisError } from '../errors.ts';
import { isTrustedPrincipal, type TrustedPrincipal } from '../identity/principal.ts';
import type { MembershipRole } from '../identity/roles.ts';
import { isUuid } from './context.ts';
import { hashOf } from './members.ts';

const TOKEN = /^tti_([0-9a-f]{32})_([A-Za-z0-9_-]{43})$/;

/** One answer for every reason, so that a guessed or old token reveals nothing. The reason is for logs. */
export class InvitationInvalidError extends TenentisError {
  readonly reason: string;
  constructor(reason: string) {
    super('invitation_invalid', 404, 'the invitation does not exist, was already used, or has expired');
    this.reason = reason;
  }
}

export interface AcceptedInvitation {
  readonly tenantId: string;
  readonly subjectId: string;
  readonly role: MembershipRole;
}

/**
 * Turns an invitation into a membership of the verified caller.
 *
 * It cannot use withTenantTransaction, because the caller is not a member yet.
 * The transaction sets the tenant named by the token and the caller's own
 * subject; the policies and triggers allow exactly one thing in it: consuming
 * a valid invitation of that tenant and creating the matching membership.
 */
export class InvitationAcceptance {
  readonly #membersPool: Pool;
  readonly #authzPool: Pool;

  constructor(pools: { readonly membersPool: Pool; readonly authzPool: Pool }) {
    this.#membersPool = pools.membersPool;
    this.#authzPool = pools.authzPool;
  }

  async accept(principal: TrustedPrincipal, token: unknown): Promise<AcceptedInvitation> {
    if (!isTrustedPrincipal(principal)) throw new AuthorizationError('principal was not issued by a verifier');
    const parts = typeof token === 'string' ? TOKEN.exec(token) : null;
    if (!parts) throw new InvitationInvalidError('malformed token');
    const tenantId = parts[1]!.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
    if (!isUuid(tenantId)) throw new InvitationInvalidError('malformed token');
    try {
      return await this.#attempt(principal, tenantId, token as string);
    } catch (error) {
      // Two first sign-ins of the same new person at once: one of them registered the subject. Look again.
      if ((error as { code?: string; constraint?: string }).code === '23505') return this.#attempt(principal, tenantId, token as string);
      throw error;
    }
  }

  async #attempt(principal: TrustedPrincipal, tenantId: string, token: string): Promise<AcceptedInvitation> {
    const unavailable = (error: unknown): never => {
      throw isConnectionFailure(error) ? new DatabaseUnavailableError(error) : error;
    };
    const known = await this.#authzPool
      .query<{ id: string; status: string }>('SELECT id, status FROM tenentis.subjects WHERE issuer = $1 AND external_id = $2', [principal.issuer, principal.subject])
      .catch(unavailable);
    if (known.rows[0] && known.rows[0].status !== 'active') throw new InvitationInvalidError('subject is disabled');
    const subjectId = known.rows[0]?.id ?? randomUUID();

    const client = await this.#membersPool.connect().catch(unavailable);
    let destroy = false;
    try {
      await client.query('BEGIN');
      const result = await this.#join(client, tenantId, subjectId, hashOf(token), known.rows[0] ? null : principal);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => (destroy = true));
      if (error instanceof TenentisError) throw error;
      if ((error as { code?: string }).code === '42501') throw new InvitationInvalidError((error as Error).message);
      throw error;
    } finally {
      client.release(destroy);
    }
  }

  async #join(client: PoolClient, tenantId: string, subjectId: string, tokenHash: Buffer, newcomer: TrustedPrincipal | null): Promise<AcceptedInvitation> {
    await client.query("SELECT set_config('tenentis.tenant_id', $1, true), set_config('tenentis.subject_id', $2, true)", [tenantId, subjectId]);
    const tenant = await client.query("SELECT 1 FROM tenentis.tenants WHERE id = $1 AND status = 'active'", [tenantId]);
    if (tenant.rowCount !== 1) throw new InvitationInvalidError('tenant is not active');
    // Checked before anything is written, so that a guessed token cannot register subjects.
    const invitation = await client.query<{ id: string }>(
      'SELECT id FROM tenentis.invitations WHERE tenant_id = $1 AND token_hash = $2 AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > now() FOR UPDATE',
      [tenantId, tokenHash],
    );
    const id = invitation.rows[0]?.id;
    if (!id) throw new InvitationInvalidError('no open invitation');
    if (newcomer) {
      await client.query('INSERT INTO tenentis.subjects (id, issuer, external_id) VALUES ($1, $2, $3)', [subjectId, newcomer.issuer, newcomer.subject]);
    }
    const existing = await client.query<{ status: string }>('SELECT status FROM tenentis.memberships WHERE tenant_id = $1 AND subject_id = $2', [tenantId, subjectId]);
    const status = existing.rows[0]?.status;
    if (status === 'active') throw new ConflictError('you are already a member of this tenant', 'already_member');
    if (status === 'suspended') throw new InvitationInvalidError('membership is suspended');

    const accepted = await client.query<{ role: MembershipRole }>('UPDATE tenentis.invitations SET accepted_by = $3 WHERE tenant_id = $1 AND id = $2 RETURNING role', [tenantId, id, subjectId]);
    const role = accepted.rows[0]!.role;
    if (status) {
      await client.query("UPDATE tenentis.memberships SET role = $3, status = 'active' WHERE tenant_id = $1 AND subject_id = $2", [tenantId, subjectId, role]);
    } else {
      await client.query("INSERT INTO tenentis.memberships (tenant_id, subject_id, role, status) VALUES ($1, $2, $3, 'active')", [tenantId, subjectId, role]);
    }
    await client.query(
      `INSERT INTO tenentis.audit_events (tenant_id, actor_kind, actor_subject_id, event_type, target_type, target_id, data)
       VALUES ($1, 'subject', $2, 'core.invitation.accepted', 'invitation', $3, jsonb_build_object('role', $4::text, 'newSubject', $5::boolean))`,
      [tenantId, subjectId, id, role, newcomer !== null],
    );
    return { tenantId, subjectId, role };
  }
}
