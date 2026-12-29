-- 0004: lets a tenant transaction confirm that its own subject is still active.
--
-- The application checks membership, tenant and subject again as the first step
-- of every tenant transaction. It could already read its own tenant and
-- memberships. This adds the subject: two columns of exactly one row, the
-- subject of the transaction context. It still cannot read any other identity,
-- nor the issuer, external id or name of its own.
GRANT SELECT (id, status) ON tenentis.subjects TO tenentis_app;

CREATE POLICY app_own_subject ON tenentis.subjects FOR SELECT TO tenentis_app
  USING (id = tenentis.current_subject_id());
