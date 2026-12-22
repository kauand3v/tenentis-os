# Pricing hypotheses

Date: 2026-12-17. **These are hypotheses for interviews, not prices.** Every
number below is either an anchor taken from a cited source or an explicitly
labeled assumption. No final price is set here.

## Anchors found (facts, see `market-research.md`)

| Anchor | Price | What it tells us |
|---|---|---|
| WorkOS SSO | $125 per connection per month (1-15) | B2B SaaS teams already pay monthly for "enterprise readiness" |
| Clerk Organizations Enhanced | $100/month ($85 annual) | Same: organization features are a paid line item |
| Nile Scale | $350/month | Managed multi-tenant Postgres price point |
| MakerKit | $226.85-$421.85 one-time | Ceiling for a self-serve code template |
| supastarter | $299-$1,499 one-time (Agency tier highest) | Agencies pay more for reuse rights |

Missing anchors: Brazilian rates for security reviews/pentests and senior
backend freelance hours (pages either gave no figures or failed to load). This
is the biggest pricing gap and must be filled from interviews and 3-5 public
proposals in marketplaces.

## Assumptions used

- A1. A senior backend specialist in Brazil prices fixed-scope work in the
  range of roughly BRL 150-300/hour equivalent. **Unverified assumption.**
- A2. The pilot takes 40-70 hours of focused work for the defined scope.
  **Estimate**, to be corrected after the first pilot.
- A3. USD buyers (outside Brazil) accept 2-3x BRL-equivalent prices for the same
  scope. **Assumption.**
- A4. FX: not fixed; quote each currency separately, do not convert automatically.

## Hypotheses to test

| Offer | BRL hypothesis | USD hypothesis | Basis |
|---|---|---|---|
| Isolation Check (2-3 days, no code) | BRL 3,000-6,000 | USD 900-1,800 | A1 x ~20 h |
| Tenant Isolation Pilot (≈2 weeks, 10 tables) | BRL 12,000-25,000 | USD 3,500-7,500 | A1 x A2; below a typical external review + implementation bundle (unverified) |
| Extra tables beyond 10 | BRL 600-1,200 per table | USD 180-360 per table | A1 x 4 h |
| Isolation gate maintenance (monthly) | BRL 1,500-3,000/month | USD 400-900/month | Between Clerk Enhanced and WorkOS per-connection anchors |
| Future harness source license (agencies) | n/a yet | USD 500-1,500 one-time | supastarter Agency anchor |

## How to test price without committing

- In interviews, ask what they paid for the last security-related service or
  external review, and what budget the trigger event comes with (questions in
  `customer-interview-guide.md`).
- Present scope first, then a single price within the range; note reaction.
- Never discount the first pilot to zero. If needed, trade price for a
  written, named case study and a reference call (written consent required).
- Record every quote and response in a simple log to replace assumptions A1-A3.
