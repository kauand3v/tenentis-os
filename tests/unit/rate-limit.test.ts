import { describe, expect, it } from 'vitest';
import { RateLimitedError } from '../../src/errors.ts';
import { clientNetwork } from '../../src/limits/client-address.ts';
import { DEFAULT_RATE_LIMITS, parseRateLimit, RateLimits, rateLimitsFromEnv } from '../../src/limits/policy.ts';
import { MemoryRateLimitStore } from '../../src/limits/rate-limiter.ts';

function clock() {
  let t = 1_000_000;
  return { now: () => t, advance: (ms: number) => void (t += ms) };
}
const allowed = (store: MemoryRateLimitStore, key: string, rule: { limit: number; windowMs: number; burst?: number }, n: number): number =>
  Array.from({ length: n }, () => store.take(key, rule).allowed).filter(Boolean).length;

describe('algorithm', () => {
  const rule = { limit: 60, windowMs: 60_000, burst: 10 };

  it('allows the burst, then exactly the average rate', () => {
    const c = clock();
    const store = new MemoryRateLimitStore({ now: c.now });
    expect(allowed(store, 'k', rule, 50)).toBe(10);
    c.advance(5_000);
    expect(allowed(store, 'k', rule, 50)).toBe(5);
    let total = 0;
    for (let i = 0; i < 600; i += 1) {
      c.advance(100);
      total += allowed(store, 'k', rule, 1);
    }
    expect(total).toBe(60);
  });

  it('a client that waits as long as it was told gets through, and one that does not is still refused', () => {
    for (const limit of [7, 60, 333]) {
      const c = clock();
      const store = new MemoryRateLimitStore({ now: c.now });
      const r = { limit, windowMs: 60_000, burst: 1 };
      store.take('k', r);
      for (let i = 0; i < 50; i += 1) {
        const { allowed: ok, retryAfterMs } = store.take('k', r);
        expect(ok).toBe(false);
        c.advance(retryAfterMs - 1);
        expect(store.take('k', r).allowed).toBe(false);
        c.advance(1);
        expect(store.take('k', r).allowed).toBe(true);
      }
    }
  });

  it('refused requests cost nothing, so hammering does not extend the wait', () => {
    const c = clock();
    const store = new MemoryRateLimitStore({ now: c.now });
    allowed(store, 'k', rule, 10_000);
    expect(store.take('k', rule).retryAfterMs).toBe(1_000);
  });

  it('keeps keys apart, and asking costs nothing', () => {
    const store = new MemoryRateLimitStore({ now: clock().now });
    expect(allowed(store, 'a', rule, 20)).toBe(10);
    for (let i = 0; i < 20; i += 1) expect(store.take('b', rule, 0).allowed).toBe(true);
    expect(allowed(store, 'b', rule, 20)).toBe(10);
    expect(store.take('b', rule, 0).allowed).toBe(false);
  });

  it('concurrent callers together get exactly the burst', async () => {
    const limits = new RateLimits({ ...DEFAULT_RATE_LIMITS, tenant: rule }, new MemoryRateLimitStore({ now: clock().now }));
    const results = await Promise.allSettled(Array.from({ length: 200 }, () => limits.enforce('tenant', 't')));
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(10);
    expect(results.filter((r) => r.status === 'rejected').every((r) => (r as PromiseRejectedResult).reason instanceof RateLimitedError)).toBe(true);
  });

  it('an attacker with many keys cannot grow memory, and keys in debt outlive idle ones', () => {
    const c = clock();
    const store = new MemoryRateLimitStore({ now: c.now, maxKeys: 100 });
    for (let i = 0; i < 50; i += 1) store.take(`idle${i}`, rule);
    c.advance(120_000);
    allowed(store, 'debtor', rule, 10);
    for (let i = 0; i < 90; i += 1) store.take(`x${i}`, rule);
    expect(store.size).toBeLessThanOrEqual(100);
    expect(store.take('debtor', rule).allowed).toBe(false);
    for (let i = 0; i < 10_000; i += 1) store.take(`flood${i}`, rule);
    expect(store.size).toBeLessThanOrEqual(100);
  });

  it('says that it is not shared', () => expect(new MemoryRateLimitStore().scope).toBe('process'));
});

describe('configuration', () => {
  it('reads limits, keeps the defaults for the rest, and can switch one off', () => {
    const rules = rateLimitsFromEnv({ TENENTIS_RATE_LIMIT_SUBJECT: '5/1s burst 2', TENENTIS_RATE_LIMIT_SIGN_IN: 'off', TENENTIS_RATE_LIMIT_TENANT: '' });
    expect(rules.subject).toEqual({ limit: 5, windowMs: 1000, burst: 2 });
    expect(rules.signIn).toBeNull();
    expect(rules.tenant).toBe(DEFAULT_RATE_LIMITS.tenant);
  });

  it('refuses typos instead of using a default', () => {
    for (const bad of ['5', '0/1s', '5/0s', '5/1m', '-1/1s', '5/1s burst 0', ' 5/1s', 'none', 'OFF']) expect(() => parseRateLimit(bad, 'X')).toThrow(/X must look like/);
    expect(() => rateLimitsFromEnv({ TENENTIS_RATE_LIMIT_TENNANT: '5/1s' })).toThrow(/TENNANT is not a known/);
    expect(() => new RateLimits({ ...DEFAULT_RATE_LIMITS, tenant: { limit: 0, windowMs: 1 } })).toThrow(/positive/);
  });
});

describe('client network', () => {
  it('ignores X-Forwarded-For unless proxies are declared, and then counts from the right', () => {
    const forged = '6.6.6.6, 7.7.7.7, 203.0.113.9';
    expect(clientNetwork('10.0.0.1', forged, 0)).toBe('10.0.0.1');
    expect(clientNetwork('10.0.0.1', forged, 1)).toBe('203.0.113.9');
    expect(clientNetwork('10.0.0.1', forged, 2)).toBe('7.7.7.7');
    expect(clientNetwork('10.0.0.1', '6.6.6.6', 2)).toBe('10.0.0.1'); // shorter than declared: not from the proxies
    expect(clientNetwork('10.0.0.1', 'garbage', 1)).toBe('10.0.0.1');
    expect(clientNetwork('10.0.0.1', undefined, 1)).toBe('10.0.0.1');
  });

  it('groups IPv6 by /64, whatever the spelling, and unwraps mapped IPv4', () => {
    const same = ['2001:db8:1:2::1', '2001:0db8:0001:0002:ffff:0:0:9', '2001:DB8:1:2:3:4:5:6'];
    expect(new Set(same.map((a) => clientNetwork(a, undefined, 0)))).toEqual(new Set(['2001:db8:1:2::/64']));
    expect(clientNetwork('::1', undefined, 0)).toBe('0:0:0:0::/64');
    expect(clientNetwork('fe80::1%eth0', undefined, 0)).toBe('fe80:0:0:0::/64');
    expect(clientNetwork('::ffff:192.0.2.7', undefined, 0)).toBe('192.0.2.7');
    expect(clientNetwork(undefined, undefined, 0)).toBe('unknown');
  });
});
