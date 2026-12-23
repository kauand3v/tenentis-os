import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';
import { urls } from '../support/fixtures.ts';

// node-pg emits 'error' on a checked-out client whose connection dies. With no
// listener Node.js ends the process, so one terminated backend (a restart, a
// failover, or the 30 s idle-in-transaction timeout) would take down every
// request of every tenant. A child process shows that; a Vitest worker would
// hide it behind its own handlers.
it('a backend that dies inside a tenant transaction fails that operation, not the process', async () => {
  const script = fileURLToPath(new URL('../support/lost-connection.ts', import.meta.url));
  const { stdout } = await promisify(execFile)(process.execPath, [script], {
    env: { ...process.env, APP_URL: urls().app, AUTHZ_URL: urls().authz, ADMIN_URL: urls().admin },
  });
  expect(stdout.trim().split('\n')).toEqual(['tenant operation rejected', 'provisioning rejected', 'next operation works']);
});
