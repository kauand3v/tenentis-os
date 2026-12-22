# Commercial offer

Date: 2026-12-17. Status: **recommendation for the owner's review. Not a
commitment, not a published offer, no final prices.**

## Business models compared

| Model | Time to first sale | Acquisition difficulty | Maintenance cost | Scalability | Custom work | Verdict |
|---|---|---|---|---|---|---|
| A. Paid developer product (template/kit) | Slow: needs docs, license, distribution, audience | High: competes with free RLS guides and $200-$1,500 kits with large audiences | Medium-high (versions, support, compatibility) | High once it sells | Low | Not first |
| B. B2B implementation pilot | Fast: one conversation, one founder decides | Medium: needs trust, solved by the live demo | Low per engagement | Low by itself | High unless tightly scoped | **First, if fixed-scope** |
| C. Commercial license | Slow: needs adopters who build *on* Tenentis | High | Medium | High | Low | Later, for agencies |
| D. Hybrid (reusable core + bounded services) | Fast via B, compounding via A/C | Medium | Medium | Medium-high | Bounded by scope | **Direction** |

Recommendation: **D, entered through B**. Sell a fixed-scope, fixed-price
engagement whose delivery reuses the same Tenentis harness every time. Each
engagement improves the harness; after 2-3 pilots, the harness plus
documentation becomes the licensable product (A/C) for agencies.

## The offer: Tenant Isolation Pilot (Piloto de Isolamento de Tenants)

**Target buyer.** Founder/CTO of a B2B SaaS (2-15 engineers) on Node.js/TypeScript
and a shared PostgreSQL database, with business customers and a trigger (see
`ideal-customer-profile.md`).

**Problem.** They cannot be sure, and cannot show, that one customer can never
read or change another customer's data, especially across new code paths,
pooled connections and background jobs.

**Specific outcome.** In about two weeks: a written assessment of their tenant
isolation, a set of adversarial cross-tenant tests running in their CI against
real PostgreSQL, the critical gaps fixed for an agreed set of tables, and a
short evidence document they can share with their own customers.

**What the customer receives.**
1. Isolation assessment report (PT-BR or EN): role/ownership/`BYPASSRLS` review,
   RLS coverage per table, context handling with their pooler, FK cross-tenant
   paths, endpoints and jobs that bypass the tenant boundary. Each finding
   with severity and a fix.
2. Cross-tenant test suite in their repository (adapted from the Tenentis
   harness), wired into their CI, for up to **10 tenant-scoped tables** and up
   to **15 endpoints**.
3. Hardening for the agreed tables: least-privilege runtime role, ENABLE +
   FORCE RLS policies with `WITH CHECK`, transaction-local context helper for
   their driver/ORM, composite FKs where needed, delivered as forward-only
   migrations and a pull request **they** review and merge.
4. Evidence document: what was tested, how to rerun it, results, known limits.
5. One 60-minute handover call.

**Included.** Up to 10 tables, 15 endpoints, 1 database, 1 repository; up to 2
review rounds on the pull request; fixes for findings classified critical/high
within those tables.

**Excluded.** Rebuilding the application; authentication/SSO implementation;
frontend; infrastructure/deployment; tables and endpoints beyond the scope
(quoted separately); legal/LGPD advice; certification or "audited" claims;
production on-call; data migration of existing rows beyond adding constraints
(quoted separately); penetration testing of non-tenant attack surface.

**Delivery format.** Remote. Read access to a repository branch and a
**non-production** database with synthetic or anonymized data. Work delivered
as a pull request plus documents. No access to production data is required or
accepted.

**Acceptance criteria.**
- The test suite runs in their CI and passes on the delivered branch.
- For each in-scope table: a test proves another tenant cannot read, insert,
  update or delete its rows, and missing context returns no rows/rejects writes.
- The runtime database role has no superuser, `BYPASSRLS` or ownership of
  in-scope tables (verified by a test).
- Every finding in the report has a status: fixed, accepted risk (customer
  decision), or out of scope.

**Customer responsibilities.** A technical contact available ~2 hours per week;
a staging/dev database; CI access; timely review of the PR; decision on
accepted risks; deploying the change to production themselves.

**Technical prerequisites.** PostgreSQL 14+ (Tenentis is tested on 16; earlier
versions are a risk to confirm), Node.js backend (TypeScript preferred), shared
tables with a tenant column (or willingness to add one in scope), ability to
create database roles in non-production.

**Support boundaries.** 30 days of email/async questions about the delivered
work after handover. No SLA. Bugs in the delivered tests or migrations are fixed
at no charge within those 30 days.

**Potential recurring revenue (hypothesis).** (a) Monthly "isolation gate
maintenance": extend tests to new tables/endpoints, quarterly re-run and
updated evidence document; (b) expansion engagements for more tables or
background workers; (c) later, a source license of the harness for agencies.

**Risks and dependencies.**
- The customer's codebase may need structural changes (tenant column missing
  on many tables) that break the fixed scope: mitigated by a paid scoping call
  or a go/no-go after day 2.
- ORM-specific context handling (Prisma, TypeORM, Drizzle) needs adaptation not
  yet built in Tenentis.
- Supabase projects using PostgREST/`anon` keys have a different access path;
  scope must say which path is covered.
- Tenentis is proprietary (All Rights Reserved, see `LICENSE`); the pilot
  contract must define ownership of delivered code and the customer's rights
  to reuse Tenentis components (see `docs/licensing.md`; legal review
  required before signing).
- Single delivery person: schedule risk.
- No liability for incidents outside scope; contract needed (owner + lawyer).

## Smaller entry option (to lower risk for both sides)

**Isolation Check (Diagnóstico de Isolamento).** 2-3 days: assessment report +
a live run of `pnpm demo:isolation`-style probes against their staging database
for up to 5 tables, no code changes. Credited toward the full pilot if they
continue within 30 days. Use it when the buyer hesitates.
