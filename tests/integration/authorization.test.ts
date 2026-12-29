import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withTenantTransaction } from '../../src/db/tenant-transaction.ts';
import { AuthorizationError } from '../../src/errors.ts';
import { MembershipAuthorizer } from '../../src/identity/authorizer.ts';
import type { TrustedPrincipal } from '../../src/identity/principal.ts';
import * as contacts from '../../src/modules/contacts/repository.ts';
import { createTwoTenantWorld, ISSUER, openPools, type Pools, type TwoTenantWorld } from '../support/fixtures.ts';

let pools: Pools;
let world: TwoTenantWorld;

beforeAll(async () => {
  pools = openPools();
  world = await createTwoTenantWorld(pools);
});

afterAll(async () => {
  await pools?.end();
});

describe('membership authorization', () => {
  it('an active member receives a context bound to the requested tenant, their subject and role', async () => {
    const ctx = await world.contextFor(world.alice, world.tenantA);
    expect(ctx).toEqual({ tenantId: world.tenantA.id, subjectId: world.alice.subjectId, role: 'owner' });
  });

  it("a member of tenant A is rejected for tenant B (client-chosen organization id is not proof)", async () => {
    await expect(world.contextFor(world.alice, world.tenantB)).rejects.toBeInstanceOf(AuthorizationError);
  });

  it.each(['revoked', 'suspended', 'invited'] as const)('%s membership is rejected', async (status) => {
    const member = await world.addMember(world.tenantA, 'member');
    await expect(world.contextFor(member, world.tenantA)).resolves.toBeTruthy();
    await world.provisioning.setMembershipStatus(world.tenantA.id, member.subjectId, status);
    await expect(world.contextFor(member, world.tenantA)).rejects.toMatchObject({ reason: `membership is ${status}` });
  });

  it('a disabled subject is rejected in every tenant', async () => {
    const member = await world.addMember(world.tenantA, 'member');
    await world.provisioning.setSubjectStatus(member.subjectId, 'disabled');
    await expect(world.contextFor(member, world.tenantA)).rejects.toMatchObject({ reason: 'subject is disabled' });
  });

  it('a suspended tenant rejects all members until reactivated; archived is terminal', async () => {
    const extra = await createTwoTenantWorld(pools);
    await extra.provisioning.setTenantStatus(extra.tenantA.id, 'suspended');
    await expect(extra.contextFor(extra.alice, extra.tenantA)).rejects.toMatchObject({ reason: 'tenant is suspended' });
    await extra.provisioning.setTenantStatus(extra.tenantA.id, 'active');
    await expect(extra.contextFor(extra.alice, extra.tenantA)).resolves.toBeTruthy();
    await extra.provisioning.setTenantStatus(extra.tenantA.id, 'archived');
    await expect(extra.contextFor(extra.alice, extra.tenantA)).rejects.toMatchObject({ reason: 'tenant is archived' });
    await expect(extra.provisioning.setTenantStatus(extra.tenantA.id, 'active')).rejects.toMatchObject({ code: 'invalid_transition', status: 409 });
  });

  it('an unknown identity is rejected', async () => {
    const stranger = { ...world.alice, principal: { ...world.alice.principal, subject: 'nobody' } };
    await expect(world.contextFor(stranger, world.tenantA)).rejects.toBeInstanceOf(AuthorizationError);
  });

  it('a principal object that was not produced by a verifier is rejected', async () => {
    const authorizer = new MembershipAuthorizer(pools.authz);
    const fake = { issuer: ISSUER, subject: world.alice.externalId, verifiedBy: 'me' } as unknown as TrustedPrincipal;
    await expect(authorizer.authorize(fake, world.tenantA.id)).rejects.toMatchObject({
      reason: 'principal was not issued by a verifier',
    });
  });

  it('a malformed tenant id is rejected before touching the database', async () => {
    const authorizer = new MembershipAuthorizer(pools.authz);
    await expect(authorizer.authorize(world.alice.principal, "x' OR '1'='1")).rejects.toBeInstanceOf(AuthorizationError);
  });

  it('role permissions are enforced inside the module: a viewer can read but not write', async () => {
    const ctx = await world.contextFor(world.carol, world.tenantA);
    await expect(withTenantTransaction(pools.app, ctx, (s) => contacts.listContacts(s))).resolves.toBeInstanceOf(Array);
    await expect(
      withTenantTransaction(pools.app, ctx, (s) => contacts.createContact(s, { displayName: 'nope' })),
    ).rejects.toBeInstanceOf(AuthorizationError);
  });

  it('every provisioning action is audited for the platform admin', async () => {
    const c = await pools.admin.query(
      `SELECT event_type, actor_kind, actor_label FROM tenentis.audit_events WHERE tenant_id = $1 ORDER BY occurred_at`,
      [world.tenantA.id],
    );
    expect(c.rows.map((r) => r.event_type)).toEqual(
      expect.arrayContaining(['core.tenant.created', 'core.membership.granted']),
    );
    expect(c.rows.every((r) => r.actor_kind === 'platform_admin' && r.actor_label === 'test-suite')).toBe(true);
  });
});
