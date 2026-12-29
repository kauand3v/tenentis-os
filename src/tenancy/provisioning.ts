import type { Pool, PoolClient } from 'pg';
import { isConnectionFailure } from '../db/pools.ts';
import { ConflictError, DatabaseUnavailableError, ValidationError } from '../errors.ts';
import { isMembershipRole, type MembershipRole, type MembershipStatus, MEMBERSHIP_STATUSES } from '../identity/roles.ts';
import { hasUnstorableText, UNSTORABLE_TEXT } from '../text.ts';
import { assertUuid } from './context.ts';

/**
 * Platform provisioning: tenant lifecycle, subjects and memberships.
 *
 * Runs on the `tenentis_admin` pool, a privileged-but-not-superuser role that
 * can manage core tenancy tables and append platform audit events, and has no
 * access at all to module business data. Every mutation writes an audit event
 * in the same transaction, attributed to `actorLabel` (the operator or system
 * job performing it).
 *
 * This is NOT a tenant-facing API. Expose it only to trusted operators.
 */
export type TenantStatus = 'provisioning' | 'active' | 'suspended' | 'archived';

export interface Tenant {
  id: string;
  slug: string;
  display_name: string;
  status: TenantStatus;
}

export interface TenantDetails extends Tenant {
  created_at: Date;
  archived_at: Date | null;
  erased_at: Date | null;
  active_members: number;
  active_owners: number;
}

export interface Subject {
  id: string;
  issuer: string;
  external_id: string;
  status: 'active' | 'disabled';
}

const SLUG = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/;
const TENANT_STATUSES: readonly TenantStatus[] = ['provisioning', 'active', 'suspended', 'archived'];

const TENANT_DETAILS = `
  SELECT t.id, t.slug, t.display_name, t.status, t.created_at, t.archived_at, t.erased_at,
         count(m.subject_id) FILTER (WHERE m.status = 'active')::int AS active_members,
         count(m.subject_id) FILTER (WHERE m.status = 'active' AND m.role = 'owner')::int AS active_owners
    FROM tenentis.tenants t LEFT JOIN tenentis.memberships m ON m.tenant_id = t.id`;

/** The lifecycle trigger refuses a transition with check_violation; its message names only states. */
async function lifecycle<T>(query: Promise<T>): Promise<T> {
  try {
    return await query;
  } catch (error) {
    if ((error as { code?: string }).code === '23514') throw new ConflictError((error as Error).message, 'invalid_transition');
    throw error;
  }
}

export class TenantProvisioning {
  readonly #adminPool: Pool;
  readonly #actorLabel: string;

  constructor(adminPool: Pool, actorLabel: string) {
    if (!actorLabel || actorLabel.length > 200) throw new Error('actorLabel is required (max 200 chars)');
    this.#adminPool = adminPool;
    this.#actorLabel = actorLabel;
  }

