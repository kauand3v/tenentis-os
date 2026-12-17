# Demo script (10 minutes)

Audience: founder/CTO and backend lead of a prospect. Synthetic data only.
Never run this against a prospect's database during a sales call.

## Before the call

- Local PostgreSQL 16 running; `TENENTIS_DEMO_DATABASE_ADMIN_URL` exported
  (see `docs/quickstart.md`, Path A). Do a dry run: `pnpm demo:isolation` exits 0.
- Have a second database ready for the negative control (step 4), or skip it.
- Terminal font large; editor open on `src/db/tenant-transaction.ts` and
  `db/migrations/0003_example_contacts_module.sql`.

## 1. Frame the problem (1 min)

"Most cross-tenant leaks aren't hacks. They're a new endpoint, job or AI
feature that forgets the tenant filter, or an RLS setup that the app quietly
bypasses because it connects as the table owner. I'll show what we test and
how it behaves when it's right, and when it's broken."

## 2. Run the evidence (3 min)

```bash
pnpm demo:isolation
```

Walk the output top to bottom; for each line say what an attacker or a buggy
code path tried, and what stopped it:
- Own-tenant reads, then cross-tenant route/read/update/delete/insert.
- Header spoofing: `X-Tenant-Id` is never read; the route id is only a selector.
- Missing and malformed context: zero rows, rejected writes, an error instead of a match.
- Revoked membership: works, revoke, 403 on the next request.
- Pool: one shared connection alternating tenants; then a deliberately
  poisoned connection is detected and destroyed.
- Roles: the app role can't disable RLS, turn row security off, or switch roles.

## 3. Show the mechanism (3 min)

- `withTenantTransaction`: `BEGIN`, leak check, `set_config(..., true)`, work, `COMMIT`/`ROLLBACK`, destroy on doubt.
- The migration: `tenant_id` default from context, composite primary and
  foreign keys, `apply_tenant_isolation` (ENABLE + FORCE + policy with `WITH CHECK`).
- The authz role: membership lookups can't be done with the runtime role.

## 4. Negative control (2 min, optional but persuasive)

On a scratch database, as superuser: `ALTER TABLE tenentis.contacts DISABLE
ROW LEVEL SECURITY;` then run the demo against it with the three role URLs.
Observed result on 2026-12-17: 3/13 properties held, exit code 1. Message:
"The tests are not decoration; they fail loudly when the database layer is wrong."

## 5. Bridge to their system (1 min)

"In your codebase, the same kind of tests would target your tables and your
pooler. The first step is a 2-3 day check on staging. What would you need to
see before letting someone look at your schema?"

Then stop talking and take notes.

## What not to say

- "Secure", "audited", "certified", "production-ready", "guaranteed".
- Customer counts or results that don't exist.
- That Tenentis replaces their auth provider (it doesn't).
