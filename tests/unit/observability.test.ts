import pg from 'pg';
import { describe, expect, it } from 'vitest';
import { denialCategory, TenentisMetrics } from '../../src/observability/instruments.ts';
import { createLogger, describeError } from '../../src/observability/logger.ts';
import { MAX_SERIES, MetricsRegistry } from '../../src/observability/metrics.ts';

function capture(level?: 'debug' | 'info' | 'warn' | 'error') {
  const lines: string[] = [];
  const logger = createLogger({ write: (l) => lines.push(l), now: () => new Date(0), ...(level ? { level } : {}) });
  return { logger, lines, last: () => JSON.parse(lines.at(-1)!) as Record<string, unknown> };
}

describe('logger', () => {
  it('writes one JSON object per line, also for text with line breaks', () => {
    const { logger, lines, last } = capture();
    logger.child({ component: 'x' }).info('a\nb', { n: 1n });
    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toContain('\n');
    expect(last()).toEqual({ time: '1970-01-01T00:00:00.000Z', level: 'info', message: 'a\nb', component: 'x', n: '1' });
  });

  it('honours the level, and fields cannot replace time, level or message', () => {
    const { logger, lines, last } = capture('warn');
    logger.info('hidden');
    expect(lines).toEqual([]);
    logger.warn('real', { level: 'debug', message: 'fake', time: 'never' });
    expect(last()).toMatchObject({ level: 'warn', message: 'real', time: '1970-01-01T00:00:00.000Z' });
  });

  it('removes credentials by field name at any depth, and from connection URLs in errors', () => {
    const { logger, lines } = capture();
    const secret = 'do-not-log-me';
    logger.error('x', {
      authorization: secret, headers: { Cookie: secret }, password: secret, nested: [{ apiKey: secret, access_token: secret }], databaseUrl: secret,
      error: new Error(`connect postgres://app:${secret}@db/x failed`, { cause: new Error(`https://u:${secret}@h`) }),
    });
    expect(lines[0]).not.toContain(secret);
  });

  it('keeps the parts of a database error that locate it and drops the parts that quote data', () => {
    const e = new pg.DatabaseError('invalid input syntax for type json "secret-one"', 1, 'error');
    Object.assign(e, { code: '22P02', detail: 'Token "secret-two"', where: 'JSON data: secret-three', table: 'contacts', constraint: 'c' });
    const out = describeError(e);
    expect(out).toMatchObject({ name: 'DatabaseError', code: '22P02', table: 'contacts', constraint: 'c', message: 'invalid input syntax for type json "[value]"' });
    expect(JSON.stringify(out)).not.toContain('secret');
  });

  it('describes values that are not errors without printing them', () => {
    expect(describeError({ password: 'x' })).toEqual({ name: 'NonError', message: 'object' });
    const loop = new Error('a');
    loop.cause = loop;
    expect(() => JSON.stringify(describeError(loop))).not.toThrow();
  });
});

describe('metrics', () => {
  it('renders the Prometheus text format with cumulative buckets and escaped labels', async () => {
    const r = new MetricsRegistry();
    r.counter('c_total', 'Counts', ['kind']).inc({ kind: 'a"b\\c\nd' }, 2);
    const h = r.histogram('h_seconds', 'Times');
    for (const v of [0.004, 0.02, 99]) h.observe(v);
    const text = await r.render();
    expect(text).toContain('# TYPE c_total counter\nc_total{kind="a\\"b\\\\c\\nd"} 2');
    expect(text).toContain('h_seconds_bucket{le="0.005"} 1');
    expect(text).toContain('h_seconds_bucket{le="0.025"} 2');
    expect(text).toContain('h_seconds_bucket{le="30"} 2');
    expect(text).toContain('h_seconds_bucket{le="+Inf"} 3\nh_seconds_sum 99.024\nh_seconds_count 3');
    expect(text.endsWith('\n')).toBe(true);
  });

  it('refuses labels that identify a tenant or a person, and bad or repeated names', () => {
    const r = new MetricsRegistry();
    for (const label of ['tenant', 'tenant_id', 'subject', 'client_ip', 'user_email']) expect(() => r.counter('x', 'x', [label])).toThrow(/must not/);
    expect(() => r.counter('Bad-Name', 'x')).toThrow(/invalid/);
    r.counter('same', 'x');
    expect(() => r.gauge('same', 'x')).toThrow(/already exists/);
  });

  it('stops creating series at the limit and counts what it dropped', async () => {
    const r = new MetricsRegistry();
    const c = r.counter('busy', 'x', ['v']);
    for (let i = 0; i < MAX_SERIES + 5; i += 1) c.inc({ v: String(i) });
    expect(c.series.size).toBe(MAX_SERIES);
    expect(await r.render()).toContain('tenentis_metrics_dropped_series_total{metric="busy"} 5');
  });

  it('still renders when a collector fails', async () => {
    const r = new MetricsRegistry();
    r.gauge('g', 'x').set(1);
    r.onCollect(() => Promise.reject(new Error('x')));
    r.onCollect(() => {
      throw new Error('y');
    });
    expect(await r.render()).toContain('g 1');
  });

  it('request metrics carry patterns and categories, never what the client sent', async () => {
    const m = new TenentisMetrics();
    const record = {
      requestId: 'r', correlationId: 'secret-correlation', traceId: null, method: 'SECRET', route: null, requestedTenantId: 'secret-tenant', subjectId: 'secret-subject',
      status: 403, error: 'forbidden', denialReason: 'missing permission contacts.write', rejectedBy: null, durationMs: 5,
    };
    m.request(record);
    m.request({ ...record, status: 429, denialReason: null, rejectedBy: 'subject' });
    const text = await m.registry.render();
    expect(text).toContain('tenentis_http_requests_total{method="OTHER",route="unmatched",status="403"} 1');
    expect(text).toContain('tenentis_access_denied_total{reason="missing_permission"} 1');
    expect(text).toContain('tenentis_http_rejected_total{reason="subject"} 1');
    expect(text.toLowerCase()).not.toContain('secret');
  });

  it('maps denial reasons to a fixed set', () => {
    expect(['no membership', 'tenant is suspended', 'membership is revoked', 'subject is disabled', 'membership changed since authorization', 'requested tenant id is not a valid UUID', null, 'new text'].map(denialCategory))
      .toEqual(['no_membership', 'tenant_inactive', 'membership_inactive', 'subject_inactive', 'membership_changed', 'malformed_id', 'other', 'other']);
  });
});
