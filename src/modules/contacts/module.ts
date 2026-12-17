import { definePermission } from '../../identity/roles.ts';
import { defineModule } from '../contract.ts';

/**
 * Example module. It exists to prove the module contract end to end (tables,
 * permissions, extension fields, audit, HTTP), not to be a CRM.
 */
export const contactsModule = defineModule({
  name: 'contacts',
  version: '0.1.0',
  description: 'Minimal tenant-scoped contact records (reference module).',
  permissions: {
    read: definePermission('contacts.read', 'viewer'),
    write: definePermission('contacts.write', 'member'),
    delete: definePermission('contacts.delete', 'admin'),
  },
  extensibleEntityTypes: ['contact'],
});