  async createTenant(input: { slug: string; displayName: string; status?: 'provisioning' | 'active' }): Promise<Tenant> {
    if (!SLUG.test(input.slug)) throw new ValidationError(['slug must be 3-63 chars of a-z, 0-9 and "-"']);
    if (!input.displayName || input.displayName.length > 200) throw new ValidationError(['displayName is required']);
    if (hasUnstorableText(input.displayName)) throw new ValidationError([UNSTORABLE_TEXT]);
    return this.#tx(async (c) => {
      const { rows } = await c.query<Tenant>(
        `INSERT INTO tenentis.tenants (slug, display_name, status) VALUES ($1, $2, $3)
         ON CONFLICT (slug) DO NOTHING
         RETURNING id, slug, display_name, status`,
        [input.slug, input.displayName, input.status ?? 'active'],
      );
      const tenant = rows[0];
      if (!tenant) throw new ConflictError(`the slug "${input.slug}" is already taken`, 'slug_taken');
      await this.#audit(c, tenant.id, 'core.tenant.created', 'tenant', tenant.id, { slug: tenant.slug });
      return tenant;
    });
  }

  async setTenantStatus(tenantId: string, status: TenantStatus): Promise<Tenant> {
    assertUuid(tenantId, 'tenant id');
    if (!TENANT_STATUSES.includes(status)) throw new ValidationError([`invalid tenant status "${status}"`]);
    return this.#tx(async (c) => {
      // The lifecycle trigger rejects invalid transitions.
      const { rows } = await lifecycle(c.query<Tenant & { previous: TenantStatus }>(
        `UPDATE tenentis.tenants t SET status = $2
           FROM (SELECT id, status AS previous FROM tenentis.tenants WHERE id = $1 FOR UPDATE) p
          WHERE t.id = p.id
          RETURNING t.id, t.slug, t.display_name, t.status, p.previous`,
        [tenantId, status],
      ));
      const row = rows[0];
      if (!row) throw new ValidationError(['tenant not found']);
      await this.#audit(c, tenantId, 'core.tenant.status_changed', 'tenant', tenantId, { from: row.previous, to: status });
      return { id: row.id, slug: row.slug, display_name: row.display_name, status: row.status };
    });
  }

  /** Tenants with their number of active members, newest first. */
  async listTenants(options: { status?: TenantStatus; limit?: number } = {}): Promise<TenantDetails[]> {
    const limit = Math.min(Math.max(1, Math.trunc(options.limit ?? 100)), 1000);
    return this.#read<TenantDetails>(`${TENANT_DETAILS} WHERE $1::text IS NULL OR t.status = $1 GROUP BY t.id ORDER BY t.created_at DESC, t.id LIMIT $2`, [options.status ?? null, limit]);
  }

  /** Finds a tenant by id or slug. */
  async findTenant(idOrSlug: string): Promise<TenantDetails | undefined> {
    return (await this.#read<TenantDetails>(`${TENANT_DETAILS} WHERE t.id::text = $1 OR t.slug = $1 GROUP BY t.id`, [idOrSlug]))[0];
  }

  async listMembers(tenantId: string): Promise<{ subject_id: string; issuer: string; external_id: string; role: MembershipRole; status: MembershipStatus; subject_status: string }[]> {
    assertUuid(tenantId, 'tenant id');
    return this.#read(
      `SELECT m.subject_id, s.issuer, s.external_id, m.role, m.status, s.status AS subject_status
         FROM tenentis.memberships m JOIN tenentis.subjects s ON s.id = m.subject_id
        WHERE m.tenant_id = $1 ORDER BY m.created_at, m.subject_id`,
      [tenantId],
    );
  }

  /** The subject of an external identity, if it is known. */
  async findSubject(issuer: string, externalId: string): Promise<Subject | undefined> {
    return (await this.#read<Subject>(`SELECT id, issuer, external_id, status FROM tenentis.subjects WHERE issuer = $1 AND external_id = $2`, [issuer, externalId]))[0];
  }

  /** Registers (or returns) the subject for an issuer-scoped external identity. */
  async ensureSubject(input: { issuer: string; externalId: string; displayName?: string }): Promise<Subject> {
    if (!input.issuer || !input.externalId) throw new ValidationError(['issuer and externalId are required']);
    if (hasUnstorableText([input.issuer, input.externalId, input.displayName])) throw new ValidationError([UNSTORABLE_TEXT]);
    return this.#tx(async (c) => {
      const { rows } = await c.query<Subject & { inserted: boolean }>(
        `INSERT INTO tenentis.subjects (issuer, external_id, display_name) VALUES ($1, $2, $3)
         ON CONFLICT (issuer, external_id) DO UPDATE SET display_name = COALESCE(EXCLUDED.display_name, tenentis.subjects.display_name)
         RETURNING id, issuer, external_id, status, (xmax = 0) AS inserted`,
        [input.issuer, input.externalId, input.displayName ?? null],
      );
      const row = rows[0]!;
      if (row.inserted) await this.#audit(c, null, 'core.subject.registered', 'subject', row.id, { issuer: row.issuer });
      return { id: row.id, issuer: row.issuer, external_id: row.external_id, status: row.status };
    });
  }

  async setSubjectStatus(subjectId: string, status: 'active' | 'disabled'): Promise<void> {
    assertUuid(subjectId, 'subject id');
    await this.#tx(async (c) => {
      const { rows } = await c.query<{ previous: string }>(
        `UPDATE tenentis.subjects s SET status = $2
           FROM (SELECT id, status AS previous FROM tenentis.subjects WHERE id = $1 FOR UPDATE) p
          WHERE s.id = p.id RETURNING p.previous`,
        [subjectId, status],
      );
      if (!rows[0]) throw new ValidationError(['subject not found']);
      await this.#audit(c, null, 'core.subject.status_changed', 'subject', subjectId, { from: rows[0].previous, to: status });
    });
  }

  /**
   * Removes who a disabled person is: the external identity and the name. The
   * row stays, because records and audit events refer to its id. If the person
   * signs in again, they are a new subject without any membership.
   */
  async anonymizeSubject(subjectId: string): Promise<void> {
    assertUuid(subjectId, 'subject id');
    await this.#tx(async (c) => {
      const { rows } = await c.query<{ status: string; active: boolean }>(
        `SELECT s.status, EXISTS (SELECT 1 FROM tenentis.memberships m WHERE m.subject_id = s.id AND m.status <> 'revoked') AS active
           FROM tenentis.subjects s WHERE s.id = $1 FOR UPDATE OF s`,
        [subjectId],
      );
      if (!rows[0]) throw new ValidationError(['subject not found']);
      if (rows[0].status !== 'disabled') throw new ConflictError('disable the subject first');
      if (rows[0].active) throw new ConflictError('revoke the memberships of the subject first');
      await c.query(`UPDATE tenentis.subjects SET issuer = 'erased', external_id = id::text, display_name = NULL WHERE id = $1`, [subjectId]);
      await this.#audit(c, null, 'core.subject.anonymized', 'subject', subjectId, {});
    });
  }

  async grantMembership(input: { tenantId: string; subjectId: string; role: MembershipRole }): Promise<void> {
    assertUuid(input.tenantId, 'tenant id');
    assertUuid(input.subjectId, 'subject id');
    if (!isMembershipRole(input.role)) throw new ValidationError([`invalid role "${String(input.role)}"`]);
    await this.#tx(async (c) => {
      const before = await this.#membership(c, input.tenantId, input.subjectId);
      await c.query(
        `INSERT INTO tenentis.memberships (tenant_id, subject_id, role, status) VALUES ($1, $2, $3, 'active')
         ON CONFLICT (tenant_id, subject_id) DO UPDATE SET role = EXCLUDED.role, status = 'active'`,
        [input.tenantId, input.subjectId, input.role],
      );
      await this.#audit(c, input.tenantId, 'core.membership.granted', 'subject', input.subjectId, { role: input.role, previousRole: before?.role ?? null, previousStatus: before?.status ?? null });
    });
  }

  async setMembershipStatus(tenantId: string, subjectId: string, status: MembershipStatus): Promise<void> {
    assertUuid(tenantId, 'tenant id');
    assertUuid(subjectId, 'subject id');
    if (!MEMBERSHIP_STATUSES.includes(status)) throw new ValidationError([`invalid membership status "${status}"`]);
    await this.#tx(async (c) => {
      const before = await this.#membership(c, tenantId, subjectId);
      if (!before) throw new ValidationError(['membership not found']);
      await c.query(`UPDATE tenentis.memberships SET status = $3 WHERE tenant_id = $1 AND subject_id = $2`, [tenantId, subjectId, status]);
      await this.#audit(c, tenantId, 'core.membership.status_changed', 'subject', subjectId, { from: before.status, to: status });
    });
  }

  async #membership(c: PoolClient, tenantId: string, subjectId: string): Promise<{ role: MembershipRole; status: MembershipStatus } | undefined> {
    const { rows } = await c.query<{ role: MembershipRole; status: MembershipStatus }>(
      `SELECT role, status FROM tenentis.memberships WHERE tenant_id = $1 AND subject_id = $2 FOR UPDATE`,
      [tenantId, subjectId],
    );
    return rows[0];
  }

  async #read<R extends object>(text: string, values: unknown[]): Promise<R[]> {
    const { rows } = await this.#adminPool.query(text, values).catch((error: unknown) => {
      throw isConnectionFailure(error) ? new DatabaseUnavailableError(error) : error;
    });
    return rows as R[];
  }

  async #tx<T>(work: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.#adminPool.connect().catch((error: unknown) => {
      throw isConnectionFailure(error) ? new DatabaseUnavailableError(error) : error;
    });
    let destroy = false;
    try {
      await client.query('BEGIN');
      const result = await work(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      try {
        await client.query('ROLLBACK');
      } catch {
        destroy = true;
      }
      throw error;
    } finally {
      client.release(destroy);
    }
  }

  async #audit(
    client: PoolClient,
    tenantId: string | null,
    eventType: string,
    targetType: string,
    targetId: string,
    data: Record<string, unknown>,
  ): Promise<void> {
    await client.query(
      `INSERT INTO tenentis.audit_events (tenant_id, actor_kind, actor_label, event_type, target_type, target_id, data)
       VALUES ($1, 'platform_admin', $2, $3, $4, $5, $6::jsonb)`,
      [tenantId, this.#actorLabel, eventType, targetType, targetId, JSON.stringify(data)],
    );
  }
}
