import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { loadAssuranceConfig } from '../../src/assurance/config.ts';

export const ROOT = fileURLToPath(new URL('../../', import.meta.url));
export const config = await loadAssuranceConfig(`${ROOT}assurance.config.json`);

/** Same server and same rules as the security gate. Missing means failure, not a skip. */
export function adminUrl(): string {
  const url = process.env.TENENTIS_TEST_DATABASE_ADMIN_URL;
  if (!url) throw new Error('TENENTIS_TEST_DATABASE_ADMIN_URL is required for the assurance tests');
  return url;
}

export async function execute(url: string, text: string): Promise<void> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    await client.query(text);
  } finally {
    await client.end();
  }
}
