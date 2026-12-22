import { request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TenantBoundary } from '../../src/http/boundary.ts';
import { createTenentisServer } from '../../src/http/server.ts';
import { StaticTokenVerifier } from '../../src/identity/adapters/static-token-verifier.ts';
import { MembershipAuthorizer, type TenantAuthorizer } from '../../src/identity/authorizer.ts';
import { createTwoTenantWorld, ISSUER, openPools, type Member, type Pools, type TwoTenantWorld } from '../support/fixtures.ts';

let pools: Pools;
let world: TwoTenantWorld;
let server: Server;
let base: string;
let dave: Member; // member of A, revoked during the test
let unexpected: unknown[] = [];

beforeAll(async () => {
  pools = openPools();
  world = await createTwoTenantWorld(pools);
  dave = await world.addMember(world.tenantA, 'member');
  const verifier = new StaticTokenVerifier(
    [world.alice, world.bob, world.carol, dave].map((m) => ({ token: m.token, issuer: ISSUER, subject: m.externalId })),
  );
  const boundary = new TenantBoundary({ verifier, authorizer: new MembershipAuthorizer(pools.authz), appPool: pools.app });
  server = createTenentisServer({ boundary, onError: (e) => unexpected.push(e) });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server?.close(() => resolve()));
  await pools?.end();
  expect(unexpected).toEqual([]);
});

