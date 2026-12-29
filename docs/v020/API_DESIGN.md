# API design

The HTTP API is a thin layer over transport-neutral modules. Reference: [api.md](../api.md)
and [openapi.json](../openapi.json).

## Decisions

| Topic | Decision | Why |
|---|---|---|
| Versioning | `/v1` in the path. Within it only additions: new routes, optional parameters, new response properties. Anything else is `/v2` | Clients must ignore properties they do not know |
| Errors | `{ error, message, issues? }` with a stable `error` code | Clients decide by code; messages may change |
| Lists | Pages by position, with an opaque cursor | Cost does not grow with depth, and concurrent changes cause neither duplicates nor gaps |
| Total counts | None | Counting is as expensive as reading everything |
| Sorting and filtering | A fixed list per route | Each one needs an index and a test. A general query language would let callers choose expensive queries |
| Repeated writes | `Idempotency-Key`, stored in the same transaction as the change | See below |
| Validation | By the handlers, which report every problem at once | The schemas in the document describe; they do not enforce |
| Names | Request bodies in camelCase, stored records in snake_case | Inherited from 0.1.0. Not consistent, and kept for compatibility. A candidate for `/v2` |

## Idempotency keys

The key, a hash of the request and the answer are written in the transaction of the
change. After a cut-off `COMMIT` either both exist or neither, so a repetition is
always answered correctly. That closes B11 of the audit.

- Two requests with the same key at the same time: the second waits and gets the
  first one's answer.
- A failed request stores nothing. Repeating it runs it again.
- A key belongs to one person in one tenant. Access is checked before the stored
  answer is returned.
- The same key with another request is refused with `409`.
- An operation without support refuses the header instead of ignoring it. Invitations
  have none because the answer holds a secret that must not be stored.

Answers are kept for 24 hours and removed when the same tenant next uses a key. They
can contain personal data of a record that was deleted meanwhile. Erasing the tenant
removes them.

## Cursors

A cursor names the last row of a page and the order. It is not signed. Changing one
only moves the caller's own position: its values are bind parameters, and row-level
security limits what the query can see. It can contain the value of the sort column,
such as a contact's name, and therefore appears in proxy logs with the URL.

## OpenAPI

The document is generated from the route table that the server uses.
`tests/unit/client-openapi.test.ts` fails when the committed file is out of date.
`tests/integration/api-contract.test.ts` calls every route and compares status and body
with the description, where an undescribed or missing property is an error.

## Not done

- No conditional updates (`ETag`, `If-Match`). The last write wins.
- No bulk endpoints except the contact import, no field selection, no webhooks.
- No CORS headers. Browsers on another origin need a proxy that adds them.
