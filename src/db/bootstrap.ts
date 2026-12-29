import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

/**
 * Executes db/bootstrap/001_roles_and_database.sql with a privileged
 * connection. Passwords are passed as bind parameters into transaction-local
 * settings; the SQL quotes them server-side. Nothing secret is interpolated
 * into SQL text on the client.
 *
 * The privileged connection is used ONLY here. It must never be configured in
 * an application process.
 */
export const BOOTSTRAP_SQL = fileURLToPath(new URL('../../db/bootstrap/001_roles_and_database.sql', import.meta.url));

export interface BootstrapPasswords {
  readonly migrator: string;
  readonly app: string;
  readonly authz: string;
  readonly admin: string;
  /** Optional roles. Without a password they exist but cannot log in. */
  readonly members?: string;
  readonly worker?: string;
  readonly eraser?: string;
}

export async function runBootstrap(privilegedUrl: string, passwords: BootstrapPasswords): Promise<void> {
  const script = await readFile(BOOTSTRAP_SQL, 'utf8');
  const client = new pg.Client({ connectionString: privilegedUrl, application_name: 'tenentis-bootstrap' });
  await client.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      `SELECT set_config('tenentis_bootstrap.migrator_password', $1, true),
              set_config('tenentis_bootstrap.app_password', $2, true),
              set_config('tenentis_bootstrap.authz_password', $3, true),
              set_config('tenentis_bootstrap.admin_password', $4, true),
              set_config('tenentis_bootstrap.members_password', $5, true),
              set_config('tenentis_bootstrap.worker_password', $6, true),
              set_config('tenentis_bootstrap.eraser_password', $7, true)`,
      [passwords.migrator, passwords.app, passwords.authz, passwords.admin, passwords.members ?? '', passwords.worker ?? '', passwords.eraser ?? ''],
    );
    await client.query(script);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    await client.end();
  }
}
