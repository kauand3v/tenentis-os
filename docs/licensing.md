# Licensing decision (pending)

**No license has been chosen.** The repository is public on GitHub, but without
a `LICENSE` file nobody has permission to use, copy, modify or distribute the
code beyond what GitHub's terms allow (viewing and forking on GitHub). This page
lays out the options so the owner can decide. It is not legal advice.

## Facts that affect the choice

- The code is original to this repository. The only runtime dependency is
  `pg` (MIT). Dev dependencies: TypeScript (Apache-2.0), Vitest (MIT),
  `@types/*` (MIT). None of them restrict the choice.
- `docs/commercial/` explores selling the foundation (pilot, paid offer).
- External contributions, if accepted, need a clear inbound license (often the
  same license, or a contributor agreement) so the owner can relicense later.

## Options

| Option | Lets others | Fits if |
|---|---|---|
| All rights reserved (no license, or an explicit proprietary notice) | view only | the code is sold or licensed privately; public visibility is for evaluation |
| MIT | do anything, keep the notice | adoption matters more than control; revenue comes from services |
| Apache-2.0 | same as MIT, plus an explicit patent grant and patent-retaliation clause | the same as MIT, with companies as the main users |
| AGPL-3.0 | use and modify, but must publish source of modified versions, including when offered over a network | you want open source but to stop closed SaaS forks; often paired with a commercial license (dual licensing) |
| Source-available (e.g. Business Source License 1.1, Functional Source License) | read and use with restrictions (typically no competing service), converting to an open license after a set period | you want visibility and self-hosting without enabling direct competitors |

## Questions to answer

1. Will the code itself be sold, or services around it?
2. Should competitors be allowed to offer it as a hosted service?
3. Will outside contributions be accepted?
4. Does a buyer or pilot customer need specific terms?

After deciding, add `LICENSE` at the root, set `"license"` in `package.json`,
and update the README badge and License section.
