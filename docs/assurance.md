# Isolation assurance

Tools that test tenant isolation and write down exactly what was tested. They
show that the listed scenarios held on the listed tables, roles and connection
paths. They do not prove that no other path exists.

```bash
set -a; . ./.env; set +a
docker compose up -d --wait postgres-test
pnpm assurance gate --out assurance-evidence
```

`gate` creates a database on a **local throwaway server**, applies the
migrations, attacks two synthetic tenants, and drops the database. Like the
other gates it resets the `tenentis_*` role passwords on that server.

## Commands

| Command | Does | Needs |
|---|---|---|
| `gate` | everything below, on a disposable database | `TENENTIS_ASSURANCE_ADMIN_URL`; optional `TENENTIS_ASSURANCE_POOLER_URL`; `--benchmark` adds timings |
| `analyze` | policy analysis of an existing database; reads catalogs only, in a read-only transaction | `TENENTIS_ASSURANCE_DATABASE_URL` |
| `attack` | attack scenarios on an existing local database with synthetic data; every attack is rolled back | `TENENTIS_ASSURANCE_RUNTIME_URL`, `--tenant-a`, `--tenant-b`, `--synthetic-data`; optional `TENENTIS_ASSURANCE_OWNER_URL` |
| `snapshot` | catalog snapshot as JSON | `TENENTIS_ASSURANCE_DATABASE_URL` |
| `compare <before> <after>` | guarantees lost between two snapshots | nothing |
| `source` | source audit | nothing |

`--format text|json|markdown` chooses the output. `--out <folder>` writes
`evidence.json` and `evidence.md`. `--config <file>` replaces
`assurance.config.json`.

| Exit code | Meaning | In a pipeline |
|---|---|---|
| 0 | every check that ran held, and nothing required was skipped | pass |
| 1 | a scenario was violated, or a finding reached `failOn` | fail |
| 2 | the run itself failed (configuration, connection) | fail |
| 3 | incomplete: something was inconclusive or had nothing to test | fail |

## Modules

| Module | Source | Answers |
|---|---|---|
| RLS Policy Analyzer | `policy-analyzer.ts`, `expression.ts` | Which tables, policies, roles, keys and views let a role leave its tenant? |
| Cross-Tenant Attack Simulator | `attack-simulator.ts` | Do real statements by the runtime role cross the boundary? |
| Connection Pool Validator | `pool-validator.ts` | Does context survive on a reused connection, direct or pooled? |
| Tenant Context Auditor | `source-auditor.ts`, `context-auditor.ts` | Does any code path skip the tenant transaction, and do API, async and job paths keep their tenant? |
| Migration Guard | `migration-guard.ts` | Which migration removed or weakened a guarantee? |
| Evidence Generator | `report.ts` | What was tested, where, when, with which result and limits? |
| Grant Audit | `grants.ts` | Can a role create objects, reach new tables by default, or start with a preset tenant? |
| Access Auditor | `access-auditor.ts` | Does every route refuse strangers and lower roles? Does an unsafe production setting stop the start? |
| Audit Coverage | `audit-coverage.ts` | Does every write also write an audit event? Do the tests of fixed defects still exist? |
| Controls | `controls.ts` | One line per control |
| Isolation Benchmark | `benchmark.ts` | What does the tenant transaction cost on this machine? |
| Isolation CI Gate | `gate.ts` | Should this pipeline fail? |

### Controls

| Result | Meaning |
|---|---|
| PASS | something was inspected and nothing was wrong; the line says how much was inspected |
| FAIL | a finding of medium or above that nobody accepted, or an attack that worked |
| INCOMPLETE | nothing was inspected, or a check gave no answer |
| NOT APPLICABLE | there is nothing of the kind, or it was not part of the setup; the line says which |

A FAIL makes the run fail, also for a medium finding below `failOn`. An
INCOMPLETE makes it end with exit code 3. `analyze` reports the controls that
the catalog can answer and none of the others. See
[ASSURANCE_EXPANSION](v020/ASSURANCE_EXPANSION.md) for each control and its limits.

