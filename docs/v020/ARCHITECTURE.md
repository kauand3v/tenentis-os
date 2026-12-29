# Architecture of 0.2

What was added to the [overview](../architecture/overview.md) and why. The core is unchanged:
verified identity, membership check, one transaction per piece of tenant work, RLS underneath.

```mermaid
flowchart LR
  C[Client] --> S
  subgraph API["API process"]
    S["HTTP server<br/>limits, log, metrics, idempotency"] --> B[TenantBoundary]
    B --> M["Module<br/>TenantScope"]
    B --> MM["Member management<br/>TenantScope"]
    OP["Operations port<br/>/metrics /readyz"]
  end
  subgraph W["Worker process"]
    Q[JobWorker] --> H["Handler<br/>TenantScope"]
  end
  subgraph O["Operator commands"]
    T[pnpm tenant] ~~~ G[pnpm db:migrate]
  end
  B -- authz --> DB[(PostgreSQL)]
  M -- app --> DB
  MM -- members --> DB
  Q -- worker --> DB
  H -- app --> DB
  T -- admin, eraser --> DB
  G -- migrator --> DB
```

The labels on the arrows are database roles.

## Principles

1. **PostgreSQL is the only stateful service.** Jobs, idempotency keys and invitations live there,
   so they share its transactions, isolation, backup and erasure.
2. **A new kind of access gets a new role**, not more rights for an existing one.
3. **Rules that must never break are in the database** (tenant, owners, transitions,
   retention). The application repeats them for better messages.
4. **Parts are optional.** Without the members URL there is no member management; without
   signing keys there are no jobs; without a tracer there is no tracing.
5. **No new runtime dependency.** Still `pg` and `jose`.
6. **Limits are stated.** What counts per process says so.

## Decisions

| Question | Decision | Written in |
|---|---|---|
| Queue | table in PostgreSQL instead of a broker | [BACKGROUND_JOBS](BACKGROUND_JOBS.md#why-postgresql-and-not-a-broker) |
| Rate limits | per process, behind an interface | [RATE_LIMITING](RATE_LIMITING.md#why-no-redis) |
| Metrics and tracing | own small registry; hooks with the shape of OpenTelemetry | [OBSERVABILITY](OBSERVABILITY.md) |
| Web framework | none; a listener that others can mount | [DEVELOPER_EXPERIENCE](DEVELOPER_EXPERIENCE.md) |
| Repeated writes | key stored in the transaction of the change | [API_DESIGN](API_DESIGN.md) |
| Erasure | own role, database floor for the retention | [TENANT_LIFECYCLE](TENANT_LIFECYCLE.md) |

## Considered and left out

| Capability | Why |
|---|---|
| Super-admin or "log in as customer" | It would be the bypass this project exists to prevent |
| Own login, passwords, sessions, SSO and MFA | The identity provider does this better |
| Redis, message broker, separate services | No measurement asks for them; each is one more thing to run and isolate |
| Read replicas | Authorization has to read the newest state |
| Custom roles and policies per tenant | Four ordered roles cover the known uses; more needs a real customer |
| File storage, search, webhooks, e-mail | No consumer yet; each needs its own isolation design |
| Billing, plans and quotas | Business logic belongs to the product |
| Kubernetes, Terraform, a chosen cloud | No target platform was chosen |
| Automatic failover | Belongs to the database platform |
