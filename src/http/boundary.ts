import type { Pool } from 'pg';
import { withTenantTransaction, type TenantScope } from '../db/tenant-transaction.ts';
import { AuthenticationError } from '../errors.ts';
import type { TenantAuthorizer } from '../identity/authorizer.ts';
import type { PrincipalVerifier, RequestCredentials } from '../identity/principal.ts';
import { roleGrants, type PermissionDefinition } from '../identity/roles.ts';
import type { AuthorizedTenantContext } from '../tenancy/context.ts';
import { AuthorizationError } from '../errors.ts';

/**
 * The tenant request boundary. Transport-neutral: the bundled node:http server
 * uses it, and any framework adapter (Express, Fastify, a queue consumer) can
 * call it the same way.
 *
 * Order of operations, each step fail-closed:
 *   1. authenticate   -> verifier returns a TrustedPrincipal or 401
 *   2. authorize      -> active membership of the principal in the requested
 *                        tenant (authz role) or 403
 *   3. permission     -> membership role grants the operation's permission or 403
 *   4. execute        -> handler runs inside withTenantTransaction (RLS context)
 *
 * The requested tenant id comes from the route (e.g. /v1/tenants/:tenantId/...).
 * Headers such as X-Tenant-Id are never read. Even the route value is only a
 * selector: step 2 decides whether the caller may use it.
 */
export interface TenantRequest extends RequestCredentials {
  readonly requestedTenantId: string;
}

export interface TenantBoundaryDeps {
  readonly verifier: PrincipalVerifier;
  readonly authorizer: TenantAuthorizer;
  readonly appPool: Pool;
}

export class TenantBoundary {
  readonly #deps: TenantBoundaryDeps;

  constructor(deps: TenantBoundaryDeps) {
    this.#deps = deps;
  }

  async run<T>(
    request: TenantRequest,
    permission: PermissionDefinition,
    handler: (scope: TenantScope) => Promise<T>,
  ): Promise<T> {
    return this.execute(await this.authorize(request, permission), handler);
  }

  /**
   * Steps 1-3 only. Lets a transport reject unauthenticated or unauthorized
   * callers BEFORE doing work on their input (e.g. reading a request body),
   * and keep slow input outside the database transaction.
   */
  async authorize(request: TenantRequest, permission: PermissionDefinition): Promise<AuthorizedTenantContext> {
    const principal = await this.#deps.verifier.verify(request);
    if (!principal) throw new AuthenticationError();

    const ctx = await this.#deps.authorizer.authorize(principal, request.requestedTenantId);
    if (!roleGrants(ctx.role, permission)) throw new AuthorizationError(`missing permission ${permission.key}`);
    return ctx;
  }

  /** Step 4. `ctx` must come from authorize() (withTenantTransaction enforces this). */
  async execute<T>(ctx: AuthorizedTenantContext, handler: (scope: TenantScope) => Promise<T>): Promise<T> {
    return withTenantTransaction(this.#deps.appPool, ctx, handler);
  }
}
