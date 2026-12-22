# First paid pilot: plan

Smallest credible paid engagement: the **Isolation Check** (2-3 days, no code
changes, staging only), with the full **Tenant Isolation Pilot** as the
continuation. See `commercial-offer.md` for scope and `pricing-hypotheses.md`
for price ranges (hypotheses).

## What must exist before offering it

| Item | Status | Owner action |
|---|---|---|
| Live demo with evidence and a negative control | Done (`pnpm demo:isolation`) | Rehearse twice |
| Assessment checklist (what is inspected) | Below | Review |
| Proposal template (1 page, PT-BR + EN) | Not done | Write from `commercial-offer.md` |
| Simple service agreement: scope, price, confidentiality, no production data, IP of delivered code to the customer, liability cap | Not done | **Lawyer review recommended** |
| Decision on Tenentis license (at least: what the customer may reuse) | Done: proprietary, All Rights Reserved; reuse rights go in the customer agreement (`docs/licensing.md`) | Customer agreement still needs legal review |
| Invoice capability in BRL (and USD if needed) | Unknown | Owner (K3V Labs entity/MEI/etc.) |
| Synthetic-data-only and access policy text | In offer | Include in agreement |

## Isolation Check: assessment checklist

1. Which database role the app uses; `rolsuper`, `rolbypassrls`, ownership of tenant tables.
2. Tables with tenant data: tenant column present, NOT NULL, indexed; RLS ENABLE/FORCE; policies `USING` + `WITH CHECK`; policies bound to the right role.
3. Foreign keys between tenant tables: composite or single-column (cross-tenant reference risk).
4. How tenant context is set: session `SET` vs transaction-local; pooler type and mode; what happens on error/rollback.
5. Where tenant identity comes from: header/body/query vs verified membership.
6. Paths outside the main API: jobs, cron, webhooks, reporting, admin, AI/MCP tools, data exports.
7. Supabase-specific: `anon`/`authenticated` grants, `service_role` use in servers, `SECURITY DEFINER` functions.
8. Probes on staging with synthetic tenants: cross-tenant read/update/delete/insert, missing context, malformed context, revoked membership, pooled-connection reuse.
9. Report: finding, evidence, severity, fix, effort estimate.

## Timeline (Isolation Check)

- Day 0: 30-min kickoff, access to staging + repo branch, confirm tables.
- Day 1: static review (roles, schema, context code).
- Day 2: probes on staging; draft findings.
- Day 3: report + 45-min readout; offer the Pilot with a fixed quote based on findings.

## Success criteria for K3V (not for the customer)

- Paid invoice.
- Delivered within 3 working days of access.
- Reusable harness improved (e.g. a generic table-list probe) without
  customer-specific code entering Tenentis.
- Written permission (or not) to cite them anonymously.
- Actual hours logged, to replace pricing assumption A2.
