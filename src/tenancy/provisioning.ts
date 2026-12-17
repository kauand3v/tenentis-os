import type { Pool, PoolClient } from 'pg';
import { ValidationError } from '../errors.ts';
import { isMembershipRole, type MembershipRole, type MembershipStatus, MEMBERSHIP_STATUSES } from '../identity/roles.ts';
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

export interface Subject {
  id: string;
  issuer: string;
  external_id: string;
  status: 'active' | 'disabled';
}

const SLUG = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/;
const TENANT_STATUSES: readonly TenantStatus[] = ['provisioning', 'active', 'suspended', 'archived'];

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
    return this.#tx(async (c) => {
      const { rows } = await c.query<Tenant>(
        `INSERT INTO tenentis.tenants (slug, display_name, status) VALUES ($1, $2, $3)
         RETURNING id, slug, display_name, status`,
        [input.slug, input.displayName, input.status ?? 'active'],
      );
      const tenant = rows[0]!;
      await this.#audit(c, tenant.id, 'core.tenant.created', 'tenant', tenant.id, { slug: tenant.slug });
      return tenant;
    });
  }

  async setTenantStatus(tenantId: string, status: TenantStatus): Promise<Tenant> {
    assertUuid(tenantId, 'tenant id');
    if (!TENANT_STATUSES.includes(status)) throw new ValidationError([`invalid tenant status "${status}"`]);
    return this.#tx(async (c) => {
      // The lifecycle trigger rejects invalid transitions.
      const { rows } = await c.query<Tenant & { previous: TenantStatus }>(
        `UPDATE tenentis.tenants t SET status = $2
           FROM (SELECT id, status AS previous FROM tenentis.tenants WHERE id = $1 FOR UPDATE) p
          WHERE t.id = p.id
          RETURNING t.id, t.slug, t.display_name, t.status, p.previous`,
        [tenantId, status],
      );
      const row = rows[0];
      if (!row) throw new ValidationError(['tenant not found']);
      await this.#audit(c, tenantId, 'core.tenant.status_changed', 'tenant', tenantId, { from: row.previous, to: status });
      return { id: row.id, slug: row.slug, display_name: row.display_name, status: row.status };
    });
  }

  /** Registers (or returns) the subject for an issuer-scoped external identity. */
  async ensureSubject(input: { issuer: string; externalId: string; displayName?: string }): Promise<Subject> {
    if (!input.issuer || !input.externalId) throw new ValidationError(['issuer and externalId are required']);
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
      const { rowCount } = await c.query(`UPDATE tenentis.subjects SET status = $2 WHERE id = $1`, [subjectId, status]);
      if (rowCount !== 1) throw new ValidationError(['subject not found']);
      await this.#audit(c, null, 'core.subject.status_changed', 'subject', subjectId, { to: status });
    });
  }

  async grantMembership(input: { tenantId: string; subjectId: string; role: MembershipRole }): Promise<void> {
    assertUuid(input.tenantId, 'tenant id');
    assertUuid(input.subjectId, 'subject id');
    if (!isMembershipRole(input.role)) throw new ValidationError([`invalid role "${String(input.role)}"`]);
    await this.#tx(async (c) => {
      await c.query(
        `INSERT INTO tenentis.memberships (tenant_id, subject_id, role, status) VALUES ($1, $2, $3, 'active')
         ON CONFLICT (tenant_id, subject_id) DO UPDATE SET role = EXCLUDED.role, status = 'active'`,
        [input.tenantId, input.subjectId, input.role],
      );
      await this.#audit(c, input.tenantId, 'core.membership.granted', 'subject', input.subjectId, { role: input.role });
    });
  }

  async setMembershipStatus(tenantId: string, subjectId: string, status: MembershipStatus): Promise<void> {
    assertUuid(tenantId, 'tenant id');
    assertUuid(subjectId, 'subject id');
    if (!MEMBERSHIP_STATUSES.includes(status)) throw new ValidationError([`invalid membership status "${status}"`]);
    await this.#tx(async (c) => {
      const { rowCount } = await c.query(
        `UPDATE tenentis.memberships SET status = $3 WHERE tenant_id = $1 AND subject_id = $2`,
        [tenantId, subjectId, status],
      );
      if (rowCount !== 1) throw new ValidationError(['membership not found']);
      await this.#audit(c, tenantId, 'core.membership.status_changed', 'subject', subjectId, { to: status });
    });
  }

  async #tx<T>(work: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.#adminPool.connect();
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
