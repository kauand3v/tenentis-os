import type { TenantScope } from '../db/tenant-transaction.ts';
import { TenentisError, ValidationError } from '../errors.ts';
import type { PermissionDefinition } from '../identity/roles.ts';

/** A JSON Schema (2020-12) fragment. It documents the route; handlers still validate their input. */
export type JsonSchema = Readonly<Record<string, unknown>>;

export interface RouteContext {
  readonly params: Readonly<Record<string, string>>;
  readonly query: URLSearchParams;
  readonly body: unknown;
}

export type RouteHandler = (scope: TenantScope, ctx: RouteContext) => Promise<{ status: number; body: unknown }>;

export interface RouteDocs {
  readonly summary: string;
  readonly query?: Readonly<Record<string, { readonly description: string; readonly schema: JsonSchema }>>;
  readonly request?: JsonSchema;
  /** Schema of the success response, or null for an empty one. */
  readonly response: JsonSchema | null;
  readonly successStatus: number;
}

export interface TenantRouteOptions {
  /** Describes the route in the OpenAPI document. */
  readonly docs?: RouteDocs;
  /**
   * Database role that runs the handler. "members" is for managing access to
   * the tenant and needs a membersPool on the boundary.
   */
  readonly runAs?: 'app' | 'members';
  /** Changes who has access: the stricter "sensitive" rate limit applies. */
  readonly sensitive?: boolean;
  /** Accepts an Idempotency-Key. The response is stored for a day, so never set it when the response holds a secret. */
  readonly idempotent?: boolean;
}

export interface TenantRoute extends TenantRouteOptions {
  readonly method: string;
  /** Must start with /v1/tenants/:tenantId/ so that the tenant is always the one that was authorized. */
  readonly path: string;
  readonly pattern: RegExp;
  readonly keys: readonly string[];
  readonly permission: PermissionDefinition;
  readonly handler: RouteHandler;
}

const TENANT_PREFIX = '/v1/tenants/:tenantId/';

export function tenantRoute(
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
  path: string,
  permission: PermissionDefinition,
  handler: RouteHandler,
  options: TenantRouteOptions = {},
): TenantRoute {
  if (!path.startsWith(TENANT_PREFIX)) throw new Error(`a tenant route must start with ${TENANT_PREFIX}: ${path}`);
  if (options.idempotent && options.runAs === 'members') throw new Error(`${path}: member management does not support Idempotency-Key`);
  const keys: string[] = [];
  const pattern = new RegExp(
    `^${path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/:([a-zA-Z]+)/g, (_m, key: string) => {
      keys.push(key);
      return '([^/]+)';
    })}$`,
  );
  return Object.freeze({ method, path, pattern, keys, permission, handler, ...options });
}

export function assertDistinctRoutes(routes: readonly TenantRoute[]): void {
  const seen = new Set<string>();
  for (const r of routes) {
    const shape = `${r.method} ${r.path.replace(/:[a-zA-Z]+/g, ':')}`;
    if (seen.has(shape)) throw new Error(`route ${r.method} ${r.path} is defined twice`);
    seen.add(shape);
  }
}

export type RouteMatch =
  | { readonly route: TenantRoute; readonly params: Readonly<Record<string, string>> }
  | { readonly route: null; readonly allowed: readonly string[] };

export function matchRoute(routes: readonly TenantRoute[], method: string | undefined, pathname: string): RouteMatch {
  const allowed: string[] = [];
  for (const route of routes) {
    const m = route.pattern.exec(pathname);
    if (!m) continue;
    if (route.method !== method) {
      allowed.push(route.method);
      continue;
    }
    const params: Record<string, string> = {};
    route.keys.forEach((k, i) => (params[k] = decodePathSegment(m[i + 1]!)));
    return { route, params };
  }
  return { route: null, allowed };
}

function decodePathSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    throw new TenentisError('bad_request', 400, 'malformed percent-encoding in path');
  }
}

export function asObject(body: unknown): Record<string, unknown> {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) throw new ValidationError(['body must be a JSON object']);
  return body as Record<string, unknown>;
}

/** `limit` and `cursor` of a list route. */
export function parsePage(query: URLSearchParams, fallback: number, max: number): { limit: number; cursor?: string } {
  const cursor = query.get('cursor');
  return { limit: parseLimit(query, fallback, max), ...(cursor === null ? {} : { cursor }) };
}

/** The named parameters that are present. */
export function optionalQuery<K extends string>(query: URLSearchParams, ...names: readonly K[]): Partial<Record<K, string>> {
  return Object.fromEntries(names.flatMap((n) => (query.has(n) ? [[n, query.get(n)!]] : []))) as Partial<Record<K, string>>;
}

/** Reads `limit`. Text that is not a positive whole number is an error; a value above `max` means `max`. */
export function parseLimit(query: URLSearchParams, fallback: number, max: number): number {
  const raw = query.get('limit');
  if (raw === null) return fallback;
  if (!/^[1-9]\d{0,8}$/.test(raw)) throw new ValidationError(['limit must be a whole number of at least 1']);
  return Math.min(Number(raw), max);
}
