import type { TenantScope } from '../../db/tenant-transaction.ts';
import { ValidationError } from '../../errors.ts';
import type { JobQueue } from '../../jobs/queue.ts';
import type { JobHandler } from '../../jobs/tenant-job.ts';
import { requirePermission } from '../contract.ts';
import { contactsModule } from './module.ts';
import { createContact } from './repository.ts';

/** Example of a background job: import a list of contacts, all or nothing. */
export const IMPORT_CONTACTS = 'contacts.import';
const MAX_IMPORT = 500;

interface ImportItem {
  displayName: unknown;
  email?: unknown;
  customFields?: unknown;
}

function items(payload: unknown): ImportItem[] {
  const list = (payload as { contacts?: unknown } | null)?.contacts;
  if (!Array.isArray(list) || list.length < 1 || list.length > MAX_IMPORT || !list.every((c) => typeof c === 'object' && c !== null && !Array.isArray(c))) {
    throw new ValidationError([`contacts must be a list of 1-${MAX_IMPORT} objects`]);
  }
  return list as ImportItem[];
}

export async function requestImport(scope: TenantScope, queue: JobQueue, payload: unknown): Promise<{ jobId: string }> {
  requirePermission(scope, contactsModule.permissions.write);
  const contacts = items(payload).map(({ displayName, email, customFields }) => ({ displayName, email, customFields }));
  const { jobId } = await queue.enqueue(scope, { type: IMPORT_CONTACTS, payload: { contacts } });
  return { jobId };
}

export const contactJobHandlers: Readonly<Record<string, JobHandler>> = {
  [IMPORT_CONTACTS]: {
    permission: contactsModule.permissions.write,
    handle: async (scope, payload) => {
      for (const item of items(payload)) await createContact(scope, item);
    },
  },
};
