import { monitorEventLoopDelay } from 'node:perf_hooks';
import type { Pool } from 'pg';
import type { RequestRecord } from '../http/record.ts';
import { MetricsRegistry } from './metrics.ts';

/** Every metric the foundation records, in one place. Documented in docs/v020/OBSERVABILITY.md. */
export class TenentisMetrics {
  readonly registry: MetricsRegistry;
  readonly #requests;
  readonly #duration;
  readonly #inFlight;
  readonly #denied;
  readonly #rejected;
  readonly #dbErrors;
  readonly #jobs;
  readonly #jobDuration;
  readonly #jobBacklog;
  readonly #jobOldest;
  readonly #poolConnections;

  constructor(registry = new MetricsRegistry()) {
    this.registry = registry;
    this.#requests = registry.counter('tenentis_http_requests_total', 'HTTP requests by route pattern and status', ['method', 'route', 'status']);
    this.#duration = registry.histogram('tenentis_http_request_duration_seconds', 'Time to answer a request', ['method', 'route']);
    this.#inFlight = registry.gauge('tenentis_http_requests_in_flight', 'Requests being handled now');
    this.#denied = registry.counter('tenentis_access_denied_total', 'Requests refused by authentication or authorization', ['reason']);
    this.#rejected = registry.counter('tenentis_http_rejected_total', 'Requests refused to protect the service', ['reason']);
    this.#dbErrors = registry.counter('tenentis_db_connection_errors_total', 'Database connections that failed or were lost', ['pool', 'kind']);
    this.#poolConnections = registry.gauge('tenentis_db_pool_connections', 'Connections per pool; "waiting" counts callers without one', ['pool', 'state']);
    this.#jobs = registry.counter('tenentis_jobs_total', 'Background job executions by outcome', ['type', 'outcome']);
    this.#jobDuration = registry.histogram('tenentis_job_duration_seconds', 'Time to execute a background job', ['type']);
    this.#jobBacklog = registry.gauge('tenentis_jobs_backlog', 'Jobs by state, all tenants together', ['state']);
    this.#jobOldest = registry.gauge('tenentis_jobs_oldest_due_seconds', 'How long the oldest due job has been waiting');
  }

  request(record: RequestRecord): void {
    const route = record.route ?? 'unmatched';
    const method = METHODS.has(record.method) ? record.method : 'OTHER'; // the client chooses the method
    this.#requests.inc({ method, route, status: String(record.status) });
    this.#duration.observe(record.durationMs / 1000, { method, route });
    if (record.status === 401) this.#denied.inc({ reason: 'unauthenticated' });
    if (record.status === 403) this.#denied.inc({ reason: denialCategory(record.denialReason) });
    if (record.rejectedBy) this.#rejected.inc({ reason: record.rejectedBy });
  }

  inFlight(n: number): void {
    this.#inFlight.set(n);
  }

  databaseError(pool: string, kind: 'connect' | 'idle'): void {
    this.#dbErrors.inc({ pool, kind });
  }

  job(type: string, outcome: 'completed' | 'retried' | 'dead' | 'lost', seconds: number): void {
    this.#jobs.inc({ type, outcome });
    this.#jobDuration.observe(seconds, { type });
  }

  backlog(states: Readonly<Record<string, number>>, oldestDueSeconds = 0): void {
    this.#jobOldest.set(oldestDueSeconds);
    for (const [state, n] of Object.entries(states)) this.#jobBacklog.set(n, { state });
  }

  watchPool(name: string, pool: Pool): void {
    this.registry.onCollect(() => {
      this.#poolConnections.set(pool.totalCount, { pool: name, state: 'open' });
      this.#poolConnections.set(pool.idleCount, { pool: name, state: 'idle' });
      this.#poolConnections.set(pool.waitingCount, { pool: name, state: 'waiting' });
      this.#poolConnections.set(pool.options.max ?? 0, { pool: name, state: 'limit' });
    });
  }

  /** Event loop delay and memory. Returns a function that stops the measurement. */
  watchProcess(): () => void {
    const delay = this.registry.gauge('tenentis_event_loop_delay_p99_seconds', 'Event loop delay since the last scrape, 99th percentile');
    const memory = this.registry.gauge('tenentis_process_memory_bytes', 'Memory of this process', ['kind']);
    const uptime = this.registry.gauge('tenentis_process_uptime_seconds', 'Time since this process started');
    const monitor = monitorEventLoopDelay({ resolution: 20 });
    monitor.enable();
    this.registry.onCollect(() => {
      const p99 = monitor.percentile(99);
      delay.set(Number.isFinite(p99) ? p99 / 1e9 : 0);
      monitor.reset();
      const m = process.memoryUsage();
      memory.set(m.rss, { kind: 'rss' });
      memory.set(m.heapUsed, { kind: 'heap_used' });
      uptime.set(process.uptime());
    });
    return () => monitor.disable();
  }
}

const METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);

/** Reasons are written in code but name permissions and states; a metric needs a small fixed set. */
export function denialCategory(reason: string | null): string {
  if (!reason) return 'other';
  if (reason.startsWith('missing permission')) return 'missing_permission';
  if (reason === 'no membership') return 'no_membership';
  const inactive = /^(subject|tenant|membership) is /.exec(reason);
  if (inactive) return `${inactive[1]}_inactive`;
  if (reason.startsWith('membership changed')) return 'membership_changed';
  if (reason.endsWith('not a valid UUID')) return 'malformed_id';
  return 'other';
}
