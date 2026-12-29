import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';

/** A throwaway certificate authority, created with the openssl command line tool. */
export class TestAuthority {
  readonly #dir = mkdtempSync(join(tmpdir(), 'tenentis-tls-'));
  readonly caFile = join(this.#dir, 'ca.pem');

  constructor() {
    this.#openssl('req', '-x509', ...NEW_KEY, '-keyout', 'ca.key', '-out', 'ca.pem', '-days', '2', '-subj', '/CN=Tenentis test CA');
  }

  issue(...hostnames: string[]): { key: string; cert: string } {
    writeFileSync(join(this.#dir, 'ext'), `subjectAltName=${hostnames.map((h) => `DNS:${h}`).join(',')}\n`);
    this.#openssl('req', ...NEW_KEY, '-keyout', 'server.key', '-out', 'server.csr', '-subj', '/CN=test');
    this.#openssl('x509', '-req', '-in', 'server.csr', '-CA', 'ca.pem', '-CAkey', 'ca.key', '-CAcreateserial', '-days', '2', '-extfile', 'ext', '-out', 'server.pem');
    const read = (name: string) => readFileSync(join(this.#dir, name), 'utf8');
    return { key: read('server.key'), cert: read('server.pem') };
  }

  remove(): void {
    rmSync(this.#dir, { recursive: true, force: true });
  }

  #openssl(...args: string[]): void {
    execFileSync('openssl', args, { cwd: this.#dir, stdio: 'pipe' });
  }
}

const NEW_KEY = ['-newkey', 'rsa:2048', '-nodes'];

/**
 * Turns TLS on or off on the disposable test server, over SQL so that it works
 * for a local server and a container alike. Existing connections, and clients
 * that do not ask for TLS, are unaffected.
 */
export async function setServerTls(privilegedUrl: string, tls: { key: string; cert: string } | 'off' | 'reset'): Promise<void> {
  await withClient(privilegedUrl, async (client) => {
    if (typeof tls === 'object') {
      for (const [name, pem] of [['key', tls.key], ['crt', tls.cert]] as const) {
        const lines = client.escapeLiteral(pem.trim());
        // PostgreSQL runs the program in its data directory.
        await client.query(
          `COPY (SELECT unnest(string_to_array(${lines}, E'\\n'))) TO PROGRAM 'umask 077; cat > tenentis-test.${name}'`,
        );
      }
      await client.query("ALTER SYSTEM SET ssl_key_file = 'tenentis-test.key'");
      await client.query("ALTER SYSTEM SET ssl_cert_file = 'tenentis-test.crt'");
    }
    if (tls === 'reset') {
      for (const setting of ['ssl', 'ssl_key_file', 'ssl_cert_file']) await client.query(`ALTER SYSTEM RESET ${setting}`);
    } else {
      await client.query(`ALTER SYSTEM SET ssl = ${tls === 'off' ? 'off' : 'on'}`);
    }
    await client.query('SELECT pg_reload_conf()');
    if (tls === 'reset') await client.query("COPY (SELECT 1) TO PROGRAM 'cat > /dev/null; rm -f tenentis-test.key tenentis-test.crt'");
  });
  if (tls === 'reset') return;
  const want = tls === 'off' ? 'off' : 'on';
  for (let attempt = 0; attempt < 50; attempt++) {
    // A new connection starts with the settings the server process has loaded.
    const ssl = await withClient(privilegedUrl, async (client) => (await client.query('SHOW ssl')).rows[0].ssl);
    if (ssl === want) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`the test server did not turn ssl ${want}`);
}

async function withClient<T>(connectionString: string, work: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString });
  await client.connect();
  try {
    return await work(client);
  } finally {
    await client.end();
  }
}
