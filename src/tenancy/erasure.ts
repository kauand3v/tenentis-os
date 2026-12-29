import type { Pool, PoolClient } from 'pg';
import { ConflictError, NotFoundError, ValidationError } from '../errors.ts';
import { assertUuid } from './context.ts';

/**
 * Deletes everything a tenant stored, after the tenant was archived and the
 * retention period passed.
 *
 * Runs as `tenentis_eraser`. Its policies let it see and delete rows of one
 * tenant, only while that tenant is archived, and only after 7 days. That floor
 * is in the database; the default here is 30 days.
 *
 * What stays: the tenant's id with its dates (so the id is never reused and the
 * deletion can be proven) and the audit trail, which holds ids and event types.
 * What this cannot reach: backups, write-ahead logs, replicas and exports. They
 * expire by their own retention (docs/v020/TENANT_LIFECYCLE.md).
 */
export const DEFAULT_RETENTION_DAYS = 30;
export const MINIMUM_RETENTION_DAYS = 7;

export interface ErasurePlan {
  readonly tenantId: string;
  readonly slug: string;
  readonly archivedAt: Date | null;
  /** When the default or requested retention ends. */
  readonly erasableFrom: Date | null;
  readonly erasable: boolean;
  readonly erased: boolean;
  /** Rows per table, in deletion order. Empty until the 7-day floor has passed, because the role cannot see them. */
  readonly rows: Readonly<Record<string, number>>;
}

export interface ErasureResult {
  readonly tenantId: string;
  /** Rows deleted per table. */
  readonly deleted: Readonly<Record<string, number>>;
}

/** Audit events are kept on purpose; see above. */
const KEPT = new Set(['tenentis.audit_events']);

export class TenantEraser {
  readonly #pool: Pool;
  readonly #actorLabel: string;

  constructor(eraserPool: Pool, actorLabel: string) {
    if (!actorLabel || actorLabel.length > 200) throw new Error('actorLabel is required (max 200 chars)');
    this.#pool = eraserPool;
    this.#actorLabel = actorLabel;
  }

  async plan(tenantId: string, retentionDays = DEFAULT_RETENTION_DAYS): Promise<ErasurePlan> {
    return this.#tx(tenantId, async (c) => this.#plan(c, tenantId, retentionDays));
  }

  /**
   * One transaction: either everything is gone and recorded, or nothing
   * changed. Counts are taken again before COMMIT and must all be zero.
   */
  async erase(input: { tenantId: string; confirmSlug: string; retentionDays?: number }): Promise<ErasureResult> {
    const { tenantId, confirmSlug, retentionDays = DEFAULT_RETENTION_DAYS } = input;
    return this.#tx(tenantId, async (c) => {
      const plan = await this.#plan(c, tenantId, retentionDays);
      if (plan.erased) throw new ConflictError('the tenant was already erased', 'already_erased');
      if (confirmSlug !== plan.slug) throw new ValidationError(['the confirmation does not match the slug of this tenant']);
      if (!plan.erasable) {
        throw new ConflictError(plan.erasableFrom ? `the tenant can be erased from ${plan.erasableFrom.toISOString()}` : 'archive the tenant first', 'not_erasable');
      }
      const deleted: Record<string, number> = {};
      for (const table of Object.keys(plan.rows)) {
        const { rows } = await c.query<{ n: string }>('SELECT tenentis.delete_tenant_rows($1::regclass) AS n', [table]);
        deleted[table] = Number(rows[0]!.n);
      }
      for (const [table, left] of Object.entries(await this.#count(c, Object.keys(plan.rows)))) {
        if (left !== 0) throw new Error(`${left} row(s) of the tenant remain in ${table}; nothing was erased`);
      }
      const marked = await c.query(
        "UPDATE tenentis.tenants SET slug = 'erased-' || id, display_name = 'erased', erased_at = now() WHERE id = $1 AND erased_at IS NULL",
        [tenantId],
      );
      if (marked.rowCount !== 1) throw new Error('the tenant could not be marked as erased; nothing was erased');
      await c.query(
        `INSERT INTO tenentis.audit_events (tenant_id, actor_kind, actor_label, event_type, target_type, target_id, data)
         VALUES ($1, 'platform_admin', $2, 'core.tenant.erased', 'tenant', $3, $4::jsonb)`,
        [tenantId, this.#actorLabel, tenantId, JSON.stringify({ deleted, retentionDays })],
      );
      return { tenantId, deleted };
    });
  }

