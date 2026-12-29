import { databaseUrlProblem } from '../db/target-host.ts';
import { ROLE_ENV } from '../db/pools.ts';
import { runtimeMode, type RuntimeMode } from './runtime-mode.ts';

/**
 * Startup security gate. It runs before any network connection is made or
 * accepted, reports every problem at once, and names variables, never values.
 *
 * What it cannot see is documented in docs/deployment.md: encryption at rest,
 * the TLS proxy in front of the API, and who can read the secrets.
 */
export class InsecureConfigurationError extends Error {
  readonly problems: readonly string[];
  constructor(problems: readonly string[]) {
    super(`insecure or incomplete configuration:\n${problems.map((p) => `  - ${p}`).join('\n')}`);
    this.name = 'InsecureConfigurationError';
    this.problems = problems;
  }
}

/** Development only: allows the development server to listen beyond this machine, e.g. inside a container. */
export const DEV_NON_LOOPBACK_ENV = 'TENENTIS_DEV_ALLOW_NON_LOOPBACK';

/** Checks the API server's environment. Returns the mode, or throws with the full list of problems. */
export function assertSecureServerConfig(env: NodeJS.ProcessEnv = process.env): RuntimeMode {
  const mode = modeOrProblem(env);
  const problems = mode === 'production' ? productionServerProblems(env) : developmentServerProblems(env);
  if (problems.length > 0) throw new InsecureConfigurationError(problems);
  return mode;
}

/** For commands that only need a database: in production every listed URL must be verified TLS. */
export function assertSecureDatabaseConfig(variables: readonly string[], env: NodeJS.ProcessEnv = process.env): RuntimeMode {
  const mode = modeOrProblem(env);
  const problems = mode === 'production' ? databaseProblems(variables, env) : [];
  if (problems.length > 0) throw new InsecureConfigurationError(problems);
  return mode;
}

function modeOrProblem(env: NodeJS.ProcessEnv): RuntimeMode {
  try {
    return runtimeMode(env);
  } catch (error) {
    throw new InsecureConfigurationError([(error as Error).message]);
  }
}

function productionServerProblems(env: NodeJS.ProcessEnv): string[] {
  const problems: string[] = [];
  if (env.TENENTIS_AUTH !== 'oidc') problems.push('TENENTIS_AUTH must be "oidc" in production');
  if (env.TENENTIS_DEV_TOKENS) problems.push('TENENTIS_DEV_TOKENS must not be set in production');
  if (env[DEV_NON_LOOPBACK_ENV]) problems.push(`${DEV_NON_LOOPBACK_ENV} must not be set in production`);

  problems.push(...providerUrlProblems('TENENTIS_OIDC_ISSUER', env.TENENTIS_OIDC_ISSUER, true));
  if (env.TENENTIS_OIDC_JWKS_URI) problems.push(...providerUrlProblems('TENENTIS_OIDC_JWKS_URI', env.TENENTIS_OIDC_JWKS_URI, false));
  const audience = env.TENENTIS_OIDC_AUDIENCE;
  if (!audience?.trim()) problems.push('TENENTIS_OIDC_AUDIENCE is required in production');
  else if (audience !== audience.trim()) problems.push('TENENTIS_OIDC_AUDIENCE has leading or trailing spaces');

  problems.push(...databaseProblems([ROLE_ENV.app, ROLE_ENV.authz], env));
  return problems;
}

function developmentServerProblems(env: NodeJS.ProcessEnv): string[] {
  const host = env.HOST || '127.0.0.1';
  if (isLoopback(host) || env[DEV_NON_LOOPBACK_ENV] === '1') return [];
  return [
    `outside production the server listens on this machine only: use HOST=127.0.0.1, or set ${DEV_NON_LOOPBACK_ENV}=1 ` +
      'if something else limits access, such as a container port published on 127.0.0.1',
  ];
}

function databaseProblems(variables: readonly string[], env: NodeJS.ProcessEnv): string[] {
  const problems: string[] = [];
  // Node's global switch turns off certificate checks for PostgreSQL and for the identity provider.
  if (env.NODE_TLS_REJECT_UNAUTHORIZED !== undefined && env.NODE_TLS_REJECT_UNAUTHORIZED !== '1') {
    problems.push('NODE_TLS_REJECT_UNAUTHORIZED must not be set in production; it can disable certificate verification');
  }
  for (const name of variables) {
    const url = env[name];
    const problem = url ? databaseUrlProblem(url) : 'is required in production';
    if (problem) problems.push(`${name} ${problem}`);
  }
  return problems;
}

function providerUrlProblems(name: string, value: string | undefined, isIssuer: boolean): string[] {
  if (!value) return [`${name} is required in production`];
  if (value !== value.trim() || !URL.canParse(value)) return [`${name} is not a valid URL`];
  const url = new URL(value);
  const problems: string[] = [];
  if (url.protocol !== 'https:') problems.push(`${name} must use https`);
  if (url.username || url.password) problems.push(`${name} must not contain credentials`);
  if (isLoopback(url.hostname)) problems.push(`${name} must be a hosted provider, not this machine`);
  // OpenID Connect Discovery 1.0, section 3: an issuer has no query or fragment.
  if (isIssuer && (url.search || url.hash)) problems.push(`${name} must not have a query or fragment`);
  return problems;
}

function isLoopback(host: string): boolean {
  const name = host.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  return name === 'localhost' || name.endsWith('.localhost') || name === '::1' || /^127(\.\d+){3}$/.test(name);
}

/**
 * Text for a failed start: messages only, no stack. Our own checks never put a
 * value in a message; this also covers text from the driver and the runtime.
 */
export function describeStartupFailure(error: unknown, env: NodeJS.ProcessEnv = process.env): string {
  const parts: string[] = [];
  for (let e: unknown = error; e instanceof Error && parts.length < 4; e = e.cause) {
    parts.push(e.message || (e as NodeJS.ErrnoException).code || e.name);
  }
  let text = parts.length > 0 ? parts.join(': ') : 'unknown error';
  for (const secret of secretsIn(env)) text = text.replaceAll(secret, '[redacted]');
  return text.replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/@]*@/gi, '$1[redacted]@');
}

function secretsIn(env: NodeJS.ProcessEnv): string[] {
  const secrets: string[] = [];
  for (const [name, value] of Object.entries(env)) {
    if (!value || !name.startsWith('TENENTIS_')) continue;
    if (/PASSWORD/.test(name)) secrets.push(value);
    if (name === 'TENENTIS_DEV_TOKENS') secrets.push(...value.split(',').map((entry) => entry.split(':')[0]!));
    if (/_URL$/.test(name)) {
      secrets.push(value);
      const raw = /:\/\/[^:@/]*:([^@]*)@/.exec(value)?.[1];
      if (raw) secrets.push(raw);
      if (raw && URL.canParse(value)) {
        try {
          secrets.push(decodeURIComponent(raw));
        } catch {
          // not percent-encoded: the raw form is already listed
        }
      }
    }
  }
  return secrets.filter((s) => s.length >= 4).sort((a, b) => b.length - a.length);
}
