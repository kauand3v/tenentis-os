import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { listAuditEvents } from '../audit/audit.ts';
import type { TenantScope } from '../db/tenant-transaction.ts';
import { AuthorizationError, TenentisError, ValidationError } from '../errors.ts';
import { defineField, listFieldDefinitions } from '../extensions/repository.ts';
import { CorePermissions, type PermissionDefinition } from '../identity/roles.ts';
import { contactsModule } from '../modules/contacts/module.ts';
import * as contacts from '../modules/contacts/repository.ts';
import { isUuid } from '../tenancy/context.ts';
import type { TenantBoundary } from './boundary.ts';

/**
 * Minimal JSON HTTP API over node:http (no framework dependency). It exists to
 * demonstrate and test the request boundary end to end; products can mount the
 * same TenantBoundary in whatever framework they use.
 *
 * Routes (all tenant routes go through TenantBoundary):
 *   GET    /healthz
 *   GET    /v1/tenants/:tenantId/contacts[?field=<key>&value=<json>]
 *   POST   /v1/tenants/:tenantId/contacts
 *   GET    /v1/tenants/:tenantId/contacts/:id
 *   PATCH  /v1/tenants/:tenantId/contacts/:id
 *   DELETE /v1/tenants/:tenantId/contacts/:id
 *   POST   /v1/tenants/:tenantId/contacts/:id/notes
 *   GET    /v1/tenants/:tenantId/fields/:entityType
 *   POST   /v1/tenants/:tenantId/fields/:entityType
 *   GET    /v1/tenants/:tenantId/audit-events
 */

const MAX_BODY_BYTES = 64 * 1024;

type Handler = (scope: TenantScope, ctx: RouteContext) => Promise<{ status: number; body: unknown }>;

interface RouteContext {
  readonly params: Readonly<Record<string, string>>;
  readonly query: URLSearchParams;
  readonly body: unknown;
}

interface Route {
  readonly method: string;
  readonly path: string;
  readonly pattern: RegExp;
  readonly keys: readonly string[];
  readonly permission: PermissionDefinition;
  readonly handler: Handler;
}

function route(method: string, path: string, permission: PermissionDefinition, handler: Handler): Route {
  const keys: string[] = [];
  const pattern = new RegExp(
    '^' +
      path.replace(/:([a-zA-Z]+)/g, (_m, key: string) => {
        keys.push(key);
        return '([^/]+)';
      }) +
      '$',
  );
  return { method, path, pattern, keys, permission, handler };
}

const P = contactsModule.permissions;

const routes: readonly Route[] = [
  route('GET', '/v1/tenants/:tenantId/contacts', P.read, async (scope, { query }) => {
    const field = query.get('field');
    let customField: { key: string; value: string | number | boolean | null } | undefined;
    if (field !== null) {
      const raw = query.get('value');
      let value: unknown;
      try {
        value = raw === null ? undefined : JSON.parse(raw);
      } catch {
        throw new ValidationError(['value must be JSON (e.g. "gold", 3, true)']);
      }
      if (!['string', 'number', 'boolean'].includes(typeof value)) throw new ValidationError(['value must be a JSON scalar']);
      customField = { key: field, value: value as string | number | boolean };
    }
    const limit = query.get('limit');
    const opts: Parameters<typeof contacts.listContacts>[1] = {
      ...(limit === null ? {} : { limit: Number(limit) || 50 }),
      ...(customField ? { customField } : {}),
    };
    return { status: 200, body: { data: await contacts.listContacts(scope, opts) } };
  }),
  route('POST', '/v1/tenants/:tenantId/contacts', P.write, async (scope, { body }) => {
    const b = asObject(body);
    return { status: 201, body: { data: await contacts.createContact(scope, { displayName: b.displayName, email: b.email, customFields: b.customFields }) } };
  }),
  route('GET', '/v1/tenants/:tenantId/contacts/:id', P.read, async (scope, { params }) => ({
    status: 200,
    body: { data: await contacts.getContact(scope, params.id!) },
  })),
  route('PATCH', '/v1/tenants/:tenantId/contacts/:id', P.write, async (scope, { params, body }) => {
    const b = asObject(body);
    const input: Parameters<typeof contacts.updateContact>[2] = {};
    if ('displayName' in b) input.displayName = b.displayName;
    if ('email' in b) input.email = b.email;
    if ('customFields' in b) input.customFields = b.customFields;
    return { status: 200, body: { data: await contacts.updateContact(scope, params.id!, input) } };
  }),
  route('DELETE', '/v1/tenants/:tenantId/contacts/:id', P.delete, async (scope, { params }) => {
    await contacts.deleteContact(scope, params.id!);
    return { status: 204, body: null };
  }),
  route('POST', '/v1/tenants/:tenantId/contacts/:id/notes', P.write, async (scope, { params, body }) => ({
    status: 201,
    body: { data: await contacts.addNote(scope, params.id!, asObject(body).body) },
  })),
  route('GET', '/v1/tenants/:tenantId/fields/:entityType', CorePermissions.readFields, async (scope, { params }) => ({
    status: 200,
    body: { data: await listFieldDefinitions(scope, params.entityType!) },
  })),
  route('POST', '/v1/tenants/:tenantId/fields/:entityType', CorePermissions.manageFields, async (scope, { params, body }) => {
    const b = asObject(body);
    const input: Parameters<typeof defineField>[1] = {
      entityType: params.entityType!,
      key: String(b.key ?? ''),
      label: String(b.label ?? ''),
      dataType: String(b.dataType ?? ''),
    };
    if (typeof b.required === 'boolean') input.required = b.required;
    if (b.options !== undefined) input.options = b.options;
    return { status: 201, body: { data: await defineField(scope, input) } };
  }),
  route('GET', '/v1/tenants/:tenantId/audit-events', CorePermissions.readAudit, async (scope) => ({
    status: 200,
    body: { data: await listAuditEvents(scope) },
  })),
];

