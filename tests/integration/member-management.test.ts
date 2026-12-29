import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createPool } from '../../src/db/pools.ts';
import { withTenantTransaction } from '../../src/db/tenant-transaction.ts';
import { TenantBoundary } from '../../src/http/boundary.ts';
import { createTenentisServer, type RequestRecord } from '../../src/http/server.ts';
import { StaticTokenVerifier } from '../../src/identity/adapters/static-token-verifier.ts';
import { MembershipAuthorizer } from '../../src/identity/authorizer.ts';
import { createTrustedPrincipal, type TrustedPrincipal } from '../../src/identity/principal.ts';
import type { MembershipRole } from '../../src/identity/roles.ts';
import { InvitationAcceptance } from '../../src/tenancy/invitation-acceptance.ts';
import { createInvitation, revokeInvitation, revokeMember, updateMember } from '../../src/tenancy/members.ts';
import type { Tenant } from '../../src/tenancy/provisioning.ts';
import { createTwoTenantWorld, ISSUER, openPools, rawClient, urls, type Member, type Pools, type TwoTenantWorld } from '../support/fixtures.ts';

let pools: Pools;
let membersPool: pg.Pool;
let acceptance: InvitationAcceptance;
let world: TwoTenantWorld;

beforeAll(() => {
  pools = openPools();
  membersPool = createPool('members', { connectionString: urls().members, max: 4 });
  acceptance = new InvitationAcceptance({ membersPool, authzPool: pools.authz });
});
beforeEach(async () => {
  world = await createTwoTenantWorld(pools);
});
afterAll(async () => {
  await membersPool?.end();
  await pools?.end();
});

const as = async <T>(member: Member, tenant: Tenant, work: Parameters<typeof withTenantTransaction<T>>[2]) => withTenantTransaction(membersPool, await world.contextFor(member, tenant), work);
const person = (name: string) => createTrustedPrincipal({ issuer: ISSUER, subject: `${name}-${Math.random().toString(36).slice(2)}`, verifiedBy: 'test' });
const invite = (role: MembershipRole, by = world.alice, tenant = world.tenantA) => as(by, tenant, (s) => createInvitation(s, { role }));
const membership = async (tenant: Tenant, subjectId: string) =>
  (await pools.admin.query('SELECT role, status FROM tenentis.memberships WHERE tenant_id = $1 AND subject_id = $2', [tenant.id, subjectId])).rows[0];
const auditOf = async (tenant: Tenant, type: string) =>
  (await pools.admin.query('SELECT actor_subject_id, target_id, data FROM tenentis.audit_events WHERE tenant_id = $1 AND event_type = $2', [tenant.id, type])).rows;

