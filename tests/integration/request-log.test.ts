import type { AddressInfo } from 'node:net';
import { expect, it } from 'vitest';
import { TenantBoundary } from '../../src/http/boundary.ts';
import { createTenentisServer, type RequestRecord } from '../../src/http/server.ts';
import { StaticTokenVerifier } from '../../src/identity/adapters/static-token-verifier.ts';
import { MembershipAuthorizer } from '../../src/identity/authorizer.ts';
import { createTwoTenantWorld, ISSUER, openPools } from '../support/fixtures.ts';

it('logs who asked for which tenant and why it was refused, without client-supplied text', async () => {
  const pools = openPools();
  const world = await createTwoTenantWorld(pools);
  const { alice, tenantA, tenantB } = world;
  const records: RequestRecord[] = [];
  const verifier = new StaticTokenVerifier([{ token: alice.token, issuer: ISSUER, subject: alice.externalId }]);
  const server = createTenentisServer({
    boundary: new TenantBoundary({ verifier, authorizer: new MembershipAuthorizer(pools.authz), appPool: pools.app }),
    onRequest: (r) => records.push(r),
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/tenants`;
  const auth = { authorization: `Bearer ${alice.token}` };
  try {
    const responses = [
      await fetch(`${base}/${tenantA.id}/contacts?field=secret-query&value=1`, { headers: auth }),
      await fetch(`${base}/${tenantA.id}/contacts`, { headers: auth }),
      await fetch(`${base}/${tenantB.id}/contacts`, { headers: auth }),
      await fetch(`${base}/secret-path/contacts`, { headers: { authorization: 'Bearer secret-token' } }),
      await fetch(`${base}/secret-path/nothing`),
    ];
    await Promise.all(responses.map((r) => r.text()));
    const route = '/v1/tenants/:tenantId/contacts';
    expect(records).toMatchObject([
      { status: 422, route, requestedTenantId: tenantA.id, subjectId: alice.subjectId, error: 'validation_failed' },
      { status: 200, route, requestedTenantId: tenantA.id, subjectId: alice.subjectId, error: null, denialReason: null },
      { status: 403, route, requestedTenantId: tenantB.id, subjectId: null, error: 'forbidden', denialReason: 'no membership' },
      { status: 401, route, requestedTenantId: null, subjectId: null, error: 'unauthenticated' },
      { status: 404, route: null, requestedTenantId: null, error: null },
    ]);
    expect(responses.map((r) => r.headers.get('x-request-id'))).toEqual(records.map((r) => r.requestId));
    expect(JSON.stringify(records)).not.toContain('secret');
    expect(JSON.stringify(records)).not.toContain(alice.token);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await pools.end();
  }
});
