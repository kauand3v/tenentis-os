import pg from 'pg';

/**
 * The host node-postgres really connects to. Reading it from the URL is not
 * enough: in `postgres://localhost/db?host=other` the parameter wins.
 */
export function connectionHost(connectionString: string): string {
  return new pg.Client({ connectionString }).host;
}

/**
 * Why a URL does not guarantee verified TLS (certificate chain and host name),
 * or null when it does. Never contains any part of the URL.
 *
 * Two checks on purpose. The text must say verify-full once: today the driver
 * treats `require` the same way, but pg 9 will weaken it. The driver's own
 * parsed settings must then agree, so no other parameter can undo it.
 */
export function databaseUrlProblem(connectionString: string): string | null {
  const advice = 'must contain sslmode=verify-full exactly once, so that the server certificate and host name are verified';
  let modes: string[];
  let ssl: unknown;
  try {
    modes = new URL(connectionString).searchParams.getAll('sslmode');
    if (modes.length !== 1 || modes[0] !== 'verify-full') return advice;
    ssl = (new pg.Client({ connectionString }) as unknown as { connectionParameters: { ssl: unknown } }).connectionParameters.ssl;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).syscall) return 'names a certificate file (sslrootcert, sslcert or sslkey) that cannot be read';
    return 'is not a valid postgres:// URL';
  }
  const verified = typeof ssl === 'object' && ssl !== null && !('rejectUnauthorized' in ssl) && !('checkServerIdentity' in ssl);
  return verified ? null : advice;
}