describe('invitations', () => {
  it('a new person joins with the invited role, and both steps are audited', async () => {
    const { token, id } = await invite('member');
    const accepted = await acceptance.accept(person('new'), token);
    expect(accepted).toMatchObject({ tenantId: world.tenantA.id, role: 'member' });
    expect(await membership(world.tenantA, accepted.subjectId)).toEqual({ role: 'member', status: 'active' });
    expect(await auditOf(world.tenantA, 'core.invitation.created')).toEqual([{ actor_subject_id: world.alice.subjectId, target_id: id, data: { role: 'member', expiresInDays: 7 } }]);
    expect(await auditOf(world.tenantA, 'core.invitation.accepted')).toEqual([{ actor_subject_id: accepted.subjectId, target_id: id, data: { role: 'member', newSubject: true } }]);
    expect(await membership(world.tenantB, accepted.subjectId)).toBeUndefined();
  });

  it('the token is stored nowhere, only its hash', async () => {
    const { token } = await invite('viewer');
    const { rows } = await pools.admin.query('SELECT data::text FROM tenentis.audit_events WHERE tenant_id = $1', [world.tenantA.id]);
    expect(JSON.stringify(rows)).not.toContain(token.slice(-43));
    const client = await rawClient('privileged');
    const stored = await client.query('SELECT i::text AS row FROM tenentis.invitations i WHERE tenant_id = $1', [world.tenantA.id]);
    await client.end();
    expect(stored.rows).toHaveLength(1);
    expect(stored.rows[0].row).not.toContain(token.slice(-43));
  });

  it('works once, also when ten people try at the same moment', async () => {
    const { token } = await invite('member');
    const results = await Promise.allSettled(Array.from({ length: 10 }, (_, i) => acceptance.accept(person(`p${i}`), token)));
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((r) => r.status === 'rejected').map((r) => (r as PromiseRejectedResult).reason.code)).toEqual(Array(9).fill('invitation_invalid'));
  });

  it('the same new person accepting two invitations at once is registered once', async () => {
    const newcomer = person('twin');
    const tokens = [(await invite('member')).token, (await invite('member', world.bob, world.tenantB)).token];
    const [a, b] = await Promise.all(tokens.map((t) => acceptance.accept(newcomer, t)));
    expect(a!.subjectId).toBe(b!.subjectId);
  });

  it('revoked, expired, altered, malformed and foreign tokens all give the same answer, and register nobody', async () => {
    const revoked = await invite('member');
    await as(world.alice, world.tenantA, (s) => revokeInvitation(s, revoked.id));
    const expired = await invite('member');
    const superuser = await rawClient('privileged');
    await superuser.query("UPDATE tenentis.invitations SET created_at = now() - interval '9 days', expires_at = now() - interval '1 second' WHERE id = $1", [expired.id]);
    const good = await invite('member');
    const redirected = good.token.replace(world.tenantA.id.replaceAll('-', ''), world.tenantB.id.replaceAll('-', ''));
    const altered = good.token.slice(0, -2) + (good.token.endsWith('AA') ? 'BB' : 'AA');
    const guesses: TrustedPrincipal[] = [];
    for (const token of [revoked.token, expired.token, redirected, altered, '', 'x', null, { a: 1 }, 'tti_' + 'z'.repeat(76)]) {
      const guess = person('guess');
      guesses.push(guess);
      await expect(acceptance.accept(guess, token)).rejects.toMatchObject({ code: 'invitation_invalid', status: 404, message: expect.stringMatching(/^the invitation does not exist/) });
    }
    expect((await superuser.query('SELECT id FROM tenentis.subjects WHERE external_id = ANY ($1)', [guesses.map((g) => g.subject)])).rows).toEqual([]);
    await superuser.end();
    await expect(acceptance.accept(person('late'), good.token)).resolves.toMatchObject({ role: 'member' }); // the failures did not consume it
  });

  it('does not lift a suspension, a disabled identity or a suspended tenant', async () => {
    const dave = await world.addMember(world.tenantA, 'member');
    const { token } = await invite('admin');
    await expect(acceptance.accept(dave.principal, token)).rejects.toMatchObject({ code: 'already_member' });
    await world.provisioning.setMembershipStatus(world.tenantA.id, dave.subjectId, 'suspended');
    await expect(acceptance.accept(dave.principal, token)).rejects.toMatchObject({ code: 'invitation_invalid', reason: 'membership is suspended' });
    await world.provisioning.setMembershipStatus(world.tenantA.id, dave.subjectId, 'revoked');
    await world.provisioning.setSubjectStatus(dave.subjectId, 'disabled');
    await expect(acceptance.accept(dave.principal, token)).rejects.toMatchObject({ reason: 'subject is disabled' });
    await world.provisioning.setSubjectStatus(dave.subjectId, 'active');
    await world.provisioning.setTenantStatus(world.tenantA.id, 'suspended');
    await expect(acceptance.accept(dave.principal, token)).rejects.toMatchObject({ reason: 'tenant is not active' });
    await world.provisioning.setTenantStatus(world.tenantA.id, 'active');
    await expect(acceptance.accept(dave.principal, token)).resolves.toMatchObject({ role: 'admin' }); // a former member may return
  });

  it('nobody can invite an owner, and a principal must come from a verifier', async () => {
    await expect(invite('owner')).rejects.toMatchObject({ code: 'validation_failed' });
    const { token } = await invite('member');
    await expect(acceptance.accept({ issuer: ISSUER, subject: 'x', verifiedBy: 'me' } as never, token)).rejects.toMatchObject({ code: 'forbidden' });
  });
});

