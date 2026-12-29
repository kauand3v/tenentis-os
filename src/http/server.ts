import { createHash, randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { AuthenticationError, AuthorizationError, OverloadedError, RateLimitedError, TenentisError, TransactionRefusedError, ValidationError } from '../errors.ts';
import type { TrustedPrincipal } from '../identity/principal.ts';
import { clientNetwork } from '../limits/client-address.ts';
import type { JobQueue } from '../jobs/queue.ts';
import type { RateLimits } from '../limits/policy.ts';
import type { TenentisMetrics } from '../observability/instruments.ts';
import { SPAN_KIND, traced, type Tracing } from '../observability/tracing.ts';
import { isUuid } from '../tenancy/context.ts';
import { InvitationInvalidError, type InvitationAcceptance } from '../tenancy/invitation-acceptance.ts';
import { hasUnstorableText, UNSTORABLE_TEXT } from '../text.ts';
import type { TenantBoundary } from './boundary.ts';
import { healthResponse, type Readiness } from './health.ts';
import { idempotencyKey, requestHash, runIdempotent } from './idempotency.ts';
import type { RequestRecord } from './record.ts';
import { asObject, assertDistinctRoutes, matchRoute, type TenantRoute } from './router.ts';
import { ACCEPT_INVITATION_PATH, coreRoutes, jobRoutes, memberRoutes } from './routes.ts';

export type { RequestRecord } from './record.ts';

/**
 * Minimal JSON HTTP API over node:http (no framework dependency). It exists to
 * demonstrate and test the request boundary end to end; products can mount the
 * same TenantBoundary in whatever framework they use.
 *
 * Tenant routes are listed in routes.ts. Order of work for each of them:
 *   overload and address limits, authentication, subject limit, authorization,
 *   tenant limits, body, authorization again, handler in a tenant transaction.
 */
const MAX_BODY_BYTES = 64 * 1024;
const CORRELATION_ID = /^[A-Za-z0-9._-]{1,64}$/;

export interface ServerOptions {
  readonly boundary: TenantBoundary;
  /** Receives unexpected errors and 5xx causes (never sent to clients). Log them with describeError: database errors can quote customer data. */
  readonly onError?: (error: unknown, request: { readonly requestId: string }) => void;
  /** Receives one record per request, after the response. Safe to log. */
  readonly onRequest?: (record: RequestRecord) => void;
  /** Added to the bundled routes. */
  readonly routes?: readonly TenantRoute[];
  /** Turns on member management and invitations. The boundary then needs a membersPool. */
  readonly invitations?: InvitationAcceptance;
  /** Turns on the job routes. A JobWorker has to run somewhere to execute the jobs. */
  readonly jobs?: JobQueue;
  /** No limits when absent; the reference server always sets them. */
  readonly rateLimits?: RateLimits;
  /** Proxies of yours in front of this server. See clientNetwork. */
  readonly trustedProxyHops?: number;
  readonly metrics?: TenentisMetrics;
  readonly tracing?: Tracing;
  readonly readiness?: Readiness;
  /** Requests handled at once. Further ones get 503 immediately instead of waiting for a database connection. */
  readonly maxInFlight?: number;
  readonly maxConnections?: number;
  /** Longest time to receive a whole request. Default 30 s. */
  readonly requestTimeoutMs?: number;
}

/**
 * The API as a plain Node.js request listener, to mount in an existing server or
 * in a framework that accepts one. Mount it before anything that reads the
 * request body. The host server owns the timeouts and connection limits then.
 */
export function createTenentisListener(options: ServerOptions): (req: IncomingMessage, res: ServerResponse) => void {
  const routes = [...coreRoutes, ...(options.invitations ? memberRoutes : []), ...(options.jobs ? jobRoutes(options.jobs) : []), ...(options.routes ?? [])];
  assertDistinctRoutes(routes);
  const state: State = { options, routes, inFlight: 0 };
  return (req, res) => {
    // handle() answers every failure itself. What is left is a callback that
    // threw; as an unhandled rejection it would end the process for everyone.
    handle(req, res, state).catch((error: unknown) => {
      if (!res.headersSent) send(res, 500, { error: 'internal_error' });
      process.emitWarning(`a request callback threw: ${error instanceof Error ? error.name : typeof error}`);
    });
  };
}

export function createTenentisServer(options: ServerOptions): Server {
  const requestTimeout = options.requestTimeoutMs ?? 30_000;
  const server = createServer(
    { requestTimeout, headersTimeout: Math.min(10_000, requestTimeout), connectionsCheckingInterval: Math.min(5_000, requestTimeout) },
    createTenentisListener(options),
  );
  if (options.maxConnections !== undefined) server.maxConnections = options.maxConnections;
  return server;
}

interface State {
  readonly options: ServerOptions;
  readonly routes: readonly TenantRoute[];
  inFlight: number;
}

type Seen = { -readonly [K in Exclude<keyof RequestRecord, 'requestId' | 'method' | 'status' | 'durationMs'>]: RequestRecord[K] };

async function handle(req: IncomingMessage, res: ServerResponse, state: State): Promise<void> {
  const { options } = state;
  const start = performance.now();
  const correlation = req.headers['x-correlation-id'];
  const seen: Seen = {
    correlationId: typeof correlation === 'string' && CORRELATION_ID.test(correlation) ? correlation : null,
    traceId: null, route: null, requestedTenantId: null, subjectId: null, error: null, denialReason: null, rejectedBy: null,
  };
  const requestId = randomUUID();
  res.setHeader('x-request-id', requestId);
  if (seen.correlationId) res.setHeader('x-correlation-id', seen.correlationId);
  options.metrics?.inFlight(++state.inFlight);
  try {
    const url = parseUrl(req.url ?? '/');
    // Before every limit: an overloaded process must still say that it is alive.
    const health = req.method === 'GET' ? await healthResponse(url.pathname, options.readiness) : null;
    if (health) {
      seen.route = url.pathname;
      return send(res, health.status, health.body);
    }
    if (options.maxInFlight !== undefined && state.inFlight > options.maxInFlight) throw new OverloadedError();
    const network = clientNetwork(req.socket.remoteAddress, req.headers['x-forwarded-for'], options.trustedProxyHops ?? 0);
    await options.rateLimits?.enforce('address', network);

    if (options.invitations && url.pathname === ACCEPT_INVITATION_PATH && req.method === 'POST') {
      seen.route = ACCEPT_INVITATION_PATH;
      const principal = await authenticate(req, network, options);
      await options.rateLimits?.enforce('sensitive', `accept:${principalKey(principal)}`);
      const accepted = await options.invitations.accept(principal, asObject(await readJson(req)).token);
      seen.requestedTenantId = accepted.tenantId;
      seen.subjectId = accepted.subjectId;
      return send(res, 200, { data: accepted });
    }
    const match = matchRoute(state.routes, req.method, url.pathname);
    if (!match.route) {
      if (match.allowed.length > 0) res.setHeader('allow', match.allowed.join(', '));
      return send(res, match.allowed.length > 0 ? 405 : 404, { error: match.allowed.length > 0 ? 'method_not_allowed' : 'not_found' });
    }
    const { route, params } = match;
    seen.route = route.path;
    if (isUuid(params.tenantId)) seen.requestedTenantId = params.tenantId;
    const spanOptions = { kind: SPAN_KIND.server, attributes: { 'http.request.method': route.method, 'http.route': route.path } };
    const result = await traced(options.tracing, `${route.method} ${route.path}`, spanOptions, async (span) => {
      seen.traceId = span?.spanContext().traceId ?? null;
      const outcome = await serveTenantRoute(req, url, route, params, network, seen, options);
      span?.setAttribute('http.response.status_code', outcome.status);
      return outcome;
    }, options.tracing?.extract?.(req.headers));
    send(res, result.status, result.body, result.headers);
  } catch (error) {
    fail(res, error, seen, requestId, options);
  } finally {
    options.metrics?.inFlight(--state.inFlight);
    const record: RequestRecord = { requestId, method: req.method ?? '', ...seen, status: res.statusCode, durationMs: Math.round((performance.now() - start) * 100) / 100 };
    options.metrics?.request(record);
    options.onRequest?.(record);
  }
}

async function serveTenantRoute(
  req: IncomingMessage, url: URL, route: TenantRoute, params: Readonly<Record<string, string>>, network: string, seen: Seen, options: ServerOptions,
): Promise<{ status: number; body: unknown; headers?: Record<string, string> }> {
  const { boundary, rateLimits } = options;
  const key = route.method === 'GET' ? undefined : idempotencyKey(req.headers['idempotency-key'], route.idempotent === true);
  const principal = await authenticate(req, network, options);
  // Authorize before reading the body, so foreign callers get 403 without their
  // body being read; then read it OUTSIDE the database transaction, so a slow
  // client cannot hold a connection open. The client controls how long the
  // upload takes, so a request with a body is authorized again after it
  // arrives: a membership revoked, a role downgraded or a tenant suspended
  // meanwhile is not acted on. The transaction checks once more (B1).
  let ctx = await boundary.authorizePrincipal(principal, params.tenantId!, route.permission);
  seen.subjectId = ctx.subjectId;
  // Only now: a stranger must neither use up a tenant's budget nor learn from a 429 that it is busy.
  await rateLimits?.enforce('tenant', ctx.tenantId);
  if (route.sensitive) await rateLimits?.enforce('sensitive', `${ctx.tenantId}:${ctx.subjectId}`);

  const body = await readJson(req);
  if (hasBody(req)) ctx = await boundary.authorize({ headers: req.headers, requestedTenantId: params.tenantId! }, route.permission);
  if (hasUnstorableText([...url.searchParams].flat())) throw new ValidationError([UNSTORABLE_TEXT]);
  const context = { params, query: url.searchParams, body };
  if (key === undefined) return boundary.execute(ctx, (scope) => route.handler(scope, context), route.runAs ? { runAs: route.runAs } : {});
  const hash = requestHash(route.method, url, body);
  const { status, body: answer, replayed } = await boundary.execute(ctx, (scope) => runIdempotent(scope, key, hash, () => route.handler(scope, context)));
  return { status, body: answer, ...(replayed ? { headers: { 'idempotency-replayed': 'true' } } : {}) };
}

/** Verifies the caller. Failures count against the caller's network, and too many of them stop further attempts. */
async function authenticate(req: IncomingMessage, network: string, options: ServerOptions): Promise<TrustedPrincipal> {
  await options.rateLimits?.enforce('signIn', network, 0);
  try {
    const principal = await options.boundary.authenticate({ headers: req.headers });
    await options.rateLimits?.enforce('subject', principalKey(principal));
    return principal;
  } catch (error) {
    if (error instanceof AuthenticationError) await options.rateLimits?.count('signIn', network);
    throw error;
  }
}

const principalKey = (p: TrustedPrincipal): string => createHash('sha256').update(JSON.stringify([p.issuer, p.subject])).digest('base64url');

function fail(res: ServerResponse, error: unknown, seen: Seen, requestId: string, options: ServerOptions): void {
  seen.error = error instanceof TenentisError ? error.code : 'internal_error';
  if (error instanceof AuthorizationError || error instanceof InvitationInvalidError) seen.denialReason = error.reason;
  if (error instanceof RateLimitedError) seen.rejectedBy = error.limitName;
  if (error instanceof OverloadedError) seen.rejectedBy = 'overload';
  if (!(error instanceof TenentisError)) {
    options.onError?.(error, { requestId });
    return send(res, 500, { error: 'internal_error' });
  }
  if (error.status >= 500 && !(error instanceof OverloadedError)) options.onError?.(error, { requestId });
  const headers: Record<string, string> = {};
  if (error instanceof RateLimitedError) headers['retry-after'] = String(Math.max(1, Math.ceil(error.retryAfterMs / 1000)));
  if (error instanceof OverloadedError || error instanceof TransactionRefusedError) headers['retry-after'] = '1';
  const body: Record<string, unknown> = { error: error.code, message: error.message };
  if (error instanceof ValidationError) body.issues = error.issues;
  send(res, error.status, body, headers);
}

function parseUrl(target: string): URL {
  try {
    return new URL(target, 'http://localhost');
  } catch {
    throw new TenentisError('bad_request', 400, 'malformed request target');
  }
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
  try {
    for await (const chunk of req as AsyncIterable<Buffer>) {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) throw new TenentisError('payload_too_large', 413, 'request body too large');
      chunks.push(chunk);
    }
  } catch (error) {
    if (error instanceof TenentisError) throw error;
    // The client went away. Nobody reads this answer; it keeps the event out of the server errors.
    throw new TenentisError('request_aborted', 400, 'the request body did not arrive completely');
  }
  let body: unknown;
  try {
    body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
  } catch {
    throw new ValidationError(['body is not valid JSON']);
  }
  if (hasUnstorableText(body)) throw new ValidationError([UNSTORABLE_TEXT]);
  return body;
}

function send(res: ServerResponse, status: number, body: unknown, headers: Readonly<Record<string, string>> = {}): void {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...headers,
  });
  res.end(status === 204 ? '' : JSON.stringify(body));
}
