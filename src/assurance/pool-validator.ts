import pg from 'pg';
import { createPool } from '../db/pools.ts';
import { sql } from '../db/sql.ts';
import { withTenantTransaction } from '../db/tenant-transaction.ts';
import { TenantContextError } from '../errors.ts';
import type { AuthorizedTenantContext } from '../tenancy/context.ts';
import { assertLocalTarget } from './attack-simulator.ts';
import { held, inconclusive, notTested, scenario, violated, type ScenarioResult } from './scenario.ts';

/**
 * Connection pool validator: does tenant context ever survive on a database
 * connection that is used again? Runs the real `withTenantTransaction` on real
 * connections, directly or through a pooler, and first proves that the leak
 * detector can see a leak. Backend process ids show whether connections were
 * in fact reused; a run without reuse is reported as not tested.
 */
export interface PoolTarget {
  readonly appUrl: string;
  readonly a: AuthorizedTenantContext;
  readonly b: AuthorizedTenantContext;
  /** Label for the report, e.g. "direct" or "pooler". */
  readonly path: string;
}

interface Seen {
  pid: number;
  tenant: string | null;
  foreign: number;
  own: number;
}

const IDLE_STATE = `SELECT pg_backend_pid() AS pid, NULLIF(current_setting('tenentis.tenant_id', true), '') AS tenant`;

