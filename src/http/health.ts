import { createServer, type Server } from 'node:http';
import type { MetricsRegistry } from '../observability/metrics.ts';

/**
 * Two different questions:
 *
 *   GET /livez    does this process answer? If not, restart it.
 *   GET /readyz   should it receive traffic now? No while its databases do not
 *                 answer, and from the moment it begins to shut down.
 *
 * A database outage must not fail /livez: restarting every process would not
 * bring the database back. /healthz stays as an alias of /livez.
 */
export interface Readiness {
  check(): Promise<boolean>;
  /** From now on, not ready. Cannot be undone. */
  drain(): void;
}

export interface ReadinessOptions {
  /** Each must resolve quickly when its dependency works, and reject otherwise. */
  readonly checks: Readonly<Record<string, () => Promise<unknown>>>;
  readonly timeoutMs?: number;
  /** Answers are reused this long, so that anonymous callers cannot turn the check into database load. */
  readonly cacheMs?: number;
  /** Called when the state changes, with the names of the failed checks. */
  readonly onChange?: (ready: boolean, failed: readonly string[]) => void;
  readonly now?: () => number;
}

export function createReadiness(options: ReadinessOptions): Readiness {
  const { checks, timeoutMs = 2_000, cacheMs = 1_000, now = () => performance.now() } = options;
  let draining = false;
  let last: { at: number; ready: Promise<boolean> } | null = null;
  let reported: boolean | null = null;

  const run = async (): Promise<boolean> => {
    const failed: string[] = [];
    await Promise.all(
      Object.entries(checks).map(async ([name, check]) => {
        let timer: NodeJS.Timeout | undefined;
        const timeout = new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error('timed out')), timeoutMs);
        });
        try {
          await Promise.race([check(), timeout]);
        } catch {
          failed.push(name);
        } finally {
          clearTimeout(timer);
        }
      }),
    );
    const ready = failed.length === 0;
    if (ready !== reported) options.onChange?.(ready, failed.sort());
    reported = ready;
    return ready;
  };

  return {
    async check() {
      if (draining) return false;
      if (!last || now() - last.at >= cacheMs) last = { at: now(), ready: run() };
      return (await last.ready) && !draining;
    },
    drain() {
      draining = true;
    },
  };
}

/** Answers a health path, or returns null when `pathname` is not one. */
export async function healthResponse(pathname: string, readiness: Readiness | undefined): Promise<{ status: number; body: unknown } | null> {
  if (pathname === '/healthz' || pathname === '/livez') return { status: 200, body: { status: 'ok' } };
  if (pathname !== '/readyz') return null;
  // Without configured checks there is nothing to be sure about. Say so instead of guessing.
  if (!readiness) return { status: 404, body: { error: 'not_found' } };
  return (await readiness.check()) ? { status: 200, body: { status: 'ready' } } : { status: 503, body: { status: 'not_ready' } };
}

/**
 * Metrics for your own monitoring, on a separate port. They show traffic and
 * errors of the whole service, so this port must never be public.
 */
export function createOpsServer(options: { readonly metrics: MetricsRegistry; readonly readiness?: Readiness }): Server {
  return createServer((req, res) => {
    void (async () => {
      const path = (req.url ?? '/').split('?')[0]!;
      if (req.method === 'GET' && path === '/metrics') {
        const text = await options.metrics.render();
        res.writeHead(200, { 'content-type': 'text/plain; version=0.0.4; charset=utf-8', 'cache-control': 'no-store' }).end(text);
        return;
      }
      const health = req.method === 'GET' ? await healthResponse(path, options.readiness) : null;
      res.writeHead(health?.status ?? 404, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(JSON.stringify(health?.body ?? { error: 'not_found' }));
    })().catch(() => {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
  });
}
