/**
 * The one place that decides whether this process runs in production.
 *
 * NODE_ENV must be exactly "production", "development" or "test". Unset or
 * empty means PRODUCTION: a forgotten variable must cost a refused start, never
 * a server with development shortcuts. Any other spelling ("prod",
 * "Production", "staging") is refused instead of guessed.
 */
export type RuntimeMode = 'production' | 'development' | 'test';

export function runtimeMode(env: NodeJS.ProcessEnv = process.env): RuntimeMode {
  const value = env.NODE_ENV;
  if (!value) return 'production';
  if (value === 'production' || value === 'development' || value === 'test') return value;
  throw new Error('NODE_ENV must be exactly "production", "development" or "test" (unset means production)');
}

export function isProduction(env: NodeJS.ProcessEnv = process.env): boolean {
  return runtimeMode(env) === 'production';
}

/**
 * For tools that create synthetic data on a disposable local server (demo,
 * assurance attacks, .env generator). They have their own target checks, so an
 * unset NODE_ENV is fine; production or an unknown value is not.
 */
export function refuseDeclaredProduction(what: string, env: NodeJS.ProcessEnv = process.env): void {
  if (env.NODE_ENV && isProduction(env)) throw new Error(`${what} must not run with NODE_ENV=production`);
}
