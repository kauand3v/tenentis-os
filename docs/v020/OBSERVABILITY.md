# Observability

Implemented and tested: JSON logs, request and correlation ids, metrics,
readiness, and tracing hooks that were run against the real OpenTelemetry SDK.
Not included: a log store, dashboards, alert delivery, or a hosted backend. No
runtime dependency was added.

## Logs

One JSON object per line on stdout: `time`, `level`, `message`, then fields. Each
request writes one `request` line with `requestId`, `correlationId`, `traceId`,
method, route pattern, requested tenant, subject, status, error code, denial
reason, `rejectedBy` and duration. Paths, queries, headers, tokens and bodies are
never written.

- `X-Request-Id` is always generated here and returned.
- `X-Correlation-Id` is accepted from the caller when it matches
  `[A-Za-z0-9._-]{1,64}`, then logged and returned. It is a claim of the caller,
  so do not use it for decisions.
- Tenant and subject ids appear in logs on purpose, for investigation. Treat the
  log store as customer-related data.
- Health checks are logged at `debug`.

## Metrics

Prometheus text format at `GET /metrics` on a **separate port**
(`TENENTIS_OPS_PORT`, off by default, loopback by default). It shows traffic of
the whole service, so keep that port private.

| Metric | Labels |
|---|---|
| `tenentis_http_requests_total` | method, route, status |
| `tenentis_http_request_duration_seconds` | method, route |
| `tenentis_http_requests_in_flight` | |
| `tenentis_http_rejected_total` | reason: `overload`, `address`, `signIn`, `subject`, `tenant`, `sensitive` |
| `tenentis_access_denied_total` | reason (fixed set) |
| `tenentis_db_pool_connections` | pool, state: `open`, `idle`, `waiting`, `limit` |
| `tenentis_db_connection_errors_total` | pool, kind: `connect`, `idle` |
| `tenentis_jobs_total`, `tenentis_job_duration_seconds` | type, outcome |
| `tenentis_jobs_backlog` | state |
| `tenentis_jobs_oldest_due_seconds` | |
| `tenentis_event_loop_delay_p99_seconds`, `tenentis_process_*` | |
| `tenentis_metrics_dropped_series_total` | metric |

No label ever names a tenant, a person or an address. The registry refuses such
label names, and it stops at 2,000 series per metric. To find out which tenant is
busy, use the logs.

Useful alerts to start with: `/readyz` negative for a minute; share of 5xx above
1 %; `waiting` above 0 for five minutes; `tenentis_jobs_backlog{state="dead"}`
above 0; `membership_changed` or `no_membership` far above normal.

## Health

| Path | Question | Fails when |
|---|---|---|
| `/livez`, `/healthz` | does the process answer? | never on purpose |
| `/readyz` | should it get traffic? | a database pool does not answer within 2 s, or shutdown began |

The answer is reused for one second, so anonymous callers cannot turn it into
database load. A database outage must not fail liveness: restarting every process
does not bring a database back.

## Tracing

`src/observability/tracing.ts` defines hooks with the shape of the OpenTelemetry
API. The host passes its own tracer:

```ts
createTenentisServer({
  boundary: new TenantBoundary({ verifier, authorizer, appPool, tracing }),
  tracing, // { tracer: trace.getTracer('tenentis') }
});
```

Spans: request (route pattern, status), `tenentis.authenticate`,
`tenentis.authorize`, `tenentis.tenant_transaction`, and one per statement with
the SQL verb only. They carry no ids, SQL, parameters or error messages.

A trace started by the caller is continued only with `extract`. Leave it out when
the server faces untrusted clients: they could choose trace ids and force
sampling.

**Why not a dependency on OpenTelemetry?** The API package is small, but its
version must match the host's SDK, and hosts without tracing would carry it for
nothing. A structural interface gives the same result. The bundled server has no
exporter; a product adds one in its own entry point.

## Evidence

`tests/unit/observability.test.ts`, `tests/unit/health-lifecycle.test.ts`,
`tests/integration/tracing.test.ts` (OpenTelemetry SDK 3.2), and the last test of
`tests/integration/production-startup.test.ts`, which runs the real command.