describe('members', () => {
  it('an administrator manages members but not owners; an owner manages both', async () => {
    const admin = await world.addMember(world.tenantA, 'admin');
    const dave = await world.addMember(world.tenantA, 'member');
    const change = (by: Member, who: Member, c: { role?: string; status?: string }) => as(by, world.tenantA, (s) => updateMember(s, who.subjectId, c));
    await expect(change(admin, dave, { role: 'viewer' })).resolves.toMatchObject({ role: 'viewer', status: 'active' });
    await expect(change(admin, dave, { status: 'suspended' })).resolves.toMatchObject({ status: 'suspended' });
    await expect(change(admin, dave, { status: 'active' })).resolves.toMatchObject({ status: 'active' });
    await expect(change(admin, dave, { role: 'owner' })).rejects.toMatchObject({ code: 'forbidden', reason: 'only an owner can change owners' });
    await expect(change(admin, world.alice, { role: 'viewer' })).rejects.toMatchObject({ code: 'forbidden' });
    await expect(change(admin, admin, { role: 'owner' })).rejects.toMatchObject({ code: 'forbidden' });
    await expect(change(dave, admin, { role: 'viewer' })).rejects.toMatchObject({ code: 'forbidden' });
    await expect(change(world.alice, dave, { role: 'owner' })).resolves.toMatchObject({ role: 'owner' });
    for (const bad of [{}, { role: 'root' }, { status: 'revoked' }]) await expect(change(world.alice, dave, bad)).rejects.toMatchObject({ code: 'validation_failed' });
    expect((await auditOf(world.tenantA, 'core.membership.changed')).at(0)).toMatchObject({
      actor_subject_id: admin.subjectId, target_id: dave.subjectId, data: { from: { role: 'member', status: 'active' }, to: { role: 'viewer', status: 'active' } },
    });
  });

  it('anyone can leave, except the last owner', async () => {
    await as(world.carol, world.tenantA, (s) => revokeMember(s, world.carol.subjectId));
    expect(await membership(world.tenantA, world.carol.subjectId)).toEqual({ role: 'viewer', status: 'revoked' });
    await expect(world.contextFor(world.carol, world.tenantA)).rejects.toMatchObject({ code: 'forbidden' });
    await expect(as(world.alice, world.tenantA, (s) => revokeMember(s, world.alice.subjectId))).rejects.toMatchObject({ code: 'last_owner', status: 409 });
    expect(await membership(world.tenantA, world.alice.subjectId)).toEqual({ role: 'owner', status: 'active' });
  });

  it('two owners who remove each other at the same moment leave one owner', async () => {
    for (let round = 0; round < 5; round += 1) {
      const w = (world = await createTwoTenantWorld(pools));
      const second = await w.addMember(w.tenantA, 'owner');
      const results = await Promise.allSettled([
        as(w.alice, w.tenantA, (s) => revokeMember(s, second.subjectId)),
        as(second, w.tenantA, (s) => revokeMember(s, w.alice.subjectId)),
      ]);
      expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
      const { rows } = await pools.admin.query("SELECT count(*)::int AS n FROM tenentis.memberships WHERE tenant_id = $1 AND role = 'owner' AND status = 'active'", [w.tenantA.id]);
      expect(rows[0].n).toBe(1);
    }
  });

  it('a member of another tenant is not found, not refused', async () => {
    for (const id of [world.bob.subjectId, '00000000-0000-4000-8000-000000000000', 'nonsense']) {
      await expect(as(world.alice, world.tenantA, (s) => revokeMember(s, id))).rejects.toMatchObject({ code: 'not_found' });
    }
    expect(await membership(world.tenantB, world.bob.subjectId)).toEqual({ role: 'owner', status: 'active' });
  });
});

