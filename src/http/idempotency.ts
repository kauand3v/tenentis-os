import { createHash } from 'node:crypto';
import { sql } from '../db/sql.ts';
import type { TenantScope } from '../db/tenant-transaction.ts';
import { ConflictError, TenentisError } from '../errors.ts';

/**
 * Idempotency-Key: a client that got no answer can repeat a write without
 * storing it twice.
 *
 * The key is stored in the same transaction as the change (migration 0007), so
 * after a cut-off COMMIT either both exist or neither. A repeated request finds
 * the key and gets the stored answer. A second request that arrives while the
 * first one runs waits for it. A failed request stores nothing, so repeating it
 * runs it again.
 *
 * Keys belong to one subject in one tenant and count for 24 hours.
 */
const KEY = /^[A-Za-z0-9._:-]{8,128}$/;

export interface RouteResult {
  readonly status: number;
  readonly body: unknown;
}

/** Validates the header. `undefined` when it is absent. */
export function idempotencyKey(header: string | string[] | undefined, supported: boolean): string | undefined {
  if (header === undefined) return undefined;
  if (typeof header !== 'string' || !KEY.test(header)) throw new TenentisError('bad_request', 400, 'Idempotency-Key must be 8-128 characters from A-Z a-z 0-9 . _ : -');
  // Ignoring it would let the client believe that a retry is safe.
  if (!supported) throw new TenentisError('idempotency_not_supported', 400, 'this operation does not support Idempotency-Key');
  return header;
}

/** Two requests are the same when method, path, query and body are. */
export const requestHash = (method: string, url: URL, body: unknown): Buffer =>
  createHash('sha256').update(JSON.stringify([method, url.pathname, url.search, body ?? null])).digest();

export async function runIdempotent(scope: TenantScope, key: string, hash: Buffer, work: () => Promise<RouteResult>): Promise<RouteResult & { readonly replayed: boolean }> {
  // Only expired rows, a few at a time, and never waiting for another request that does the same.
  await scope.db.query(sql`
    DELETE FROM tenentis.idempotency_keys WHERE (tenant_id, subject_id, key) IN (
      SELECT tenant_id, subject_id, key FROM tenentis.idempotency_keys WHERE created_at < now() - interval '24 hours' ORDER BY created_at LIMIT 50 FOR UPDATE SKIP LOCKED)`);
  const claimed = await scope.db.one(sql`INSERT INTO tenentis.idempotency_keys (key, request_hash) VALUES (${key}, ${hash}) ON CONFLICT DO NOTHING RETURNING key`);
  if (!claimed) {
    const stored = await scope.db.one<{ request_hash: Buffer; status: number; response: unknown }>(sql`
      SELECT request_hash, status, response FROM tenentis.idempotency_keys WHERE key = ${key} AND subject_id = ${scope.subjectId}`);
    if (!stored?.request_hash.equals(hash)) throw new ConflictError('this Idempotency-Key was used for a different request', 'idempotency_key_reused');
    return { status: stored.status, body: stored.response, replayed: true };
  }
  const result = await work();
  if (result.status < 200 || result.status > 299) throw new Error('a route with Idempotency-Key must report failures by throwing');
  await scope.db.query(sql`
    UPDATE tenentis.idempotency_keys SET status = ${result.status}, response = ${result.body === null ? null : JSON.stringify(result.body)}::jsonb
     WHERE key = ${key} AND subject_id = ${scope.subjectId}`);
  return { ...result, replayed: false };
}
