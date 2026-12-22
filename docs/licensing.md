# Licensing

## Decision

**Tenentis OS is proprietary: All Rights Reserved.** The notice is in
[`LICENSE`](../LICENSE) and `package.json` declares `"license": "UNLICENSED"`.
No open-source or source-available license (MIT, Apache-2.0, AGPL, BSL, FSL or
other) has been adopted.

What this means in practice:

- The repository may be publicly visible, but visibility grants no right to
  use, copy, modify, distribute or host the code. Any use beyond viewing needs a
  written agreement with the copyright holder.
- **External contributions are not accepted** until a contribution and
  intellectual-property policy (for example a CLA or copyright assignment) is
  defined. See [`CONTRIBUTING.md`](../CONTRIBUTING.md).
- Third-party dependencies keep their own licenses: `pg` (MIT), TypeScript
  (Apache-2.0), Vitest and `@types/*` (MIT). None restricts this choice.

## First B2B pilot: customer agreement required

The first paid pilot must not start on the basis of this repository alone. It
requires a written customer agreement that defines at least:

1. **Ownership of delivered code**: which deliverables (customer-specific
   modules, configuration, integrations) belong to the customer, and that the
   Tenentis core and reusable components remain the copyright holder's.
2. **The customer's rights to Tenentis components**: a license to use (and, if
   agreed, modify) the core for the customer's own product, its scope
   (internal use, production use, hosting, number of products), duration, and
   whether it survives the end of the engagement.
3. **The copyright holder's right to reuse** generic improvements made during
   the pilot in the Tenentis core.
4. Confidentiality, warranty and liability limits, and the handling of the
   customer's data (Tenentis development and tests use synthetic data only).

> **Legal review required.** The customer agreement and the licensing terms
> above, and the proprietary notice in `LICENSE`, have not been reviewed by a
> lawyer. They must be reviewed by qualified counsel, in the relevant
> jurisdictions, before the first pilot agreement is signed. This document is
> not legal advice.

## When to revisit

Revisit the licensing model after **2 to 3 paid pilots**, when there is evidence
of how customers use the core. Options to evaluate then:

| Option | Lets others | Fits if |
|---|---|---|
| Stay proprietary, license per customer | what each agreement grants | revenue comes from licensing the core |
| Source-available (e.g. Business Source License 1.1, Functional Source License) | read and self-host with restrictions (typically no competing service), converting to an open license after a set period | visibility and self-hosting help sales, without enabling direct competitors |
| AGPL-3.0, often with a commercial license (dual licensing) | use and modify, publishing source of modified versions, including network use | open source adoption with protection against closed SaaS forks |
| MIT or Apache-2.0 | anything, keeping the notice (Apache adds a patent grant) | adoption matters more than control; revenue from services |

Questions to answer at that point: is the core itself sold, or services around
it; should others be allowed to host it as a service; will outside
contributions be accepted (needs the contribution policy first); what did pilot
customers need contractually.