### Severity

Every finding names the object, the evidence from the catalog, and a fix.

| Severity | Rule of thumb |
|---|---|
| critical | the runtime role can cross tenants now |
| high | a guarantee is missing and one ordinary mistake crosses tenants |
| medium | a second layer is missing, or access is not declared |
| low | a small information leak or a weak default |
| info | intended access, listed so that it stays visible |

The analyzer proves only one shape: tenant key equals the configured context
expression, joined with `AND`. Any other condition is "unproven" and needs a
person. That gives false alarms on unusual but correct policies, on purpose.

## Configuration

`assurance.config.json` declares the tenant column, the runtime roles, roles
that may see several tenants, tables that hold no tenant data, and source files
that may use the database directly. Each exception needs a reason, which the
report prints. Unknown keys stop the run.
A table declared global is still reported when a runtime role can read it
(medium) or change it (high), because every tenant shares its rows.

More keys: `ownRowTables` names global tables of which a runtime role may read
its caller's own row, with the condition its policies must have. The analyzer
checks the policies and does not trust the entry. `audit` names the audit table and
the writes that need no event. `erasure` names the role that erases tenants and
the tables that stay. `regressionTests` maps each fixed defect to its test.

To accept a finding, copy its exact id from the report:

```json
"accepted": [
  { "id": "unique-across-tenants:tenentis.tenants:tenants_slug_key",
    "reason": "Slugs are public and globally unique.", "expires": "2027-06-30" }
]
```

After the expiry date it counts again. `migrationsReviewedThrough` makes the
migration guard skip migrations up to that version; leave it `null` to compare
all of them.

## Another schema

The analyzer, the attack simulator, `snapshot` and `compare` read everything
from the configuration, so they work on schemas that are not Tenentis
(`tests/assurance/other-schema.test.ts` uses bigint keys and quoted names).
`gate`, the pool validator and the runtime half of the context auditor test the
Tenentis transaction code and need this repository. Schemas that keep the
tenant somewhere other than a PostgreSQL setting are not supported.

**On a customer's system:** use `analyze` or `snapshot`, which only read
catalogs, and only with written authorization. Run `attack` on a restored
schema with synthetic rows on a local server. It refuses remote hosts.

## Background jobs

`src/jobs/tenant-job.ts` carries tenant context across any queue:

```ts
const message = sealTenantJob(key, ctx, { type: 'export', payload: { format: 'csv' } });
// on the worker
const runner = new TenantJobRunner({ keys: [key], authorizer, appPool, handlers });
await runner.run(message);
```

Only an authorized context can be sealed. The worker checks the signature, the
expiry, the membership and the permission before the handler gets a
`TenantScope`. The payload is signed but **not encrypted**, and a valid message
can run twice, so handlers must be idempotent (`jobId` is stable). The key
needs at least 32 bytes; during rotation list the old one second.

## Limits

- Arbitrary SQL as the runtime role can choose any tenant.
- The attack simulator reports a table without rows for both tenants as not
  tested. New tables need rows in `src/assurance/disposable.ts`.
- The migration guard sees lost guarantees, not data changed by a migration.
- The source audit reads TypeScript. It follows renamed imports, but not a
  function copied into a variable first. It does not follow `any`, and does not see
  SQL sent by libraries or other languages.
- Callable `SECURITY DEFINER` functions are reported; their bodies are not analyzed.
- Rewrite rules (`CREATE RULE`) on tables are not analyzed.
- The local-host check cannot recognize a tunnel to a remote server.
- Outcome digests show whether two runs had the same result. They are not
  signatures and do not stop someone from editing a report.

Threats and their checks: [architecture/threat-model.md](architecture/threat-model.md).
What each test covers: [isolation-test-matrix.md](isolation-test-matrix.md).
