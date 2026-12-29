/**
 * pnpm tenant <command> [options]     operator tool for tenants and members
 *
 *   list [--status <s>]                        tenants with their active members
 *   show <tenant>                              one tenant and its members
 *   create --slug <s> --name <n> [--provisioning] [--owner-issuer <i> --owner-subject <s>]
 *   activate|suspend|reactivate <tenant>       change the state
 *   archive <tenant> --confirm <slug>          end access for good; starts the retention period
 *   grant <tenant> --issuer <i> --subject <s> --role <r>
 *   revoke <tenant> --subject-id <id>
 *   disable-subject|enable-subject <subject-id>
 *   anonymize-subject <subject-id> --confirm <subject-id>
 *   erase-plan <tenant-id> [--retention-days <n>]     what an erasure would delete; changes nothing
 *   erase <tenant-id> --confirm <slug> [--retention-days <n>]
 *
 * <tenant> is an id or a slug. Every change needs --actor <name>, or
 * TENENTIS_OPERATOR, and is written to the audit trail under that name.
 *
 * Environment: TENENTIS_ADMIN_DATABASE_URL, and for erase* also
 * TENENTIS_ERASER_DATABASE_URL. In production (also when NODE_ENV is unset) both
 * must use sslmode=verify-full. Output is JSON.
 */
import { parseArgs } from 'node:util';
import { loadSecretFiles } from '../config/secret-files.ts';
import { assertSecureDatabaseConfig, describeStartupFailure } from '../config/startup-gate.ts';
import { assertPoolRole, createPool, databaseUrlFromEnv, ROLE_ENV } from '../db/pools.ts';
import { TenentisError, ValidationError } from '../errors.ts';
import { isMembershipRole } from '../identity/roles.ts';
import { TenantEraser } from '../tenancy/erasure.ts';
import { TenantProvisioning, type TenantStatus } from '../tenancy/provisioning.ts';

const READ_ONLY = new Set(['list', 'show', 'erase-plan']);

class UsageError extends Error {}

async function main(): Promise<unknown> {
  const { values: o, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      actor: { type: 'string' }, status: { type: 'string' }, slug: { type: 'string' }, name: { type: 'string' }, provisioning: { type: 'boolean' },
      'owner-issuer': { type: 'string' }, 'owner-subject': { type: 'string' }, issuer: { type: 'string' }, subject: { type: 'string' }, role: { type: 'string' },
      'subject-id': { type: 'string' }, confirm: { type: 'string' }, 'retention-days': { type: 'string' },
    },
  });
  const [command, target, ...rest] = positionals;
  if (!command || rest.length > 0) throw new UsageError('usage: pnpm tenant <command> [options]; the commands are listed in src/cli/tenant.ts');
  const need = (name: keyof typeof o): string => {
    const value = o[name];
    if (typeof value !== 'string' || !value) throw new UsageError(`--${name} is required for ${command}`);
    return value;
  };
  const actor = o.actor || process.env.TENENTIS_OPERATOR || '';
  if (!actor && !READ_ONLY.has(command)) throw new UsageError('--actor <name> or TENENTIS_OPERATOR is required, so that the audit trail says who did this');

  loadSecretFiles();
  const erasing = command.startsWith('erase');
  assertSecureDatabaseConfig(erasing ? [ROLE_ENV.eraser] : [ROLE_ENV.admin]);
  const role = erasing ? 'eraser' : 'admin';
  const pool = createPool(role, { connectionString: databaseUrlFromEnv(role), max: 1 });
  try {
    await assertPoolRole(pool, role);
    if (erasing) {
      if (!target) throw new UsageError('a tenant id is required');
      const eraser = new TenantEraser(pool, actor || 'read-only');
      const retentionDays = o['retention-days'] === undefined ? {} : { retentionDays: Number(o['retention-days']) };
      if (command === 'erase-plan') return await eraser.plan(target, retentionDays.retentionDays);
      if (command === 'erase') return await eraser.erase({ tenantId: target, confirmSlug: need('confirm'), ...retentionDays });
      throw new UsageError(`unknown command "${command}"`);
    }

    const provisioning = new TenantProvisioning(pool, actor || 'read-only');
    if (command === 'list') return await provisioning.listTenants(o.status ? { status: o.status as TenantStatus } : {});
    if (command === 'create') {
      const owner = o['owner-issuer'] || o['owner-subject'] ? { issuer: need('owner-issuer'), externalId: need('owner-subject') } : null;
      const tenant = await provisioning.createTenant({ slug: need('slug'), displayName: need('name'), status: o.provisioning ? 'provisioning' : 'active' });
      if (!owner) return { tenant };
      const subject = await provisioning.ensureSubject(owner);
      await provisioning.grantMembership({ tenantId: tenant.id, subjectId: subject.id, role: 'owner' });
      return { tenant, owner: subject };
    }
    if (!target) throw new UsageError(`${command} needs a target`);
    if (command === 'disable-subject' || command === 'enable-subject') {
      await provisioning.setSubjectStatus(target, command === 'disable-subject' ? 'disabled' : 'active');
      return { subject: target, status: command === 'disable-subject' ? 'disabled' : 'active' };
    }
    if (command === 'anonymize-subject') {
      if (need('confirm') !== target) throw new ValidationError(['--confirm must repeat the subject id']);
      await provisioning.anonymizeSubject(target);
      return { subject: target, anonymized: true };
    }

    const tenant = await provisioning.findTenant(target);
    if (!tenant) throw new ValidationError([`no tenant "${target}"`]);
    switch (command) {
      case 'show': return { tenant, members: await provisioning.listMembers(tenant.id) };
      case 'activate':
      case 'reactivate': return await provisioning.setTenantStatus(tenant.id, 'active');
      case 'suspend': return await provisioning.setTenantStatus(tenant.id, 'suspended');
      case 'archive':
        if (need('confirm') !== tenant.slug) throw new ValidationError(['--confirm must repeat the slug of the tenant']);
        return await provisioning.setTenantStatus(tenant.id, 'archived');
      case 'grant': {
        const membershipRole = need('role');
        if (!isMembershipRole(membershipRole)) throw new ValidationError([`invalid role "${membershipRole}"`]);
        const subject = await provisioning.ensureSubject({ issuer: need('issuer'), externalId: need('subject') });
        await provisioning.grantMembership({ tenantId: tenant.id, subjectId: subject.id, role: membershipRole });
        return { tenant: tenant.id, subject, role: membershipRole };
      }
      case 'revoke': {
        const subjectId = need('subject-id');
        await provisioning.setMembershipStatus(tenant.id, subjectId, 'revoked');
        return { tenant: tenant.id, subject: subjectId, status: 'revoked' };
      }
      default: throw new UsageError(`unknown command "${command}"`);
    }
  } finally {
    await pool.end();
  }
}

try {
  console.log(JSON.stringify(await main(), null, 2));
} catch (error) {
  const usage = error instanceof UsageError || (error as { code?: string }).code?.startsWith('ERR_PARSE_ARGS');
  const issues = error instanceof ValidationError ? `: ${error.issues.join('; ')}` : '';
  console.error(`tenant: ${describeStartupFailure(error)}${issues}`);
  process.exit(usage ? 2 : error instanceof TenentisError ? 3 : 1);
}
