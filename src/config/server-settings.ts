import { rateLimitsFromEnv, type RateLimitRules } from '../limits/policy.ts';
import { LOG_LEVELS, type LogLevel } from '../observability/logger.ts';

/**
 * Operational settings of the reference server. Every value is checked before
 * the server starts: a typo stops it instead of falling back to a default that
 * nobody asked for. Names and defaults are listed in docs/configuration.md.
 */
export interface ServerSettings {
  readonly port: number;
  readonly host: string;
  /** Port for /metrics, or null when it is off. Never publish it. */
  readonly opsPort: number | null;
  readonly opsHost: string;
  readonly logLevel: LogLevel;
  readonly maxConnections: number;
  readonly maxInFlight: number;
  readonly requestTimeoutMs: number;
  readonly shutdownDelayMs: number;
  readonly shutdownDeadlineMs: number;
  readonly trustedProxyHops: number;
  readonly appPoolSize: number;
  readonly authzPoolSize: number;
  readonly membersPoolSize: number;
  readonly rateLimits: RateLimitRules;
  /** Newest first. Empty: the server has no job routes, and a worker does not start. */
  readonly jobSigningKeys: readonly string[];
  readonly workerConcurrency: number;
  readonly workerLeaseSeconds: number;
}

export function readServerSettings(env: NodeJS.ProcessEnv = process.env): { settings: ServerSettings; problems: string[] } {
  const problems: string[] = [];
  const whole = (name: string, fallback: number, min: number, max: number): number => {
    const raw = env[name];
    if (!raw) return fallback;
    const n = /^\d{1,9}$/.test(raw) ? Number(raw) : Number.NaN;
    if (n >= min && n <= max) return n;
    problems.push(`${name} must be a whole number from ${min} to ${max}`);
    return fallback;
  };
  const logLevel = (env.TENENTIS_LOG_LEVEL || 'info') as LogLevel;
  if (!LOG_LEVELS.includes(logLevel)) problems.push(`TENENTIS_LOG_LEVEL must be one of ${LOG_LEVELS.join(', ')}`);
  let rateLimits: RateLimitRules | null = null;
  try {
    rateLimits = rateLimitsFromEnv(env);
  } catch (error) {
    problems.push((error as Error).message);
  }
  const jobSigningKeys = (env.TENENTIS_JOB_SIGNING_KEYS ?? '').split(',').filter(Boolean);
  if (jobSigningKeys.some((k) => Buffer.byteLength(k) < 32)) problems.push('TENENTIS_JOB_SIGNING_KEYS: every key needs at least 32 characters');
  const settings: ServerSettings = {
    jobSigningKeys,
    workerConcurrency: whole('TENENTIS_WORKER_CONCURRENCY', 4, 1, 100),
    workerLeaseSeconds: whole('TENENTIS_WORKER_LEASE_SECONDS', 300, 60, 86_400),
    port: whole('PORT', 3000, 0, 65_535),
    host: env.HOST || '127.0.0.1', // an empty HOST would listen on every address
    opsPort: env.TENENTIS_OPS_PORT ? whole('TENENTIS_OPS_PORT', 0, 0, 65_535) : null,
    opsHost: env.TENENTIS_OPS_HOST || '127.0.0.1',
    logLevel,
    maxConnections: whole('TENENTIS_MAX_CONNECTIONS', 1_000, 1, 100_000),
    maxInFlight: whole('TENENTIS_MAX_IN_FLIGHT', 200, 1, 100_000),
    requestTimeoutMs: whole('TENENTIS_REQUEST_TIMEOUT_SECONDS', 30, 1, 300) * 1000,
    shutdownDelayMs: whole('TENENTIS_SHUTDOWN_DELAY_SECONDS', 0, 0, 120) * 1000,
    shutdownDeadlineMs: whole('TENENTIS_SHUTDOWN_DEADLINE_SECONDS', 25, 1, 300) * 1000,
    trustedProxyHops: whole('TENENTIS_TRUSTED_PROXY_HOPS', 0, 0, 10),
    appPoolSize: whole('TENENTIS_APP_POOL_SIZE', 10, 1, 500),
    authzPoolSize: whole('TENENTIS_AUTHZ_POOL_SIZE', 5, 1, 500),
    membersPoolSize: whole('TENENTIS_MEMBERS_POOL_SIZE', 2, 1, 500),
    rateLimits: rateLimits ?? rateLimitsFromEnv({}),
  };
  return { settings, problems };
}