describe('the database role itself, with any SQL', () => {
  let client: pg.Client;
  beforeAll(async () => {
    client = await rawClient('members');
  });
  afterAll(async () => {
    await client?.end();
  });
  const within = async (tenantId: string, subjectId: string, ...statements: [string, unknown[]?][]) => {
    await client.query('BEGIN');
    try {
      await client.query("SELECT set_config('tenentis.tenant_id', $1, true), set_config('tenentis.subject_id', $2, true)", [tenantId, subjectId]);
      let last;
      for (const [text, values] of statements) last = await client.query(text, values);
      return last!;
    } finally {
      await client.query('ROLLBACK');
    }
  };
  const DENIED = { code: '42501' };

  it('sees nothing without a tenant, one tenant with it, and no external identities', async () => {
    for (const table of ['tenants', 'memberships', 'invitations']) expect((await within('', '', [`SELECT * FROM tenentis.${table}`])).rows).toEqual([]);
    const seen = await within(world.tenantA.id, world.alice.subjectId, ['SELECT DISTINCT tenant_id FROM tenentis.memberships']);
    expect(seen.rows).toEqual([{ tenant_id: world.tenantA.id }]);
    const people = await within(world.tenantA.id, world.alice.subjectId, ['SELECT id FROM tenentis.subjects']);
    expect(people.rows.map((r) => r.id).sort()).toEqual([world.alice.subjectId, world.carol.subjectId].sort());
    await expect(within(world.tenantA.id, world.alice.subjectId, ['SELECT external_id FROM tenentis.subjects'])).rejects.toMatchObject(DENIED);
  });

  it('cannot reach business data, jobs or other audit entries', async () => {
    for (const table of ['contacts', 'contact_notes', 'field_definitions', 'jobs', 'idempotency_keys', 'audit_events']) {
      await expect(within(world.tenantA.id, world.alice.subjectId, [`SELECT * FROM tenentis.${table}`]), table).rejects.toMatchObject(DENIED);
    }
  });

  it('cannot add a member without an invitation, take a role, or change another tenant', async () => {
    const a = world.tenantA.id;
    await expect(within(a, world.bob.subjectId, ["INSERT INTO tenentis.memberships (tenant_id, subject_id, role, status) VALUES ($1, $2, 'owner', 'active')", [a, world.bob.subjectId]])).rejects.toMatchObject(DENIED);
    await expect(within(a, world.alice.subjectId, ["INSERT INTO tenentis.memberships (tenant_id, subject_id, role, status) VALUES ($1, $2, 'viewer', 'active')", [a, world.bob.subjectId]])).rejects.toMatchObject(DENIED);
    await expect(within(a, world.carol.subjectId, ["UPDATE tenentis.memberships SET role = 'owner' WHERE subject_id = $1", [world.carol.subjectId]])).rejects.toMatchObject(DENIED);
    await expect(within(a, world.carol.subjectId, ["INSERT INTO tenentis.invitations (role, token_hash, expires_at) VALUES ('admin', sha256('x'), now() + interval '1 day')"])).rejects.toMatchObject(DENIED);
    expect((await within(a, world.alice.subjectId, ["UPDATE tenentis.memberships SET status = 'revoked' WHERE tenant_id = $1", [world.tenantB.id]])).rowCount).toBe(0);
    await expect(within(a, world.alice.subjectId, ["INSERT INTO tenentis.memberships (tenant_id, subject_id, role, status) VALUES ($1, $2, 'viewer', 'active')", [world.tenantB.id, world.alice.subjectId]])).rejects.toMatchObject(DENIED);
  });

  it('cannot join with a higher role than invited, or with an invitation used earlier', async () => {
    const { id } = await invite('viewer');
    const newcomer = await world.provisioning.ensureSubject({ issuer: ISSUER, externalId: `raw-${id}` });
    const join = (role: string): [string, unknown[]] => ['INSERT INTO tenentis.memberships (tenant_id, subject_id, role, status) VALUES ($1, $2, $3, $4)', [world.tenantA.id, newcomer.id, role, 'active']];
    const accept: [string, unknown[]] = ['UPDATE tenentis.invitations SET accepted_by = $2 WHERE id = $1', [id, newcomer.id]];
    await expect(within(world.tenantA.id, newcomer.id, accept, join('owner'))).rejects.toMatchObject(DENIED);
    await expect(within(world.tenantA.id, newcomer.id, accept, join('viewer'))).resolves.toMatchObject({ rowCount: 1 });
    await expect(within(world.tenantA.id, newcomer.id, join('viewer'))).rejects.toMatchObject(DENIED); // rolled back above, so not accepted here
    await expect(within(world.tenantA.id, newcomer.id, ['UPDATE tenentis.invitations SET accepted_in = pg_current_xact_id()'])).rejects.toMatchObject(DENIED);
  });
});

