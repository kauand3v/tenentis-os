import { connect, type AddressInfo } from 'node:net';
import { expect, it } from 'vitest';
import { TenantBoundary } from '../../src/http/boundary.ts';
import { createTenentisServer, type ServerOptions } from '../../src/http/server.ts';
import { StaticTokenVerifier } from '../../src/identity/adapters/static-token-verifier.ts';

const verifier = new StaticTokenVerifier([{ token: 'x'.repeat(32), issuer: 'https://idp.test', subject: 's' }]);
const authorizer = { authorize: () => Promise.reject(new Error('unexpected')) };

/** Sends a raw request line, so paths that fetch() would normalize can be tested. */
async function statuses(options: Omit<ServerOptions, 'boundary'>, ...requests: string[]): Promise<(string | undefined)[]> {
  const server = createTenentisServer({ boundary: new TenantBoundary({ verifier, authorizer, appPool: null as never }), ...options });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const out: (string | undefined)[] = [];
    for (const path of requests) {
      out.push(await new Promise((resolve, reject) => {
        const socket = connect((server.address() as AddressInfo).port, '127.0.0.1', () =>
          socket.write(`GET ${path} HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${'x'.repeat(32)}\r\nConnection: close\r\n\r\n`));
        let text = '';
        socket.on('data', (d) => (text += d)).on('end', () => resolve(/^HTTP\/1\.1 (\d+)/.exec(text)?.[1])).on('error', reject);
      }));
    }
    return out;
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

const fails = (): never => {
  throw new Error('the log sink is broken');
};
const tenantPath = '/v1/tenants/00000000-0000-4000-8000-000000000000/contacts';

// An unhandled rejection would end the process, and Vitest reports one as a failed run.
it('a logging callback that throws does not stop the server', async () => {
  expect(await statuses({ onRequest: fails, onError: fails }, '/healthz', tenantPath, '/healthz')).toEqual(['200', '500', '200']);
});

it('a path that is not a URL is the client\'s mistake, not a server error', async () => {
  const errors: unknown[] = [];
  expect(await statuses({ onError: (e) => errors.push(e) }, '//', '/healthz')).toEqual(['400', '200']);
  expect(errors).toEqual([]);
});