  async #plan(c: PoolClient, tenantId: string, retentionDays: number): Promise<ErasurePlan> {
    if (!Number.isInteger(retentionDays) || retentionDays < MINIMUM_RETENTION_DAYS) {
      throw new ValidationError([`retentionDays must be a whole number of at least ${MINIMUM_RETENTION_DAYS}`]);
    }
    const { rows } = await c.query<{ slug: string; status: string; archived: Date | null; erased_at: Date | null; from: Date; due: boolean; visible: boolean }>(
      `SELECT slug, status, erased_at, CASE WHEN status = 'archived' THEN COALESCE(archived_at, updated_at) END AS archived,
              COALESCE(archived_at, updated_at) + make_interval(days => $2) AS "from",
              COALESCE(archived_at, updated_at) + make_interval(days => $2) <= now() AS due,
              tenentis.tenant_is_erasable(id) AS visible
         FROM tenentis.tenants WHERE id = $1`,
      [tenantId, retentionDays],
    );
    const t = rows[0];
    if (!t) throw new NotFoundError('tenant not found');
    const archived = t.status === 'archived';
    return {
      tenantId, slug: t.slug, archivedAt: t.archived, erased: t.erased_at !== null,
      erasableFrom: archived ? t.from : null,
      erasable: archived && t.due && t.erased_at === null,
      rows: t.visible ? await this.#count(c, await this.#tables(c)) : {},
    };
  }

  /**
   * Every table with a tenant_id, children before parents. The list comes from
   * the catalog, so a new module table cannot be forgotten: when the eraser may
   * not delete from one of them, nothing at all is erased.
   */
  async #tables(c: PoolClient): Promise<string[]> {
    const tables = await c.query<{ name: string; allowed: boolean }>(
      `SELECT format('%I.%I', n.nspname, r.relname) AS name,
              has_table_privilege(r.oid, 'DELETE') AND EXISTS (
                SELECT 1 FROM pg_policy p WHERE p.polrelid = r.oid AND p.polcmd = 'd'
                   AND (SELECT oid FROM pg_roles WHERE rolname = current_user) = ANY (p.polroles)) AS allowed
         FROM pg_class r JOIN pg_namespace n ON n.oid = r.relnamespace
         JOIN pg_attribute a ON a.attrelid = r.oid AND a.attname = 'tenant_id' AND NOT a.attisdropped
        WHERE n.nspname NOT IN ('pg_catalog', 'information_schema') AND r.relkind IN ('r', 'p') AND NOT r.relispartition
        ORDER BY 1`,
    );
    const names = tables.rows.map((t) => t.name).filter((n) => !KEPT.has(n));
    const forbidden = tables.rows.filter((t) => !KEPT.has(t.name) && !t.allowed).map((t) => t.name);
    if (forbidden.length > 0) throw new Error(`the eraser may not delete from ${forbidden.join(', ')}; call tenentis.allow_tenant_erasure() for each`);
    const references = await c.query<{ child: string; parent: string }>(
      `SELECT DISTINCT format('%I.%I', cn.nspname, cr.relname) AS child, format('%I.%I', pn.nspname, pr.relname) AS parent
         FROM pg_constraint k JOIN pg_class cr ON cr.oid = k.conrelid JOIN pg_namespace cn ON cn.oid = cr.relnamespace
         JOIN pg_class pr ON pr.oid = k.confrelid JOIN pg_namespace pn ON pn.oid = pr.relnamespace
        WHERE k.contype = 'f' AND k.conrelid <> k.confrelid`,
    );
    const ordered: string[] = [];
    const remaining = new Set(names);
    while (remaining.size > 0) {
      const free = [...remaining].filter((t) => !references.rows.some((r) => r.parent === t && remaining.has(r.child)));
      if (free.length === 0) throw new Error(`tables reference each other in a circle: ${[...remaining].join(', ')}`);
      for (const t of free) {
        ordered.push(t);
        remaining.delete(t);
      }
    }
    return ordered;
  }

  async #count(c: PoolClient, tables: readonly string[]): Promise<Record<string, number>> {
    const out: Record<string, number> = {};
    for (const table of tables) {
      const { rows } = await c.query<{ n: string }>('SELECT tenentis.count_tenant_rows($1::regclass) AS n', [table]);
      out[table] = Number(rows[0]!.n);
    }
    return out;
  }

  async #tx<T>(tenantId: string, work: (c: PoolClient) => Promise<T>): Promise<T> {
    assertUuid(tenantId, 'tenant id');
    const client = await this.#pool.connect();
    let destroy = false;
    try {
      await client.query('BEGIN');
      await client.query("SELECT set_config('tenentis.tenant_id', $1, true)", [tenantId]);
      const result = await work(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => (destroy = true));
      throw error;
    } finally {
      client.release(destroy);
    }
  }
}
