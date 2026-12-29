import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, expect, it } from 'vitest';
import { loadSecretFiles } from '../../src/config/secret-files.ts';

const dir = mkdtempSync(join(tmpdir(), 'tenentis-secrets-'));
const file = (name: string, content: string) => (writeFileSync(join(dir, name), content), join(dir, name));
afterAll(() => rmSync(dir, { recursive: true }));

it('reads a secret from its file, and nothing that is not a secret', () => {
  const env: NodeJS.ProcessEnv = { TENENTIS_APP_DATABASE_URL_FILE: file('a', 'postgres://x\n'), TENENTIS_JOB_SIGNING_KEYS_FILE: file('k', 'k1,k2'), TENENTIS_EXTRA_CA_FILE: '/nowhere', NODE_ENV_FILE: file('n', 'development') };
  loadSecretFiles(env);
  expect([env.TENENTIS_APP_DATABASE_URL, env.TENENTIS_JOB_SIGNING_KEYS, env.TENENTIS_EXTRA_CA, env.NODE_ENV]).toEqual(['postgres://x', 'k1,k2', undefined, undefined]);
});

it('refuses doubtful settings, all at once and without quoting a value', () => {
  const env = {
    TENENTIS_APP_DATABASE_URL: 'secret-value', TENENTIS_APP_DATABASE_URL_FILE: file('b', 'other-secret'), TENENTIS_ADMIN_PASSWORD_FILE: join(dir, 'missing'),
    TENENTIS_APP_PASSWORD_FILE: file('empty', '\n'), TENENTIS_JOB_SIGNING_KEYS_FILE: file('lines', 'secret-one\nsecret-two'),
  };
  let message = '';
  try {
    loadSecretFiles(env);
  } catch (error) {
    message = (error as Error).message;
  }
  for (const reason of [/both set/, /ADMIN_PASSWORD_FILE names a file that cannot be read \(ENOENT\)/, /empty file/, /more than one line/]) expect(message).toMatch(reason);
  expect(message).not.toMatch(/secret-/);
});