function parseUrl(target: string): URL {
  try {
    return new URL(target, 'http://localhost');
  } catch {
    throw new TenentisError('bad_request', 400, 'malformed request target');
  }
}

function decodePathSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    throw new TenentisError('bad_request', 400, 'malformed percent-encoding in path');
  }
}

function asObject(body: unknown): Record<string, unknown> {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) throw new ValidationError(['body must be a JSON object']);
  return body as Record<string, unknown>;
}

function hasBody(req: IncomingMessage): boolean {
  return req.method !== 'GET' && req.method !== 'DELETE';
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  if (!hasBody(req)) return undefined;
  const type = req.headers['content-type'] ?? '';
  if (!/^application\/json(;|$)/i.test(type)) throw new TenentisError('unsupported_media_type', 415, 'expected application/json');
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new TenentisError('payload_too_large', 413, 'request body too large');
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new ValidationError(['body is not valid JSON']);
  }
}

function send(res: ServerResponse, status: number, body: unknown): void {
  const payload = status === 204 ? '' : JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  res.end(payload);
}

export interface ServerOptions {
  readonly boundary: TenantBoundary;
  /** Receives unexpected errors and 5xx causes (never sent to clients). */
  readonly onError?: (error: unknown) => void;
  /** Receives one record per request, after the response. Safe to log. */
  readonly onRequest?: (record: RequestRecord) => void;
}

/**
 * What a request log may contain. No token, header, query, body or raw path:
 * those are client input and can carry secrets or personal data.
 */
export interface RequestRecord {
  /** Also sent to the client as X-Request-Id. */
  readonly requestId: string;
  readonly method: string;
  /** Route pattern, or null when nothing matched. */
  readonly route: string | null;
  /** Tenant named in the route, when it is a UUID. On a 403 it was requested, not authorized. */
  readonly requestedTenantId: string | null;
  /** Set only after authorization. */
  readonly subjectId: string | null;
  readonly status: number;
  readonly error: string | null;
  /** Why access was refused. The client gets a uniform message instead. */
  readonly denialReason: string | null;
  readonly durationMs: number;
}

export function createTenentisServer(options: ServerOptions): Server {
  return createServer((req, res) => {
    // handle() answers every failure itself. What is left is a callback that
    // threw; as an unhandled rejection it would end the process for everyone.
    handle(req, res, options).catch((error: unknown) => {
      if (!res.headersSent) send(res, 500, { error: 'internal_error' });
      process.emitWarning(`a request callback threw: ${String(error)}`);
    });
  });
}

async function handle(req: IncomingMessage, res: ServerResponse, options: ServerOptions): Promise<void> {
  const start = performance.now();
  const seen = { route: null as string | null, requestedTenantId: null as string | null, subjectId: null as string | null, error: null as string | null, denialReason: null as string | null };
  const requestId = randomUUID();
  res.setHeader('x-request-id', requestId);
  try {
    const url = parseUrl(req.url ?? '/');
    if (req.method === 'GET' && url.pathname === '/healthz') return send(res, 200, { status: 'ok' });

    let matched: { route: Route; params: Record<string, string> } | undefined;
    let pathMatched = false;
    for (const r of routes) {
      const m = r.pattern.exec(url.pathname);
      if (!m) continue;
      pathMatched = true;
      if (r.method !== req.method) continue;
      const params: Record<string, string> = {};
      r.keys.forEach((k, i) => (params[k] = decodePathSegment(m[i + 1]!)));
      matched = { route: r, params };
      break;
    }
    if (!matched) return send(res, pathMatched ? 405 : 404, { error: pathMatched ? 'method_not_allowed' : 'not_found' });

    const { route: r, params } = matched;
    seen.route = r.path;
    if (isUuid(params.tenantId)) seen.requestedTenantId = params.tenantId;
    // Authenticate and authorize first, so anonymous or foreign callers get
    // 401/403 without their body being read; then read the body OUTSIDE the
    // database transaction, so a slow client cannot hold a connection open.
    // The client controls how long the upload takes, so a request with a body
    // is authorized again after it arrives: a membership revoked, a role
    // downgraded or a tenant suspended meanwhile is not acted on.
    const tenantRequest = { headers: req.headers, requestedTenantId: params.tenantId! };
    let ctx = await options.boundary.authorize(tenantRequest, r.permission);
    seen.subjectId = ctx.subjectId;
    const body = await readJson(req);
    if (hasBody(req)) ctx = await options.boundary.authorize(tenantRequest, r.permission);
    const result = await options.boundary.execute(ctx, (scope) => r.handler(scope, { params, query: url.searchParams, body }));
    send(res, result.status, result.body);
  } catch (error) {
    seen.error = error instanceof TenentisError ? error.code : 'internal_error';
    if (error instanceof AuthorizationError) seen.denialReason = error.reason;
    if (error instanceof TenentisError) {
      if (error.status >= 500) options.onError?.(error);
      const body: Record<string, unknown> = { error: error.code, message: error.message };
      if (error instanceof ValidationError) body.issues = error.issues;
      return send(res, error.status, body);
    }
    options.onError?.(error);
    send(res, 500, { error: 'internal_error' });
  } finally {
    options.onRequest?.({ requestId, method: req.method ?? '', ...seen, status: res.statusCode, durationMs: Math.round((performance.now() - start) * 100) / 100 });
  }
}
