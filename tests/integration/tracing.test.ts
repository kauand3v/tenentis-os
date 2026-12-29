import { context, propagation, ROOT_CONTEXT, trace } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { W3CTraceContextPropagator } from '@opentelemetry/core';
import type { ReadableSpan } from '@opentelemetry/sdk-trace';
import { TracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { TenantBoundary } from '../../src/http/boundary.ts';
import { createTenentisServer, type RequestRecord } from '../../src/http/server.ts';
import { StaticTokenVerifier } from '../../src/identity/adapters/static-token-verifier.ts';
import { MembershipAuthorizer } from '../../src/identity/authorizer.ts';
import type { Tracing } from '../../src/observability/tracing.ts';
import { createTwoTenantWorld, ISSUER, openPools, type Pools } from '../support/fixtures.ts';

/** The real OpenTelemetry SDK, which is a development dependency only. */
const exporter = new InMemorySpanExporter();
const manager = new AsyncLocalStorageContextManager().enable();
let pools: Pools;

beforeAll(() => {
  context.setGlobalContextManager(manager);
  propagation.setGlobalPropagator(new W3CTraceContextPropagator());
  pools = openPools();
});
afterAll(async () => {
  manager.disable();
  await pools?.end();
});

async function exchange(withExtract: boolean, path: (tenantId: string) => string, body?: string): Promise<{ spans: ReadableSpan[]; record: RequestRecord; status: number }> {
  exporter.reset();
  const { alice, tenantA } = await createTwoTenantWorld(pools);
  const provider = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] });
  const tracing: Tracing = {
    tracer: provider.getTracer('tenentis-test'),
    ...(withExtract ? { extract: (headers) => propagation.extract(ROOT_CONTEXT, headers) } : {}),
  };
  const verifier = new StaticTokenVerifier([{ token: alice.token, issuer: ISSUER, subject: alice.externalId }]);
  let record: RequestRecord | undefined;
  const server = createTenentisServer({
    boundary: new TenantBoundary({ verifier, authorizer: new MembershipAuthorizer(pools.authz), appPool: pools.app, tracing }),
    tracing,
    onRequest: (r) => (record = r),
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}${path(tenantA.id)}`, {
    method: body ? 'POST' : 'GET',
    headers: { authorization: `Bearer ${alice.token}`, 'content-type': 'application/json', traceparent: '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01' },
    ...(body ? { body } : {}),
  });
  await res.text();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  const spans = exporter.getFinishedSpans();
  const text = JSON.stringify(spans.map((s) => [s.name, s.attributes, s.events, s.status]));
  for (const hidden of [alice.token, tenantA.id, alice.subjectId, 'secret']) expect(text).not.toContain(hidden);
  return { spans, record: record!, status: res.status };
}

it('one request is one trace: server span, authentication, authorization, transaction and each statement', async () => {
  const { spans, record, status } = await exchange(false, (id) => `/v1/tenants/${id}/contacts`, '{"displayName":"secret name"}');
  expect(status).toBe(201);
  const root = spans.find((s) => s.name === 'POST /v1/tenants/:tenantId/contacts')!;
  expect(root.parentSpanContext).toBeUndefined();
  expect(root.attributes).toMatchObject({ 'http.route': '/v1/tenants/:tenantId/contacts', 'http.response.status_code': 201 });
  expect(new Set(spans.map((s) => s.spanContext().traceId))).toEqual(new Set([record.traceId]));
  expect(trace.isSpanContextValid(root.spanContext())).toBe(true);
  const transaction = spans.find((s) => s.name === 'tenentis.tenant_transaction')!;
  expect(transaction.parentSpanContext?.spanId).toBe(root.spanContext().spanId);
  expect(spans.filter((s) => s.parentSpanContext?.spanId === transaction.spanContext().spanId).map((s) => s.name)).toEqual(['SELECT', 'INSERT', 'INSERT']);
  expect(spans.filter((s) => s.name === 'tenentis.authorize')).toHaveLength(2); // before and after the body
});

it('continues the caller\'s trace only when the host opted in', async () => {
  const list = (id: string): string => `/v1/tenants/${id}/contacts`;
  expect((await exchange(false, list)).record.traceId).not.toBe('0af7651916cd43dd8448eb211c80319c');
  expect((await exchange(true, list)).record.traceId).toBe('0af7651916cd43dd8448eb211c80319c');
});

it('marks failures by code, without the message', async () => {
  const { spans, status } = await exchange(false, (id) => `/v1/tenants/${id}/contacts?field=secret&value=1`);
  expect(status).toBe(422);
  expect(spans.find((s) => s.name.startsWith('GET /'))).toMatchObject({ status: { code: 2 }, attributes: { 'error.type': 'validation_failed' } });
});
