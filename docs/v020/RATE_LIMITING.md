# Rate limiting

Implemented **per process**. It is not a distributed limiter: with N server
processes a caller can get up to N times each limit, and a restart forgets the
counts.

| Limit | Applies | Counted per | Default |
|---|---|---|---|
| `address` | every request except health | client network | 1200/60s burst 200 |
| `signIn` | failed authentication | client network | 30/60s |
| `subject` | after authentication | verified identity, across tenants | 600/60s burst 100 |
| `tenant` | after authorization | tenant | 3000/60s burst 500 |
| `sensitive` | invitations, role changes, revocations | tenant and subject | 30/60s burst 10 |

The defaults are starting points, not measured capacity. Change one with, for
example, `TENENTIS_RATE_LIMIT_SUBJECT="300/60s burst 50"`, or switch it off with
`off`. A typo in a name or value stops the server from starting.

A refused request gets `429 rate_limited` with `Retry-After`. Waiting that long is
always enough. Refused requests cost nothing, so retrying early does not extend
the wait.

Separately, `TENENTIS_MAX_IN_FLIGHT` (200) limits the requests handled at once.
Above it the answer is an immediate `503 overloaded` instead of a queue in front
of the database.

## No information about other tenants

The tenant limit is checked only after the caller proved an active membership.
A stranger cannot use up a tenant's budget, and gets the same 403 whether that
tenant is busy, idle or does not exist.

## Client address

`X-Forwarded-For` is ignored unless `TENENTIS_TRUSTED_PROXY_HOPS` says how many
proxies of yours are in front. Behind a proxy with the setting left at 0, all
clients share one address and therefore one limit. IPv6 is counted per /64.

Many users can share one address. After too many failed sign-ins from it, valid
users behind the same address also wait. Raise `signIn` for such networks.

## Why no Redis

A shared limit needs a shared store on the path of every request, which adds a
service to run, secure and monitor, and a decision about what happens when it is
down. Nothing shows a need for it yet: the limits protect one process and its
connection pool, and a proxy in front can enforce a global limit per address.
`RateLimitStore` is the place to add one. An implementation must be atomic, must
report `scope: 'shared'`, and must decide what to do when its store is down; an
error it throws refuses the request with 500.

Provisioning runs through the operator command, not HTTP, so it has no limit.
Background jobs are limited by worker concurrency and per-tenant fairness.

## Evidence

`tests/unit/rate-limit.test.ts` uses a fixed clock for exact counts: burst,
average rate, concurrency, bounded memory under a flood of keys.
`tests/integration/traffic-protection.test.ts` runs abuse against the real server
and database: forged addresses, token guessing, a noisy member, a stranger, and
an empty connection pool.
