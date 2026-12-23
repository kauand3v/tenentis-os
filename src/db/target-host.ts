import pg from 'pg';

/**
 * The host node-postgres really connects to. Reading it from the URL is not
 * enough: in `postgres://localhost/db?host=other` the parameter wins.
 */
export function connectionHost(connectionString: string): string {
  return new pg.Client({ connectionString }).host;
}
