/**
 * Rate limiting.
 *
 * The algorithm is GCRA (a token bucket kept as one timestamp): `limit`
 * requests per `windowMs` on average, of which up to `burst` may come at once.
 *
 * MemoryRateLimitStore keeps its state in this process. It is NOT distributed:
 * N server processes allow up to N times the limit, and a restart forgets
 * everything. A shared limit needs another RateLimitStore, or a limit at the
 * proxy (docs/v020/RATE_LIMITING.md explains why none is bundled).
 */
export interface RateLimitRule {
  readonly limit: number;
  readonly windowMs: number;
  /** Default: `limit`. */
  readonly burst?: number;
}

export interface RateLimitDecision {
  readonly allowed: boolean;
  /** How long to wait before the next request would be allowed. 0 when allowed. */
  readonly retryAfterMs: number;
}

export interface RateLimitStore {
  /** "process" stores must never be described as a shared limit. */
  readonly scope: 'process' | 'shared';
  /** Counts one request. `cost: 0` only asks. */
  take(key: string, rule: RateLimitRule, cost?: number): RateLimitDecision | Promise<RateLimitDecision>;
}

export function assertRule(rule: RateLimitRule): void {
  const { limit, windowMs, burst = limit } = rule;
  for (const [name, n] of Object.entries({ limit, windowMs, burst })) {
    if (!Number.isSafeInteger(n) || n < 1) throw new Error(`rate limit ${name} must be a positive integer`);
  }
}

export class MemoryRateLimitStore implements RateLimitStore {
  readonly scope = 'process';
  /** Key to theoretical arrival time. Insertion order is last use, so the first entry is the oldest. */
  readonly #arrival = new Map<string, number>();
  readonly #maxKeys: number;
  readonly #now: () => number;

  constructor(options: { maxKeys?: number; now?: () => number } = {}) {
    this.#maxKeys = options.maxKeys ?? 50_000;
    this.#now = options.now ?? (() => performance.now());
  }

  get size(): number {
    return this.#arrival.size;
  }

  take(key: string, rule: RateLimitRule, cost = 1): RateLimitDecision {
    const now = this.#now();
    const interval = rule.windowMs / rule.limit;
    const tolerance = interval * (rule.burst ?? rule.limit);
    const next = Math.max(this.#arrival.get(key) ?? now, now) + interval * Math.max(cost, 0);
    const over = next + (cost === 0 ? interval : 0) - now - tolerance;
    // Floating point: a client that waits exactly as told must get through.
    if (over > 1e-6) return { allowed: false, retryAfterMs: Math.ceil(over) };
    if (cost > 0) {
      this.#arrival.delete(key);
      this.#arrival.set(key, next);
      if (this.#arrival.size > this.#maxKeys) this.#evict(now);
    }
    return { allowed: true, retryAfterMs: 0 };
  }

  /** Bounded memory: first forget keys with no debt, then the least recently used. */
  #evict(now: number): void {
    let checked = 0;
    for (const [key, arrival] of this.#arrival) {
      if (this.#arrival.size <= this.#maxKeys) return;
      if (arrival <= now) this.#arrival.delete(key);
      if (++checked >= 100) break;
    }
    for (const key of this.#arrival.keys()) {
      if (this.#arrival.size <= this.#maxKeys) return;
      this.#arrival.delete(key);
    }
  }
}
