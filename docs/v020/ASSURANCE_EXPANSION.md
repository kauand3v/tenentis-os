# Assurance expansion

`pnpm assurance gate` now ends with a list of 18 controls, each PASS, FAIL, INCOMPLETE or NOT
APPLICABLE. How to run it: [assurance](../assurance.md).

| Control | Fails when | New in 0.2 |
|---|---|---|
| `rls-forced` | RLS or FORCE is missing on a tenant table, or a runtime role owns one | |
| `policies-bound` | a policy is open, or cannot be proven to tie rows to the tenant | |
| `tables-classified` | a table is neither tenant data nor declared global, or a runtime role reaches a global one | |
| `role-privileges` | a role skips policies, can become another role, has undeclared access, or starts with a preset tenant | preset settings |
| `dangerous-grants` | TRUNCATE, TRIGGER or PUBLIC on tables; CREATE on a schema or the database; default privileges | all but the table grants |
| `references` | a foreign key can point into another tenant | |
| `views-and-functions` | a view or function runs with its owner's rights | |
| `erasure` | the erasure role cannot delete from a tenant table | yes |
| `migrations` | a migration takes a guarantee away, even for a moment | |
| `tenant-transaction` | code reaches the database outside a tenant transaction | |
| `audit-coverage` | a function changes a table and no audit event is written | yes |
| `regression-tests` | the test of a fixed defect is gone or skipped | yes |
| `attacks` | one of the SQL attacks works | |
| `connection-reuse`, `connection-reuse-pooler` | something survives on a reused connection | |
| `context` | a request, parallel work or a job loses its tenant | |
| `route-access` | a route answers without credentials, to a stranger or to a lower role | yes |
| `production-config` | the server would start with an unsafe production setting | yes |

## It must not pass because it looked at nothing

- Every PASS needs something that was inspected, and the line prints the number.
- An exception inside a check gives INCOMPLETE, and so does an attempt without an answer.
- `route-access` also calls each route with the required role. If nobody gets in, the
  refusals prove nothing and the control is INCOMPLETE. `production-config` does the same
  with safe settings.
- The connection pooler is NOT APPLICABLE when none was given. The line says that this means
  nothing for a pooler. CI runs the gate with PgBouncer as well.
- INCOMPLETE ends with exit code 3, never 0.

## Tests of the tooling

`tests/assurance/controls.test.ts` breaks ten things on real PostgreSQL, one at a time, and
expects exactly the matching control to fail. It checks empty inputs, a start-up check that
forgets rules, one that refuses everything, routes that let a low role in, and source files with
missing audit events and skipped tests. One test compares the list of analyzer rules with the
controls, so a new rule cannot be left out. The older tests of analyzer, attacks and
migration guard remain.

## Result for this version

The gate runs 240 attempts and all held (PostgreSQL 14 to 18, see
[RELEASE_READINESS](RELEASE_READINESS.md)). No blocking finding.

Five high findings of the migration guard on 0005 are **accepted**, with reasons and an end date, in
`assurance.config.json`: the new members role got access to four tables, and the
function that guards tenant states was rewritten. They were accepted by the author of the
change. **Somebody else should review them**, then raise `migrationsReviewedThrough` to 0008 and
remove the entries.

## Limits

- `audit-coverage` reads code. It does not see a condition that skips the event, a table
  name built at run time, or a write inside a database function.
- `regression-tests` shows that a test exists and is not skipped, not that it passes. The
  test run shows that.
- `route-access` covers routes in the route table with fixed bodies. The rules inside a
  handler, such as "nobody removes the last owner", have tests of their own.
- `production-config` covers 12 settings, not every possible one.
- The gate inspects a database it built itself. For an existing one use `analyze`.