async function call(
  method: string,
  path: string,
  opts: { token?: string; body?: unknown; headers?: Record<string, string> } = {},
): Promise<{ status: number; body: any }> {
  const headers: Record<string, string> = { ...opts.headers };
  if (opts.token) headers.authorization = `Bearer ${opts.token}`;
  if (opts.body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(`${base}${path}`, {
    method,
    headers,
    ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

const contactsPath = (tenantId: string) => `/v1/tenants/${tenantId}/contacts`;

describe('authentication at the request boundary', () => {
  it('rejects requests without credentials before any tenant work happens', async () => {
    const r = await call('POST', contactsPath(world.tenantA.id), { body: { displayName: 'anon' } });
    expect(r.status).toBe(401);
    const list = await call('GET', contactsPath(world.tenantA.id), { token: world.alice.token });
    expect(list.body.data.map((c: any) => c.display_name)).not.toContain('anon');
  });

  it('rejects unknown or malformed tokens', async () => {
    expect((await call('GET', contactsPath(world.tenantA.id), { token: 'x'.repeat(40) })).status).toBe(401);
    expect(
      (await call('GET', contactsPath(world.tenantA.id), { headers: { authorization: 'Basic abc' } })).status,
    ).toBe(401);
  });

  it('a tenant header without credentials is still unauthenticated', async () => {
    const r = await call('GET', contactsPath(world.tenantA.id), { headers: { 'x-tenant-id': world.tenantA.id } });
    expect(r.status).toBe(401);
  });
});

describe('organization selection and spoofing', () => {
  it('a member can use their own tenant', async () => {
    const created = await call('POST', contactsPath(world.tenantA.id), {
      token: world.alice.token,
      body: { displayName: 'Alice contact' },
    });
    expect(created.status).toBe(201);
    const list = await call('GET', contactsPath(world.tenantA.id), { token: world.alice.token });
    expect(list.status).toBe(200);
    expect(list.body.data.map((c: any) => c.display_name)).toContain('Alice contact');
  });

  it("a member of A asking for tenant B's route is forbidden", async () => {
    const r = await call('GET', contactsPath(world.tenantB.id), { token: world.alice.token });
    expect(r.status).toBe(403);
    expect(r.body).toEqual({ error: 'forbidden', message: 'access to this tenant is not permitted' });
  });

  it('spoofed tenant/organization headers are ignored', async () => {
    await call('POST', contactsPath(world.tenantB.id), { token: world.bob.token, body: { displayName: 'Bob secret' } });
    const r = await call('GET', contactsPath(world.tenantA.id), {
      token: world.alice.token,
      headers: { 'x-tenant-id': world.tenantB.id, 'x-organization-id': world.tenantB.id, 'x-org-id': world.tenantB.id },
    });
    expect(r.status).toBe(200);
    const names = r.body.data.map((c: any) => c.display_name);
    expect(names).not.toContain('Bob secret');
    expect(names).toContain('Alice contact');
  });

  it('a tenant_id in the request body is ignored; the row lands in the authorized tenant', async () => {
    const r = await call('POST', contactsPath(world.tenantA.id), {
      token: world.alice.token,
      body: { displayName: 'body says B', tenant_id: world.tenantB.id, tenantId: world.tenantB.id },
    });
    expect(r.status).toBe(201);
    const inB = await call('GET', contactsPath(world.tenantB.id), { token: world.bob.token });
    expect(inB.body.data.map((c: any) => c.display_name)).not.toContain('body says B');
    const inA = await call('GET', `${contactsPath(world.tenantA.id)}/${r.body.data.id}`, { token: world.alice.token });
    expect(inA.status).toBe(200);
  });

  it("fetching another tenant's record id through your own tenant route returns 404", async () => {
    const b = await call('POST', contactsPath(world.tenantB.id), { token: world.bob.token, body: { displayName: 'B record' } });
    const r = await call('GET', `${contactsPath(world.tenantA.id)}/${b.body.data.id}`, { token: world.alice.token });
    expect(r.status).toBe(404);
  });

  it('malformed tenant ids in the route are forbidden', async () => {
    const r = await call('GET', `/v1/tenants/not-a-uuid/contacts`, { token: world.alice.token });
    expect(r.status).toBe(403);
  });

  it('a revoked membership stops working on the next request', async () => {
    expect((await call('GET', contactsPath(world.tenantA.id), { token: dave.token })).status).toBe(200);
    await world.provisioning.setMembershipStatus(world.tenantA.id, dave.subjectId, 'revoked');
    expect((await call('GET', contactsPath(world.tenantA.id), { token: dave.token })).status).toBe(403);
  });

  it('role permissions apply per route: viewers read but cannot write or read audit', async () => {
    expect((await call('GET', contactsPath(world.tenantA.id), { token: world.carol.token })).status).toBe(200);
    expect(
      (await call('POST', contactsPath(world.tenantA.id), { token: world.carol.token, body: { displayName: 'x' } })).status,
    ).toBe(403);
    expect((await call('GET', `/v1/tenants/${world.tenantA.id}/audit-events`, { token: world.carol.token })).status).toBe(403);
  });
});

describe('tenant extension fields through the API', () => {
  it('defines a field, validates writes, filters by it, and keeps definitions tenant-local', async () => {
    const fieldsA = `/v1/tenants/${world.tenantA.id}/fields/contact`;
    const def = await call('POST', fieldsA, {
      token: world.alice.token,
      body: { key: 'tier', label: 'Tier', dataType: 'enum', options: { choices: ['gold', 'silver'] } },
    });
    expect(def.status).toBe(201);

    const ok = await call('POST', contactsPath(world.tenantA.id), {
      token: world.alice.token,
      body: { displayName: 'Gold customer', customFields: { tier: 'gold' } },
    });
    expect(ok.status).toBe(201);
    expect(ok.body.data.custom_fields).toEqual({ tier: 'gold' });

    const badChoice = await call('POST', contactsPath(world.tenantA.id), {
      token: world.alice.token,
      body: { displayName: 'x', customFields: { tier: 'platinum' } },
    });
    expect(badChoice.status).toBe(422);

    const unknown = await call('POST', contactsPath(world.tenantA.id), {
      token: world.alice.token,
      body: { displayName: 'x', customFields: { ssn: '123' } },
    });
    expect(unknown.status).toBe(422);

    const nested = await call('POST', contactsPath(world.tenantA.id), {
      token: world.alice.token,
      body: { displayName: 'x', customFields: { tier: { $ne: null } } },
    });
    expect(nested.status).toBe(422);

    const filtered = await call('GET', `${contactsPath(world.tenantA.id)}?field=tier&value=${encodeURIComponent('"gold"')}`, {
      token: world.alice.token,
    });
    expect(filtered.status).toBe(200);
    expect(filtered.body.data.map((c: any) => c.display_name)).toEqual(['Gold customer']);

    // Tenant B has no "tier" field: it cannot write or filter by A's definition.
    const inB = await call('POST', contactsPath(world.tenantB.id), {
      token: world.bob.token,
      body: { displayName: 'x', customFields: { tier: 'gold' } },
    });
    expect(inB.status).toBe(422);
    const listB = await call('GET', `/v1/tenants/${world.tenantB.id}/fields/contact`, { token: world.bob.token });
    expect(listB.body.data).toEqual([]);
  });

  it('only admins and owners can define fields', async () => {
    const r = await call('POST', `/v1/tenants/${world.tenantA.id}/fields/contact`, {
      token: world.carol.token,
      body: { key: 'score', label: 'Score', dataType: 'number' },
    });
    expect(r.status).toBe(403);
  });
});

describe('audit trail', () => {
  it("an owner sees their tenant's events, attributed to them, and none of the other tenant's", async () => {
    const r = await call('GET', `/v1/tenants/${world.tenantA.id}/audit-events`, { token: world.alice.token });
    expect(r.status).toBe(200);
    const types = r.body.data.map((e: any) => e.event_type);
    expect(types).toContain('contacts.contact.created');
    const subjectEvents = r.body.data.filter((e: any) => e.actor_kind === 'subject');
    expect(subjectEvents.every((e: any) => [world.alice.subjectId, dave.subjectId].includes(e.actor_subject_id))).toBe(true);
    expect(subjectEvents.some((e: any) => e.actor_subject_id === world.bob.subjectId)).toBe(false);
  });
});

describe('transport hygiene', () => {
  it('rejects non-JSON bodies and oversized payloads', async () => {
    const res = await fetch(`${base}${contactsPath(world.tenantA.id)}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${world.alice.token}`, 'content-type': 'text/plain' },
      body: 'hello',
    });
    expect(res.status).toBe(415);
    const big = await call('POST', contactsPath(world.tenantA.id), {
      token: world.alice.token,
      body: { displayName: 'x', padding: 'y'.repeat(70_000) },
    });
    expect(big.status).toBe(413);
  });

  it('malformed percent-encoding in the path is a client error, not a 500', async () => {
    const before = unexpected.length;
    const r = await call('GET', `/v1/tenants/${world.tenantA.id}/contacts/%E0%A4%A`, { token: world.alice.token });
    expect(r.status).toBe(400);
    expect(r.body.error).toBe('bad_request');
    const t = await call('GET', '/v1/tenants/%ZZ/contacts', { token: world.alice.token });
    expect(t.status).toBe(400);
    expect(unexpected.length).toBe(before);
  });

  it('unauthenticated requests are rejected before the request body is parsed', async () => {
    const res = await fetch(`${base}${contactsPath(world.tenantA.id)}`, {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: 'not json',
    });
    expect(res.status).toBe(401);
  });

  it('a membership revoked while the request body is still uploading is re-checked before the write', async () => {
    const erin = await world.addMember(world.tenantA, 'member');
    const verifier = new StaticTokenVerifier([{ token: erin.token, issuer: ISSUER, subject: erin.externalId }]);
    // Signals when the first (pre-upload) authorization has succeeded, so the
    // revocation deterministically lands between the two checks.
    const inner = new MembershipAuthorizer(pools.authz);
    let firstAuthorized!: () => void;
    const firstAuthorization = new Promise<void>((resolve) => (firstAuthorized = resolve));
    const authorizer: TenantAuthorizer = {
      authorize: async (principal, tenantId) => {
        const ctx = await inner.authorize(principal, tenantId);
        firstAuthorized();
        return ctx;
      },
    };
    const boundary = new TenantBoundary({ verifier, authorizer, appPool: pools.app });
    const slow = createTenentisServer({ boundary, onError: (e) => unexpected.push(e) });
    await new Promise<void>((resolve) => slow.listen(0, '127.0.0.1', resolve));
    const port = (slow.address() as AddressInfo).port;
    try {
      const name = `trickled-${Date.now()}`;
      const status = await new Promise<number>((resolve, reject) => {
        const req = httpRequest(
          {
            host: '127.0.0.1',
            port,
            method: 'POST',
            path: contactsPath(world.tenantA.id),
            headers: { authorization: `Bearer ${erin.token}`, 'content-type': 'application/json' },
          },
          (res) => {
            res.resume();
            res.on('end', () => resolve(res.statusCode ?? 0));
          },
        );
        req.on('error', reject);
        req.write('{"displayName":');
        // Once the first authorization has passed with the body still incomplete: revoke, then finish.
        firstAuthorization
          .then(() => world.provisioning.setMembershipStatus(world.tenantA.id, erin.subjectId, 'revoked'))
          .then(() => req.end(JSON.stringify(name) + '}'), reject);
      });
      expect(status).toBe(403);
      const list = await call('GET', contactsPath(world.tenantA.id), { token: world.alice.token });
      expect(list.body.data.map((c: any) => c.display_name)).not.toContain(name);
    } finally {
      await new Promise<void>((resolve) => slow.close(() => resolve()));
    }
  });
});