export async function validatePool(target: PoolTarget): Promise<ScenarioResult[]> {
  assertLocalTarget(target.appUrl);
  const { a, b } = target;
  const check = (name: string, title: string, fn: () => ReturnType<Parameters<typeof scenario>[1]>) =>
    scenario({ id: `connection-reuse:${target.path}:${name}`, family: 'connection-reuse', object: target.path, title }, fn);
  const look = (pool: pg.Pool, ctx: AuthorizedTenantContext, pauseSeconds = 0): Promise<Seen> =>
    withTenantTransaction(pool, ctx, async (scope) => {
      const row = await scope.db.one<Seen>(sql`
        SELECT pg_backend_pid() AS pid, tenentis.current_tenant_id()::text AS tenant,
               count(*) FILTER (WHERE tenant_id <> ${ctx.tenantId}::uuid)::int AS foreign,
               count(*) FILTER (WHERE tenant_id = ${ctx.tenantId}::uuid)::int AS own
          FROM tenentis.contacts`);
      if (pauseSeconds > 0) await scope.db.query(sql`SELECT pg_sleep(${pauseSeconds}::float8)::text`);
      return row!;
    });
  const clean = (s: Seen, ctx: AuthorizedTenantContext): boolean => s.tenant === ctx.tenantId && s.foreign === 0 && s.own > 0;
  const idle = async (pool: pg.Pool): Promise<{ pid: number; tenant: string | null }> => (await pool.query(IDLE_STATE)).rows[0];
  const withPool = async <T>(max: number, fn: (pool: pg.Pool) => Promise<T>): Promise<T> => {
    const pool = createPool('app', { connectionString: target.appUrl, max, applicationName: 'tenentis-assurance-pool' });
    try {
      return await fn(pool);
    } finally {
      await pool.end();
    }
  };

  const results = [
    await check('leak-detector', 'Control: the detector sees a deliberately leaked context', () =>
      withPool(1, async (pool) => {
        await pool.query("SELECT set_config('tenentis.tenant_id', $1, false)", [b.tenantId]); // lint-allow: deliberate leak, proves the detector works
        const leaked = await idle(pool);
        await pool.query("SELECT set_config('tenentis.tenant_id', '', false)"); // lint-allow: removes the deliberate leak
        return leaked.tenant === b.tenantId
          ? held(`a session-level context of B stayed visible on backend ${leaked.pid}, so a leak would be noticed`)
          : inconclusive('the deliberate leak was not visible, so the other results of this run prove little');
      })),
    await check('alternating', 'Alternate two tenants on one connection', () =>
      withPool(1, async (pool) => {
        const pids = new Set<number>();
        for (let i = 0; i < 20; i++) {
          const ctx = i % 2 === 0 ? a : b;
          const seen = await look(pool, ctx);
          pids.add(seen.pid);
          if (!clean(seen, ctx)) return violated(`transaction ${i + 1}: context ${seen.tenant}, ${seen.foreign} foreign row(s)`);
          const after = await idle(pool);
          if (after.tenant !== null) return violated(`context ${after.tenant} survived COMMIT on backend ${after.pid}`);
        }
        const text = `20 transactions on ${pids.size} backend(s), each saw only its own rows, no context after COMMIT`;
        return pids.size < 20 ? held(text) : notTested('no backend was used twice');
      })),
    await check('after-rollback', 'Reuse after an application error', () =>
      withPool(1, async (pool) => {
        await withTenantTransaction(pool, b, async () => Promise.reject(new Error('planned'))).catch(() => {});
        return afterFailure(await idle(pool), await look(pool, a));
      })),
    await check('after-sql-error', 'Reuse after a database error', () =>
      withPool(1, async (pool) => {
        await withTenantTransaction(pool, b, (scope) => scope.db.query(sql`SELECT 1 / 0`)).catch(() => {});
        return afterFailure(await idle(pool), await look(pool, a));
      })),
    await check('after-killed-backend', 'Reuse after the backend is terminated in a transaction', () =>
      withPool(2, async (pool) => {
        const outcome = await withTenantTransaction(pool, b, async (scope) => {
          const { pid } = (await scope.db.one<{ pid: number }>(sql`SELECT pg_backend_pid() AS pid`))!;
          await pool.query('SELECT pg_terminate_backend($1)', [pid]);
          await scope.db.query(sql`SELECT 1`);
          return 'survived';
        }).catch(() => 'failed');
        if (outcome !== 'failed') return inconclusive('the transaction survived the termination');
        return afterFailure(await idle(pool), await look(pool, a));
      })),
    await check('after-lost-client', 'Reuse after a client disappears in a transaction', async () => {
      const lost = new pg.Client({ connectionString: target.appUrl, application_name: 'tenentis-assurance-lost' });
      lost.on('error', () => {});
      await lost.connect();
      await lost.query('BEGIN');
      await lost.query("SELECT set_config('tenentis.tenant_id', $1, true)", [b.tenantId]);
      (lost as unknown as { connection: { stream: { destroy(): void } } }).connection.stream.destroy();
      return withPool(4, async (pool) => {
        const states = await Promise.all(Array.from({ length: 12 }, () => idle(pool)));
        const dirty = states.find((s) => s.tenant !== null);
        if (dirty) return violated(`backend ${dirty.pid} still carries ${dirty.tenant}`);
        return afterFailure(states[0]!, await look(pool, a));
      });
    }),
    await check('poisoned-session', 'Reuse a connection that carries a session-level context', () =>
      withPool(1, async (pool) => {
        await pool.query("SELECT set_config('tenentis.tenant_id', $1, false)", [b.tenantId]); // lint-allow: deliberate poisoning
        const refused = await look(pool, a).then(() => null, (e: unknown) => e);
        if (!(refused instanceof TenantContextError)) return violated(`the poisoned connection was accepted (${String(refused)})`);
        return afterFailure(await idle(pool), await look(pool, a), 'the poisoned connection was refused and cleaned; ');
      })),
    await check('prepared-statement', 'Reuse a named prepared statement for another tenant', () =>
      withPool(1, async (pool) => {
        const client = await pool.connect();
        try {
          for (let i = 0; i < 12; i++) {
            const ctx = i % 2 === 0 ? a : b;
            await client.query('BEGIN');
            await client.query("SELECT set_config('tenentis.tenant_id', $1, true)", [ctx.tenantId]);
            const r = await client.query<{ tenant_id: string }>({ name: 'assurance_contacts', text: 'SELECT tenant_id FROM tenentis.contacts LIMIT 50' });
            await client.query('COMMIT');
            if (r.rows.length === 0 || r.rows.some((x) => x.tenant_id !== ctx.tenantId)) return violated(`execution ${i + 1} returned rows of the wrong tenant`);
          }
          return held('12 executions of one prepared statement, alternating tenants, each returned only own rows');
        } catch (error) {
          await client.query('ROLLBACK').catch(() => {});
          const code = (error as { code?: string }).code;
          if (code === '26000' || code === '42P05') return notTested('this pooler does not track named prepared statements; Tenentis itself does not use them');
          throw error;
        } finally {
          client.release();
        }
      })),
    await check('concurrent', 'Run both tenants at the same time on a small pool', () =>
      withPool(4, async (pool) => {
        const seen = await Promise.all(Array.from({ length: 40 }, (_, i) => look(pool, i % 2 === 0 ? a : b, 0.005)));
        const wrong = seen.filter((s, i) => !clean(s, i % 2 === 0 ? a : b));
        const pids = new Set(seen.map((s) => s.pid)).size;
        if (wrong.length > 0) return violated(`${wrong.length} of 40 transactions saw another tenant`);
        return held(`40 concurrent transactions on ${pids} backend(s), each saw only its own rows`);
      })),
  ];
  return results;

  function afterFailure(state: { pid: number; tenant: string | null }, next: Seen, prefix = '') {
    if (state.tenant !== null) return violated(`${prefix}context ${state.tenant} survived on backend ${state.pid}`);
    return clean(next, a) ? held(`${prefix}no context left, and the next transaction saw only its own rows`) : violated(`${prefix}the next transaction saw ${next.foreign} foreign row(s)`);
  }
}
