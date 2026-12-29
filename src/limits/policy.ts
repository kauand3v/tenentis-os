import { RateLimitedError } from '../errors.ts';
import { assertRule, MemoryRateLimitStore, type RateLimitRule, type RateLimitStore } from './rate-limiter.ts';

/**
 * Which limits apply to a request, in the order they are checked:
 *
 *   address     every request, before any work, per client network
 *   signIn      failed authentication only, per client network
 *   subject     after authentication, per verified identity
 *   tenant      after AUTHORIZATION, per tenant
 *   sensitive   after authorization, per tenant and subject, on routes that
 *               change who has access
 *
 * The tenant limit runs only for authorized members on purpose. A stranger
 * can neither use up a tenant's budget nor learn from a 429 that it is busy.
 */
export interface RateLimitRules {
  readonly address: RateLimitRule | null;
  readonly signIn: RateLimitRule | null;
  readonly subject: RateLimitRule | null;
  readonly tenant: RateLimitRule | null;
  readonly sensitive: RateLimitRule | null;
}

export type RateLimitName = keyof RateLimitRules;

const perMinute = (limit: number, burst: number): RateLimitRule => Object.freeze({ limit, windowMs: 60_000, burst });

/** Starting points, not measured capacity. Tune them with your own traffic. */
export const DEFAULT_RATE_LIMITS: RateLimitRules = Object.freeze({
  address: perMinute(1_200, 200),
  signIn: perMinute(30, 30),
  subject: perMinute(600, 100),
  tenant: perMinute(3_000, 500),
  sensitive: perMinute(30, 10),
});

export class RateLimits {
  readonly rules: RateLimitRules;
  readonly store: RateLimitStore;

  constructor(rules: RateLimitRules = DEFAULT_RATE_LIMITS, store: RateLimitStore = new MemoryRateLimitStore()) {
    for (const rule of Object.values(rules)) if (rule) assertRule(rule);
    this.rules = rules;
    this.store = store;
  }

  /** Throws RateLimitedError when `key` is over the limit. `cost: 0` only checks. */
  async enforce(name: RateLimitName, key: string, cost = 1): Promise<void> {
    const rule = this.rules[name];
    if (!rule) return;
    const decision = await this.store.take(`${name}:${key}`, rule, cost);
    if (!decision.allowed) throw new RateLimitedError(name, decision.retryAfterMs);
  }

  /** Counts without refusing, e.g. a failed sign-in that is answered with 401 anyway. */
  async count(name: RateLimitName, key: string): Promise<void> {
    const rule = this.rules[name];
    if (rule) await this.store.take(`${name}:${key}`, rule);
  }
}

const NAMES = Object.keys(DEFAULT_RATE_LIMITS) as RateLimitName[];
export const rateLimitVariable = (name: RateLimitName): string => `TENENTIS_RATE_LIMIT_${name.replace(/[A-Z]/g, (c) => `_${c}`).toUpperCase()}`;

/** Parses "600/60s" or "600/60s burst 100"; "off" disables one limit. */
export function parseRateLimit(value: string, variable: string): RateLimitRule | null {
  if (value === 'off') return null;
  const m = /^(\d{1,9})\/(\d{1,6})s(?: burst (\d{1,9}))?$/.exec(value);
  const problem = new Error(`${variable} must look like "600/60s", "600/60s burst 100" or "off"`);
  if (!m) throw problem;
  const rule = { limit: Number(m[1]), windowMs: Number(m[2]) * 1000, ...(m[3] ? { burst: Number(m[3]) } : {}) };
  try {
    assertRule(rule);
  } catch {
    throw problem;
  }
  return rule;
}

export function rateLimitsFromEnv(env: NodeJS.ProcessEnv = process.env): RateLimitRules {
  const known = new Set(NAMES.map(rateLimitVariable));
  const unknown = Object.keys(env).find((k) => k.startsWith('TENENTIS_RATE_LIMIT_') && !known.has(k));
  if (unknown) throw new Error(`${unknown} is not a known rate limit (${[...known].join(', ')})`);
  return Object.fromEntries(
    NAMES.map((name) => {
      const variable = rateLimitVariable(name);
      const value = env[variable];
      return [name, value ? parseRateLimit(value, variable) : DEFAULT_RATE_LIMITS[name]];
    }),
  ) as unknown as RateLimitRules;
}
