import { sql } from '../db/sql.ts';
import type { TenantScope } from '../db/tenant-transaction.ts';
import { ValidationError } from '../errors.ts';

/**
 * Tenant-scoped audit events, written in the SAME transaction as the change
 * they describe: if the change rolls back, so does its audit record.
 *
 * The table is append-only (UPDATE/DELETE/TRUNCATE are rejected by triggers)
 * and RLS binds the row's tenant and actor to the transaction context, so a
 * module cannot write an event for another tenant or impersonate another actor.
 */
export interface AuditEventInput {
  /** Dotted, lowercase: "<module>.<entity>.<verb>", e.g. "contacts.contact.created". */
  readonly eventType: string;
  readonly targetType?: string;
  readonly targetId?: string;
  /** Small, non-sensitive metadata. Never put secrets or full payloads here. */
  readonly data?: Readonly<Record<string, unknown>>;
}

const EVENT_TYPE = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/;

export async function recordAuditEvent(scope: TenantScope, event: AuditEventInput): Promise<void> {
  if (!EVENT_TYPE.test(event.eventType) || event.eventType.length > 120) {
    throw new ValidationError([`invalid audit event type "${event.eventType}"`]);
  }
  await scope.db.query(sql`
    INSERT INTO tenentis.audit_events
      (tenant_id, actor_kind, actor_subject_id, event_type, target_type, target_id, data)
    VALUES
      (${scope.tenantId}, 'subject', ${scope.subjectId}, ${event.eventType},
       ${event.targetType ?? null}, ${event.targetId ?? null}, ${JSON.stringify(event.data ?? {})}::jsonb)`);
}

export interface AuditEventRow {
  id: string;
  event_type: string;
  actor_kind: string;
  actor_subject_id: string | null;
  target_type: string | null;
  target_id: string | null;
  data: Record<string, unknown>;
  occurred_at: Date;
}

export async function listAuditEvents(scope: TenantScope, limit = 100): Promise<AuditEventRow[]> {
  const bounded = Math.min(Math.max(1, Math.trunc(limit)), 500);
  return scope.db.query<AuditEventRow>(sql`
    SELECT id, event_type, actor_kind, actor_subject_id, target_type, target_id, data, occurred_at
      FROM tenentis.audit_events
     ORDER BY occurred_at DESC, id
     LIMIT ${bounded}`);
}
