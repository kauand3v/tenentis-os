# v0.2.0 security review

What was examined, what was wrong, and how each fix is proven. Threats and
trust boundaries are in [THREAT_MODEL.md](THREAT_MODEL.md); the list of controls
with their evidence is in [SECURITY_CONTROLS.md](SECURITY_CONTROLS.md).

This is a review by the author of the code. It does not replace an independent
review, which is still required before real customer data.

## Findings and fixes

Regression tests are in `tests/integration/hardening.test.ts`, one per number.

| # | Finding | Fix |
|---|---|---|
| B1 | A member revoked while the request waited for a database connection was still served | Every tenant transaction checks membership, tenant, subject and role again as its first step. Migration 0004 lets the app role read the `id` and `status` of exactly one identity, its own |
| B2 | Database errors in the log quoted customer data | Errors are logged through `describeError`: code, table and constraint, never `detail` or `where`; quoted values are removed from the message of data errors. Fields named like credentials are redacted at any depth |
| B3 | NUL characters and broken surrogate pairs caused 500 | Refused with 422 at the HTTP boundary and in the library functions. Invalid UTF-8 is refused too; it used to be altered silently |
| B4 | No limit on requests, connections or upload time | Rate limits ([RATE_LIMITING.md](RATE_LIMITING.md)), a limit on requests handled at once, a connection limit, 30 s for a whole request and 10 s for its headers |
| B5 | Shutdown had no deadline and no signal | `/readyz` turns negative first, running requests finish, then a deadline cuts the rest |
| B6 | A migration could wait for a lock without limit | 10 s lock limit per migration, full rollback, and a message that says what to do |
| B7 | CRLF checkouts changed migration checksums | `.gitattributes` fixes line endings |
| B8 | Invalid `limit` was replaced silently | 422. A value above the maximum still means the maximum |
| B9 | A duplicate slug surfaced as a raw database error | `ConflictError` with code `slug_taken` |
| B10 | Audit events of access changes lacked the previous value | `previousRole`, `previousStatus` and `from` are recorded |
| B11 | A write cut off during COMMIT could be stored twice when repeated | Idempotency keys ([API_DESIGN.md](API_DESIGN.md)) |

## Consistency of revocation

- A request that starts after the revocation committed is refused.
- A request that was authorized earlier but has not started its transaction is
  refused too (B1).
- A transaction already running when the revocation commits is allowed to finish.
  It is bounded by the 30 s statement and idle limits. Stopping it would need a
  lock on the membership row for every request, which would make each member's
  requests wait for each other.
- There is no cache of memberships, roles or tenant states anywhere.

## Reviewed without finding a problem

| Area | What was checked |
|---|---|
| Tokens | Algorithm allow-list, issuer, audience, expiry, `typ`, key rotation, provider outage: `oidc-verifier.test.ts`, `oidc.test.ts` |
| Tenant selection | Only the route selects a tenant; headers are never read; foreign and unknown tenants give the same answer |
| SQL | Every statement goes through the `sql` tag or is constant text; the lint and the source audit enforce it |
| Policies | ENABLE and FORCE on every tenant table, tenant-bound USING and WITH CHECK: `pnpm assurance gate` |
| Roles | No superuser, BYPASSRLS, membership between roles, or grants to PUBLIC |
| Session state | A connection that carries a leaked tenant is discarded, also behind PgBouncer |
| Startup | Production needs OIDC and verified TLS; an unset `NODE_ENV` is production |
| Dependencies | `pnpm audit`: 0 known vulnerabilities. Runtime dependencies are still only `pg` and `jose` |

## Accepted risks

- Code that can run arbitrary SQL as `tenentis_app` can set any tenant context.
  Row-level security with a session setting cannot prevent it. The controls are
  the closed `TenantDb` interface, the lint and the source audit.
- Bearer tokens are valid until they expire. Disabling the subject or revoking
  the membership takes effect at the next transaction regardless.
- Rate limits are per process.
