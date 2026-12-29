/** The API for bench/run.ts, in a thread of its own. Tokens are "<24 characters>s<number>". */
import type { AddressInfo } from 'node:net';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { parentPort, workerData } from 'node:worker_threads';
import { createPool } from '../src/db/pools.ts';
import { TenantBoundary } from '../src/http/boundary.ts';
import { createTenentisServer } from '../src/http/server.ts';
import { MembershipAuthorizer } from '../src/identity/authorizer.ts';
import { createTrustedPrincipal, type PrincipalVerifier } from '../src/identity/principal.ts';

const { app, authz, poolSize, issuer } = workerData as { app: string; authz: string; poolSize: number; issuer: string };
// Verifying a signature is not part of the measurement; an OIDC verifier adds it on top.
const verifier: PrincipalVerifier = {
  name: 'bench',
  verify: async (request) => createTrustedPrincipal({ issuer, subject: String(request.headers.authorization).slice('Bearer '.length + 24), verifiedBy: 'bench' }),
};
const server = createTenentisServer({
  boundary: new TenantBoundary({
    verifier,
    authorizer: new MembershipAuthorizer(createPool('authz', { connectionString: authz, max: 5 })),
    appPool: createPool('app', { connectionString: app, max: poolSize }),
  }),
});
const delay = monitorEventLoopDelay({ resolution: 5 });
server.listen(0, '127.0.0.1', () => {
  delay.enable();
  parentPort!.postMessage((server.address() as AddressInfo).port);
});
parentPort!.on('message', () => parentPort!.postMessage({ p99: delay.percentile(99) / 1e6 - 5, rss: process.memoryUsage().rss }));
