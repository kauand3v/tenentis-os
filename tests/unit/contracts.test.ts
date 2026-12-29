import { describe, expect, it } from 'vitest';
import { AuthorizationError, TenantContextError } from '../../src/errors.ts';
import { StaticTokenVerifier } from '../../src/identity/adapters/static-token-verifier.ts';
import { createTrustedPrincipal, isTrustedPrincipal } from '../../src/identity/principal.ts';
import { CorePermissions, definePermission, roleGrants } from '../../src/identity/roles.ts';
import { contactsModule } from '../../src/modules/contacts/module.ts';
import { defineModule, ModuleRegistry, requirePermission } from '../../src/modules/contract.ts';
import { assertAuthorizedContext, issueAuthorizedContext } from '../../src/tenancy/context.ts';

const T = '11111111-1111-4111-8111-111111111111';
const S = '22222222-2222-4222-8222-222222222222';

describe('roles and permissions', () => {
  it('ranks roles viewer < member < admin < owner', () => {
    const write = definePermission('x.write', 'member');
    expect(roleGrants('viewer', write)).toBe(false);
    expect(roleGrants('member', write)).toBe(true);
    expect(roleGrants('owner', write)).toBe(true);
    expect(roleGrants('member', CorePermissions.manageFields)).toBe(false);
    expect(roleGrants('admin', CorePermissions.manageFields)).toBe(true);
  });

  it('validates permission keys and roles', () => {
    expect(() => definePermission('NoDot', 'viewer')).toThrow();
    expect(() => definePermission('x.y', 'root' as never)).toThrow();
  });
});

describe('module contract', () => {
  it('accepts the example module', () => {
    expect(contactsModule.name).toBe('contacts');
    expect(new ModuleRegistry().register(contactsModule).permission('contacts.write').minimumRole).toBe('member');
  });

  it('requires module-prefixed permissions, valid names and semver', () => {
    expect(() =>
      defineModule({
        name: 'billing',
        version: '1.0.0',
        description: '',
        permissions: { steal: definePermission('contacts.read', 'viewer') },
        extensibleEntityTypes: [],
      }),
    ).toThrow(/must be prefixed with "billing."/);
    expect(() =>
      defineModule({ name: 'Bad Name', version: 'x', description: '', permissions: {}, extensibleEntityTypes: [] }),
    ).toThrow(/module name.*semver/s);
  });

  it('rejects duplicate modules and permissions', () => {
    const reg = new ModuleRegistry().register(contactsModule);
    expect(() => reg.register(contactsModule)).toThrow(/already registered/);
    expect(() => reg.permission('nope.read')).toThrow(/unknown permission/);
  });

  it('requirePermission throws AuthorizationError for insufficient roles', () => {
    expect(() => requirePermission({ role: 'viewer' }, contactsModule.permissions.write)).toThrow(AuthorizationError);
    expect(() => requirePermission({ role: 'member' }, contactsModule.permissions.write)).not.toThrow();
  });
});

describe('authorized tenant context', () => {
  it('accepts only contexts issued by issueAuthorizedContext', () => {
    const ctx = issueAuthorizedContext({ tenantId: T, subjectId: S, role: 'member' });
    expect(() => assertAuthorizedContext(ctx)).not.toThrow();
    expect(() => assertAuthorizedContext({ ...ctx })).toThrow(TenantContextError);
    expect(() => assertAuthorizedContext(undefined)).toThrow(TenantContextError);
    expect(Object.isFrozen(ctx)).toBe(true);
  });

  it('rejects malformed identifiers', () => {
    expect(() => issueAuthorizedContext({ tenantId: 'abc', subjectId: S, role: 'member' })).toThrow(TenantContextError);
    expect(() => issueAuthorizedContext({ tenantId: 'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA', subjectId: S, role: 'member' })).toThrow();
    expect(() => issueAuthorizedContext({ tenantId: T, subjectId: S, role: 'god' as never })).toThrow();
  });
});

describe('trusted principals', () => {
  it('only principals created through createTrustedPrincipal are trusted', () => {
    const p = createTrustedPrincipal({ issuer: 'https://idp', subject: 'u1', verifiedBy: 'test' });
    expect(isTrustedPrincipal(p)).toBe(true);
    expect(isTrustedPrincipal({ ...p })).toBe(false);
    expect(() => createTrustedPrincipal({ issuer: '', subject: 'u', verifiedBy: 't' })).toThrow();
  });

  it('StaticTokenVerifier maps bearer tokens and ignores everything else', async () => {
    const token = 'a'.repeat(32);
    const v = new StaticTokenVerifier([{ token, issuer: 'https://idp', subject: 'u1' }], { NODE_ENV: 'development' });
    const p = await v.verify({ headers: { authorization: `Bearer ${token}`, 'x-tenant-id': T } });
    expect(p && isTrustedPrincipal(p) && p.subject).toBe('u1');
    expect(await v.verify({ headers: {} })).toBeNull();
    expect(await v.verify({ headers: { authorization: `Bearer ${'b'.repeat(32)}` } })).toBeNull();
    expect(await v.verify({ headers: { authorization: token } })).toBeNull();
  });

  it('StaticTokenVerifier refuses to run in production', () => {
    expect(() => new StaticTokenVerifier([], { NODE_ENV: 'production' })).toThrow(/production/);
    expect(() => new StaticTokenVerifier([], {})).toThrow(/production/);
  });
});
