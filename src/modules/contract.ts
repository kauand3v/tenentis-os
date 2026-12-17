import type { TenantScope } from '../db/tenant-transaction.ts';
import { AuthorizationError } from '../errors.ts';
import { IDENTIFIER } from '../extensions/fields.ts';
import { roleGrants, type PermissionDefinition } from '../identity/roles.ts';

/**
 * Module contract.
 *
 * A module is a named bundle of tenant-scoped operations. It:
 *  - declares its permissions (namespaced "<module>.<action>");
 *  - declares which of its entity types accept tenant extension fields;
 *  - ships its tables as ordinary SQL migrations in db/migrations, using
 *    composite (tenant_id, id) keys and tenentis.apply_tenant_isolation();
 *  - implements operations as functions of a TenantScope, which is the ONLY
 *    database access it gets. Modules never receive a pool, a raw client, or a
 *    way to choose the tenant.
 *
 * The registry validates declarations at startup so mistakes fail early.
 */
export interface ModuleDefinition {
  readonly name: string;
  readonly version: string;
  readonly description: string;
  readonly permissions: Readonly<Record<string, PermissionDefinition>>;
  readonly extensibleEntityTypes: readonly string[];
}

export function defineModule<const M extends ModuleDefinition>(module: M): M {
  const issues: string[] = [];
  if (!IDENTIFIER.test(module.name)) issues.push(`module name "${module.name}" must match ${IDENTIFIER}`);
  if (!/^\d+\.\d+\.\d+$/.test(module.version)) issues.push('module version must be semver MAJOR.MINOR.PATCH');
  for (const p of Object.values(module.permissions)) {
    if (!p.key.startsWith(`${module.name}.`)) issues.push(`permission "${p.key}" must be prefixed with "${module.name}."`);
  }
  for (const e of module.extensibleEntityTypes) {
    if (!IDENTIFIER.test(e)) issues.push(`entity type "${e}" must match ${IDENTIFIER}`);
  }
  if (issues.length) throw new Error(`invalid module definition: ${issues.join('; ')}`);
  return Object.freeze(module);
}

export class ModuleRegistry {
  readonly #modules = new Map<string, ModuleDefinition>();
  readonly #permissions = new Map<string, PermissionDefinition>();

  register(module: ModuleDefinition): this {
    if (this.#modules.has(module.name)) throw new Error(`module "${module.name}" is already registered`);
    for (const p of Object.values(module.permissions)) {
      if (this.#permissions.has(p.key)) throw new Error(`permission "${p.key}" is already registered`);
    }
    this.#modules.set(module.name, module);
    for (const p of Object.values(module.permissions)) this.#permissions.set(p.key, p);
    return this;
  }

  get(name: string): ModuleDefinition | undefined {
    return this.#modules.get(name);
  }

  list(): ModuleDefinition[] {
    return [...this.#modules.values()];
  }

  permission(key: string): PermissionDefinition {
    const p = this.#permissions.get(key);
    if (!p) throw new Error(`unknown permission "${key}"`);
    return p;
  }
}

/** Throws AuthorizationError unless the scope's membership role grants `permission`. */
export function requirePermission(scope: Pick<TenantScope, 'role'>, permission: PermissionDefinition): void {
  if (!roleGrants(scope.role, permission)) throw new AuthorizationError(`missing permission ${permission.key}`);
}
