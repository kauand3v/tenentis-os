import pg from 'pg';
import { createPool } from '../db/pools.ts';
import { sql } from '../db/sql.ts';
import { withTenantTransaction } from '../db/tenant-transaction.ts';
import type { AuthorizedTenantContext } from '../tenancy/context.ts';
import { assertLocalTarget } from './attack-simulator.ts';

/**
 * Cost of the tenant transaction on a disposable database. These are numbers
 * for comparing two versions on one machine. They are not a security score and
 * not a capacity estimate.
 */
export interface Timing {
  readonly name: string;
  readonly samples: number;
  readonly p50Ms: number;
  readonly p95Ms: number;
}

const ROWS_PER_TENANT = 2_000;
const SAMPLES = 300;
const WARMUP = 50;

export async function benchmarkTenantTransaction(
  urls: { app: string; privileged: string }, a: AuthorizedTenantContext, b: AuthorizedTenantContext,
): Promise<Timing[]> {
  assertLocalTarget(urls.app);
  assertLocalTarget(urls.privileged);
  const owner = new pg.Client({ connectionString: urls.privileged, application_name: 'tenentis-assurance-benchmark' });
  await owner.connect();
  const pool = createPool('app', { connectionString: urls.app, max: 1 });
  try {
    for (const ctx of [a, b]) {
      await owner.query(
        "INSERT INTO tenentis.contacts (tenant_id, display_name, created_by) SELECT $1, 'bench ' || lpad(i::text, 6, '0'), $2 FROM generate_series(1, $3::int) i",
        [ctx.tenantId, ctx.subjectId, ROWS_PER_TENANT],
      );
    }
    await owner.query('ANALYZE tenentis.contacts');
    const page = "SELECT id, display_name FROM tenentis.contacts WHERE display_name >= 'bench' ORDER BY display_name LIMIT 50";
    return [
      await measure('page of 50 rows, no RLS, explicit tenant filter (superuser)', async () => {
        await owner.query('BEGIN');
        await owner.query(page.replace('WHERE', 'WHERE tenant_id = $1 AND'), [a.tenantId]);
        await owner.query('COMMIT');
      }),
      await measure('page of 50 rows, tenant transaction with RLS (runtime role)', () =>
        withTenantTransaction(pool, a, (scope) =>
          scope.db.query(sql`SELECT id, display_name FROM tenentis.contacts WHERE display_name >= 'bench' ORDER BY display_name LIMIT 50`))),
      await measure('empty transaction (runtime role)', async () => {
        const client = await pool.connect();
        await client.query('BEGIN');
        await client.query('SELECT 1');
        await client.query('COMMIT');
        client.release();
      }),
    ];
  } finally {
    await pool.end();
    await owner.end();
  }
}

async function measure(name: string, work: () => Promise<unknown>): Promise<Timing> {
  for (let i = 0; i < WARMUP; i++) await work();
  const times: number[] = [];
  for (let i = 0; i < SAMPLES; i++) {
    const start = performance.now();
    await work();
    times.push(performance.now() - start);
  }
  times.sort((x, y) => x - y);
  const at = (q: number): number => Math.round(times[Math.floor(q * (SAMPLES - 1))]! * 1000) / 1000;
  return { name, samples: SAMPLES, p50Ms: at(0.5), p95Ms: at(0.95) };
}
