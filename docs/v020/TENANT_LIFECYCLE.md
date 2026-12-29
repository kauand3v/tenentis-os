# Tenant lifecycle

## States

```
provisioning -> active <-> suspended
      |            |           |
      +------------+-----------+--> archived --(retention)--> erased
```

The database enforces the transitions. `archived` is final. Every state except
`active` refuses all requests and jobs of the tenant.

## Who can do what

| Who | Through | Can |
|---|---|---|
| Operator | `pnpm tenant`, role `tenentis_admin` | Create, activate, suspend, reactivate, archive tenants. Grant and revoke memberships. Disable, enable, anonymize subjects |
| Operator, separate credential | `pnpm tenant erase`, role `tenentis_eraser` | Delete one archived tenant after the retention period |
| Tenant owner or admin | HTTP, role `tenentis_members` | Invite, change roles, revoke members of their own tenant |
| Any member | HTTP | See members, leave |

There is **no super-admin**. No role reads business data across tenants, and an
operator cannot act as a tenant user. `tenentis_admin` can grant a membership, which
gives access; that is recorded in the tenant's audit trail under the operator's
name, where the tenant sees it.

Operator names come from `--actor`. They are a statement, not a proven identity:
anyone with the admin credential can type any name. Protect the credential.

## Rules inside a tenant

Enforced by triggers for the role `tenentis_members`, whatever the application does:

- Only owners change owners or make someone an owner. Admins manage the rest.
- The last active owner cannot be demoted, revoked or leave, also not when two
  owners leave at the same moment.
- Nobody is added directly. Joining takes an invitation, which cannot create an owner.
- An invitation token is shown once. Only its SHA-256 is stored. It works once, for
  at most 30 days, and whoever holds it can use it, so send it over a private channel.
  Nothing here sends e-mail.

## When does a change take effect

Access is read from the database, never from the token.

| Moment of the change | Effect on a request |
|---|---|
| Before it is authorized | Refused |
| While its body is arriving | Refused after the body |
| Before the first statement of its transaction | Refused |
| After that | This one transaction finishes. The next one is refused |

So revocation holds for every transaction that starts after it was committed. There
is no cache. Authorization must therefore read from the primary, not from a replica.
A disabled subject loses access in every tenant at once.

## Offboarding

1. `pnpm tenant archive <slug> --confirm <slug> --actor <name>` ends all access and
   starts the retention period.
2. `pnpm tenant erase-plan <id>` shows what an erasure would delete, and from when.
3. `pnpm tenant erase <id> --confirm <slug> --actor <name>` deletes it.

Erasure waits 30 days by default. The database refuses less than 7, also to someone
with the eraser credential and any SQL. It is one transaction: all rows of all tables
with a `tenant_id` are deleted, counted again, and recorded, or nothing changes. A
table the eraser may not empty stops the whole erasure, so a new module cannot be
forgotten.

**What stays:** the tenant's id and dates, with slug and name removed, and its audit
trail, which holds ids, event types and small metadata. The trail is append-only for
every role. Do not put personal data in audit metadata.

**What erasure does not reach:** backups, write-ahead logs, replicas, logs and
exports. They end with their own retention. After a restore, repeat the erasures
made since that backup.

`pnpm tenant anonymize-subject` removes the name and external identity of a person
without memberships. Rows they created keep a random id.

## Not implemented

- Data export for a tenant. Until it exists, an operator has to export by hand
  before the retention ends.
- E-mail delivery, self-service sign-up, transfer of a tenant between owners in one
  step (promote the new owner, then step down).

These periods are technical defaults, not legal advice. Check them against your
contracts and the law that applies (LGPD, GDPR).

## Evidence

`tests/integration/member-management.test.ts` and `tenant-lifecycle.test.ts`,
including raw SQL as each role, concurrent acceptance and concurrent departure of
the last two owners.
