-- 0008: indexes that measurements asked for (docs/v020/PERFORMANCE.md).
--
-- Building an index blocks writes to the table while it runs. With millions of
-- contacts, build the first two by hand with CREATE INDEX CONCURRENTLY IF NOT
-- EXISTS under the same names before this migration, which then skips them.

-- Lists by date.
CREATE INDEX IF NOT EXISTS contacts_tenant_created_idx ON tenentis.contacts (tenant_id, created_at, id);
-- Filter by address.
CREATE INDEX IF NOT EXISTS contacts_tenant_email_idx ON tenentis.contacts (tenant_id, email) WHERE email IS NOT NULL;

-- No query of tenentis_app could ever use this index. With row-level security,
-- PostgreSQL evaluates an operator that is not "leakproof" only after the policy,
-- and jsonb's @> is not. The index only made every write slower.
DROP INDEX tenentis.contacts_custom_fields_idx;
