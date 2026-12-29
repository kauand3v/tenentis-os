import { createServer, get, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it, vi } from 'vitest';
import { readServerSettings } from '../../src/config/server-settings.ts';
import { assertSecureServerConfig } from '../../src/config/startup-gate.ts';
import { createOpsServer, createReadiness, healthResponse } from '../../src/http/health.ts';
import { shutDown } from '../../src/http/lifecycle.ts';
import { MetricsRegistry } from '../../src/observability/metrics.ts';

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

describe('readiness', () => {
  it('follows its checks, reports each change once, and shares one check between callers', async () => {
    let up = true;
    let time = 0;
    const check = vi.fn(async () => {
      if (!up) throw new Error('down');
    });
    const onChange = vi.fn();
    const r = createReadiness({ checks: { db: check }, onChange, now: () => time });
    expect(await Promise.all([r.check(), r.check(), r.check()])).toEqual([true, true, true]);
    expect(check).toHaveBeenCalledTimes(1);
    up = false;
    expect(await r.check()).toBe(true); // cached
    time += 1_000;
    expect(await r.check()).toBe(false);
    time += 1_000;
    expect(await r.check()).toBe(false);
    up = true;
    time += 1_000;
    expect(await r.check()).toBe(true);
    expect(onChange.mock.calls).toEqual([[true, []], [false, ['db']], [true, []]]);
  });

  it('treats a check that never answers as failed', async () => {
    expect(await createReadiness({ checks: { stuck: () => new Promise(() => {}) }, timeoutMs: 20 }).check()).toBe(false);
  });

  it('alive and ready are different answers', async () => {
    const down = createReadiness({ checks: { db: () => Promise.reject(new Error('x')) } });
    expect(await healthResponse('/livez', down)).toMatchObject({ status: 200 });
    expect(await healthResponse('/healthz', down)).toMatchObject({ status: 200 });
    expect(await healthResponse('/readyz', down)).toEqual({ status: 503, body: { status: 'not_ready' } });
    expect(await healthResponse('/readyz', undefined)).toMatchObject({ status: 404 });
    expect(await healthResponse('/v1/x', down)).toBeNull();
  });
});

it('the operations server serves metrics and health and nothing else', async () => {
  const registry = new MetricsRegistry();
  registry.gauge('g', 'x').set(3);
  const server = createOpsServer({ metrics: registry });
  const base = await listen(server);
  try {
    const metrics = await fetch(`${base}/metrics`);
    expect(metrics.headers.get('content-type')).toContain('version=0.0.4');
    expect(await metrics.text()).toContain('g 3');
    expect((await fetch(`${base}/livez`)).status).toBe(200);
    expect((await fetch(`${base}/v1/tenants/x/contacts`)).status).toBe(404);
    expect((await fetch(`${base}/metrics`, { method: 'POST' })).status).toBe(404);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

describe('shutdown', () => {
  it('lets a running request finish, refuses new ones and closes pools last', async () => {
    let finish: (() => void) | undefined;
    const events: string[] = [];
    const server = createServer((_req, res) => void (finish = () => (events.push('answered'), res.end('done'))));
    const base = await listen(server);
    const running = fetch(base).then((r) => r.text());
    await vi.waitFor(() => expect(finish).toBeDefined());
    const readiness = createReadiness({ checks: {} });
    const stopped = shutDown({ servers: [server], readiness, deadlineMs: 5_000, close: async () => events.push('closed') });
    expect(await readiness.check()).toBe(false);
    await expect(fetch(base)).rejects.toThrow();
    finish!();
    expect(await running).toBe('done');
    expect(await stopped).toBe('clean');
    expect(events).toEqual(['answered', 'closed']);
  });

  it('cuts connections at the deadline', async () => {
    const server = createServer(() => {}); // never answers
    const base = await listen(server);
    const closed = new Promise<void>((resolve) => get(base).on('error', () => resolve()));
    await new Promise((resolve) => server.once('request', resolve));
    const phases: string[] = [];
    expect(await shutDown({ servers: [server], deadlineMs: 50, close: async () => {}, onPhase: (p) => phases.push(p) })).toBe('forced');
    await closed;
    expect(phases).toEqual(['draining', 'closing', 'forced', 'stopped']);
  });
});

describe('server settings', () => {
  it('has safe defaults: local address, no operations port, no trusted proxy', () => {
    const { settings, problems } = readServerSettings({});
    expect(problems).toEqual([]);
    expect(settings).toMatchObject({ port: 3000, host: '127.0.0.1', opsPort: null, opsHost: '127.0.0.1', trustedProxyHops: 0, requestTimeoutMs: 30_000 });
  });

  it('a wrong value stops the start, in development too, and all are reported at once', () => {
    const env = {
      NODE_ENV: 'development', PORT: 'abc', TENENTIS_OPS_PORT: '99999', TENENTIS_LOG_LEVEL: 'verbose', TENENTIS_MAX_IN_FLIGHT: '0',
      TENENTIS_TRUSTED_PROXY_HOPS: '-1', TENENTIS_RATE_LIMIT_TENANT: 'lots',
    };
    expect(readServerSettings(env).problems).toHaveLength(6);
    expect(() => assertSecureServerConfig(env)).toThrow(/PORT must[\s\S]*TENENTIS_RATE_LIMIT_TENANT|TENENTIS_RATE_LIMIT_TENANT[\s\S]*PORT must/);
  });
});