describe('over HTTP', () => {
  let server: Server;
  let base: string;
  let newcomer: { token: string; subject: string };
  const records: RequestRecord[] = [];
  beforeEach(async () => {
    newcomer = { token: `new_${'n'.repeat(30)}`, subject: `http-${Math.random()}` };
    const identities = [world.alice, world.bob, world.carol].map((m) => ({ token: m.token, issuer: ISSUER, subject: m.externalId }));
    server = createTenentisServer({
      boundary: new TenantBoundary({ verifier: new StaticTokenVerifier([...identities, { token: newcomer.token, issuer: ISSUER, subject: newcomer.subject }]), authorizer: new MembershipAuthorizer(pools.authz), appPool: pools.app, membersPool }),
      invitations: acceptance,
      onRequest: (r) => records.push(r),
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    return () => new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const call = async (token: string, method: string, path: string, body?: unknown) => {
    const res = await fetch(base + path, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  };

  it('invite, accept, see the members, promote, leave', async () => {
    const t = `/v1/tenants/${world.tenantA.id}`;
    const created = await call(world.alice.token, 'POST', `${t}/invitations`, { role: 'member', label: 'new colleague' });
    expect(created.status).toBe(201);
    expect((await call(newcomer.token, 'GET', `${t}/contacts`)).status).toBe(403);
    const accepted = await call(newcomer.token, 'POST', '/v1/invitations/accept', { token: created.body.data.token });
    expect(accepted).toMatchObject({ status: 200, body: { data: { tenantId: world.tenantA.id, role: 'member' } } });
    expect((await call(newcomer.token, 'GET', `${t}/contacts`)).status).toBe(200);
    expect((await call(newcomer.token, 'POST', `${t}/invitations`, { role: 'viewer' })).status).toBe(403);
    const { subjectId } = accepted.body.data;
    expect((await call(world.alice.token, 'PATCH', `${t}/members/${subjectId}`, { role: 'admin' })).body.data.role).toBe('admin');
    const list = await call(newcomer.token, 'GET', `${t}/invitations`);
    expect(list.body.data).toMatchObject([{ status: 'accepted', label: 'new colleague' }]);
    expect(JSON.stringify(list.body)).not.toContain('token');
    expect((await call(newcomer.token, 'DELETE', `${t}/members/${subjectId}`)).status).toBe(204);
    expect((await call(newcomer.token, 'GET', `${t}/contacts`)).status).toBe(403);
    expect((await call(world.alice.token, 'GET', `${t}/members`)).body.data).toHaveLength(2);
  });

  it('a stranger, a viewer and a caller without credentials get nowhere, and the log says why', async () => {
    const t = `/v1/tenants/${world.tenantA.id}`;
    for (const path of ['members', 'invitations']) expect((await call(world.bob.token, 'GET', `${t}/${path}`)).status).toBe(403);
    expect((await call(world.carol.token, 'GET', `${t}/members`)).status).toBe(403);
    expect((await call(world.carol.token, 'DELETE', `${t}/members/${world.alice.subjectId}`)).status).toBe(403);
    expect((await call('x'.repeat(30), 'POST', '/v1/invitations/accept', { token: 'x' })).status).toBe(401);
    expect((await call(newcomer.token, 'POST', '/v1/invitations/accept', { token: 'tti_guess' })).status).toBe(404);
    expect(records.at(-1)).toMatchObject({ route: '/v1/invitations/accept', error: 'invitation_invalid', denialReason: 'malformed token' });
  });
});
