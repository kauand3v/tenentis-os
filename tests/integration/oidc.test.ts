import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { TenantBoundary } from '../../src/http/boundary.ts';
import { createTenentisServer } from '../../src/http/server.ts';
import { OidcTokenVerifier } from '../../src/identity/adapters/oidc-token-verifier.ts';
import { MembershipAuthorizer } from '../../src/identity/authorizer.ts';
import { createTwoTenantWorld, openPools, type Pools, type TwoTenantWorld } from '../support/fixtures.ts';
import { AUDIENCE, LocalIssuer } from '../support/oidc-issuer.ts';

let pools: Pools;
let world: TwoTenantWorld;
let issuer: LocalIssuer;
let server: Server;
let base: string;
let errors: unknown[] = [];

beforeAll(async () => {
  pools = openPools();
  world = await createTwoTenantWorld(pools);
  issuer = await LocalIssuer.start();
  const verifier = await OidcTokenVerifier.connect({ issuer: issuer.url, audience: AUDIENCE });
  const boundary = new TenantBoundary({ verifier, authorizer: new MembershipAuthorizer(pools.authz), appPool: pools.app });
  server = createTenentisServer({ boundary, onError: (e) => errors.push(e) });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

beforeEach(() => {
  errors = [];
});

afterAll(async () => {
  await new Promise<void>((resolve) => server?.close(() => resolve()));
  await issuer?.stop();
  await pools?.end();
});

async function join(tenantId: string, externalId: string, role: 'owner' | 'viewer' = 'owner'): Promise<string> {
  const subject = await world.provisioning.ensureSubject({ issuer: issuer.url, externalId });
  await world.provisioning.grantMembership({ tenantId, subjectId: subject.id, role });
  return subject.id;
}

async function call(tenantId: string, token: string, init: RequestInit = {}): Promise<{ status: number; body: any }> {
  const res = await fetch(`${base}/v1/tenants/${tenantId}/contacts`, {
    ...init,
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...init.headers },
  });
  return { status: res.status, body: await res.json() };
}

describe('OIDC identities at the tenant boundary', () => {
  it('a provisioned member works in their tenant and is refused in another', async () => {
    await join(world.tenantA.id, 'oidc-owner');
    const token = await issuer.token('oidc-owner');
    const created = await call(world.tenantA.id, token, { method: 'POST', body: JSON.stringify({ displayName: 'Via OIDC' }) });
    expect(created.status).toBe(201);
    expect((await call(world.tenantA.id, token)).body.data.map((c: any) => c.display_name)).toContain('Via OIDC');
    expect((await call(world.tenantB.id, token)).status).toBe(403);
  });

  it('tenant and role claims in a validly signed token grant nothing', async () => {
    await join(world.tenantA.id, 'oidc-viewer', 'viewer');
    const claims = { tenant_id: world.tenantB.id, org_id: world.tenantB.id, role: 'owner', roles: ['owner'], scope: 'contacts.write' };
    const token = await issuer.token('oidc-viewer', { claims });
    expect((await call(world.tenantB.id, token)).status).toBe(403);
    expect((await call(world.tenantA.id, token)).status).toBe(200);
    const write = await call(world.tenantA.id, token, { method: 'POST', body: JSON.stringify({ displayName: 'x' }) });
    expect(write.status).toBe(403);
  });

  it('a valid token of an unprovisioned user is authenticated but not authorized', async () => {
    expect((await call(world.tenantA.id, await issuer.token('stranger'))).status).toBe(403);
  });

  it('the same subject name under another issuer is a different identity', async () => {
    expect((await call(world.tenantA.id, await issuer.token(world.alice.externalId))).status).toBe(403);
  });

  it('a revoked membership stops an unexpired token', async () => {
    const subjectId = await join(world.tenantA.id, 'oidc-leaver');
    const token = await issuer.token('oidc-leaver');
    expect((await call(world.tenantA.id, token)).status).toBe(200);
    await world.provisioning.setMembershipStatus(world.tenantA.id, subjectId, 'revoked');
    expect((await call(world.tenantA.id, token)).status).toBe(403);
  });

  it('an expired token is unauthenticated', async () => {
    await join(world.tenantA.id, 'oidc-expired');
    const token = await issuer.token('oidc-expired', { claims: { exp: Math.floor(Date.now() / 1000) - 60 } });
    expect((await call(world.tenantA.id, token)).status).toBe(401);
  });

  it('unreachable signing keys give a 503 without detail, and the cause is reported to the operator', async () => {
    const verifier = await OidcTokenVerifier.connect({ issuer: issuer.url, audience: AUDIENCE });
    const boundary = new TenantBoundary({ verifier, authorizer: new MembershipAuthorizer(pools.authz), appPool: pools.app });
    const cold = createTenentisServer({ boundary, onError: (e) => errors.push(e) });
    await new Promise<void>((resolve) => cold.listen(0, '127.0.0.1', resolve));
    issuer.jwksStatus = 500;
    try {
      const url = `http://127.0.0.1:${(cold.address() as AddressInfo).port}/v1/tenants/${world.tenantA.id}/contacts`;
      const res = await fetch(url, { headers: { authorization: `Bearer ${await issuer.token('oidc-owner')}` } });
      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({
        error: 'identity_provider_unavailable',
        message: 'authentication is temporarily unavailable',
      });
      expect(errors).toHaveLength(1);
      expect((errors[0] as Error).cause).toBeInstanceOf(Error);
    } finally {
      issuer.jwksStatus = 200;
      await new Promise<void>((resolve) => cold.close(() => resolve()));
    }
  });
});
