-- 0007: idempotency keys.
--
-- The key is written in the same transaction as the change, so either both
-- exist or neither. A repeated request finds the key and gets the stored
-- answer. Keys belong to one subject in one tenant and are kept for a day.

CREATE TABLE tenentis.idempotency_keys (
  tenant_id     uuid NOT NULL DEFAULT tenentis.current_tenant_id()
                REFERENCES tenentis.tenants (id) ON DELETE RESTRICT,
  subject_id    uuid NOT NULL DEFAULT tenentis.current_subject_id()
                REFERENCES tenentis.subjects (id) ON DELETE RESTRICT,
  key           text NOT NULL CHECK (char_length(key) BETWEEN 8 AND 128),
  request_hash  bytea NOT NULL CHECK (octet_length(request_hash) = 32),
  status        smallint CHECK (status BETWEEN 200 AND 299),
  response      jsonb,
  created_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, subject_id, key)
);
CREATE INDEX idempotency_keys_age_idx ON tenentis.idempotency_keys (tenant_id, created_at);

SELECT tenentis.apply_tenant_isolation('tenentis.idempotency_keys');
GRANT SELECT, INSERT (key, request_hash), UPDATE (status, response), DELETE ON tenentis.idempotency_keys TO tenentis_app;
