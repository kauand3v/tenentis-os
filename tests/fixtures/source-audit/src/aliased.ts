// The same mistakes under other names, for tests/unit/source-auditor.test.ts. Never imported.
import { withTenantTransaction as run } from '../../../../src/db/tenant-transaction.ts';
import { createTrustedPrincipal as login, createVerifiedSubject as named } from '../../../../src/identity/principal.ts';
import * as context from '../../../../src/tenancy/context.ts';
import { issueAuthorizedContext as grant } from '../../../../src/tenancy/context.ts';

export const principal = login({ issuer: 'i', subject: 's', verifiedBy: 'nobody' });
export const subject = named({ subjectId: 's', tenantId: 'x' });
export const forged = grant({ tenantId: 'x', subjectId: 'y', role: 'owner' });
export const again = context.issueAuthorizedContext({ tenantId: 'x', subjectId: 'y', role: 'owner' });
export const work = () => run(null as never, forged, async () => 1);
