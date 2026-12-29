import type { JobQueue } from '../jobs/queue.ts';
import type { JsonSchema, TenantRoute } from './router.ts';
import { ACCEPT_INVITATION_PATH, coreRoutes, jobRoutes, memberRoutes } from './routes.ts';
import { one } from './schemas.ts';

/**
 * The OpenAPI 3.1 document, generated from the routes the server really serves.
 * `pnpm openapi` writes it to docs/openapi.json; a test fails when that file is
 * out of date, and another one compares real answers with the schemas.
 */
const ERROR: JsonSchema = {
  type: 'object',
  required: ['error'],
  additionalProperties: false,
  properties: {
    error: { type: 'string', description: 'Stable code. Decide by this, not by the message.' },
    message: { type: 'string' },
    issues: { type: 'array', items: { type: 'string' }, description: 'With validation_failed: every problem found.' },
  },
};

const RESPONSES: Record<string, { readonly description: string; readonly retryAfter?: true }> = {
  BadRequest: { description: 'Malformed request' },
  Unauthenticated: { description: 'Missing or invalid credentials' },
  Forbidden: { description: 'No access to this tenant or operation. The answer does not say whether the tenant exists' },
  NotFound: { description: 'Not found in this tenant' },
  Conflict: { description: 'Not possible in the present state' },
  Invalid: { description: 'Invalid input' },
  RateLimited: { description: 'Too many requests', retryAfter: true },
  Unavailable: { description: 'Temporarily unavailable; nothing was changed', retryAfter: true },
};

const ref = (name: string) => ({ $ref: `#/components/responses/${name}` });
const json = (schema: JsonSchema) => ({ 'application/json': { schema } });

export function openApiDocument(routes: readonly TenantRoute[], version: string): Record<string, unknown> {
  const paths: Record<string, Record<string, unknown>> = {};
  for (const route of routes) {
    if (!route.docs) throw new Error(`${route.method} ${route.path} has no docs`);
    const { docs } = route;
    const write = route.method !== 'GET';
    const hasId = route.keys.some((k) => k !== 'tenantId' && k !== 'entityType');
    const path = route.path.replace(/:([a-zA-Z]+)/g, '{$1}');
    (paths[path] ??= {})[route.method.toLowerCase()] = {
      operationId: operationId(route),
      summary: docs.summary,
      description: `Permission \`${route.permission.key}\`, from the role ${route.permission.minimumRole} on.`,
      parameters: [
        ...route.keys.map((name) => ({ name, in: 'path', required: true, schema: name === 'entityType' ? { type: 'string' } : { type: 'string', format: 'uuid' } })),
        ...Object.entries(docs.query ?? {}).map(([name, q]) => ({ name, in: 'query', required: false, description: q.description, schema: q.schema })),
        ...(route.idempotent ? [{ $ref: '#/components/parameters/IdempotencyKey' }] : []),
      ],
      ...(docs.request ? { requestBody: { required: true, content: json(docs.request) } } : {}),
      responses: {
        [docs.successStatus]: docs.response ? { description: 'Success', content: json(docs.response) } : { description: 'Success, without content' },
        400: ref('BadRequest'), 401: ref('Unauthenticated'), 403: ref('Forbidden'),
        ...(hasId ? { 404: ref('NotFound') } : {}),
        ...(write ? { 409: ref('Conflict') } : {}),
        422: ref('Invalid'), 429: ref('RateLimited'), 503: ref('Unavailable'),
      },
    };
  }
  paths[ACCEPT_INVITATION_PATH] = {
    post: {
      operationId: 'acceptInvitation',
      summary: 'Join a tenant with an invitation token',
      parameters: [],
      requestBody: { required: true, content: json({ type: 'object', required: ['token'], properties: { token: { type: 'string' } } }) },
      responses: {
        200: { description: 'Success', content: json(one({ type: 'object', required: ['tenantId', 'subjectId', 'role'], properties: { tenantId: { type: 'string', format: 'uuid' }, subjectId: { type: 'string', format: 'uuid' }, role: { type: 'string' } } })) },
        401: ref('Unauthenticated'), 404: ref('NotFound'), 409: ref('Conflict'), 422: ref('Invalid'), 429: ref('RateLimited'), 503: ref('Unavailable'),
      },
    },
  };
  return {
    openapi: '3.1.0',
    info: {
      title: 'Tenentis OS reference API',
      version,
      description: 'Generated from the routes. Member, invitation and job routes exist only when the server is configured for them.',
    },
    security: [{ bearer: [] }],
    paths: Object.fromEntries(Object.entries(paths).sort(([a], [b]) => (a < b ? -1 : 1))),
    components: {
      securitySchemes: { bearer: { type: 'http', scheme: 'bearer' } },
      schemas: { Error: ERROR },
      parameters: {
        IdempotencyKey: {
          name: 'Idempotency-Key', in: 'header', required: false, schema: { type: 'string', pattern: '^[A-Za-z0-9._:-]{8,128}$' },
          description: 'A new random value for every operation. Repeating the request with the same value within 24 hours returns the first answer instead of writing again.',
        },
      },
      responses: Object.fromEntries(Object.entries(RESPONSES).map(([name, r]) => [name, {
        description: r.description,
        ...(r.retryAfter ? { headers: { 'Retry-After': { description: 'Seconds to wait', schema: { type: 'integer' } } } } : {}),
        content: json({ $ref: '#/components/schemas/Error' }),
      }])),
    },
  };
}

/** Every bundled route. The queue is only needed when a handler runs. */
export const bundledRoutes: readonly TenantRoute[] = [...coreRoutes, ...memberRoutes, ...jobRoutes(null as unknown as JobQueue)];

/** "PATCH /v1/tenants/:tenantId/contacts/:id" becomes "patchContactsById". */
function operationId(route: TenantRoute): string {
  const words = route.path.split('/').slice(4).map((part) => (part.startsWith(':') ? `By${capital(part.slice(1))}` : part.split('-').map(capital).join('')));
  return route.method.toLowerCase() + words.join('');
}
const capital = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1);
