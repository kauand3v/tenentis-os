-- 0003: example module "contacts".
--
-- A deliberately small tenant-scoped resource that demonstrates how a module
-- integrates with the foundation. It is NOT a CRM.
--
-- Patterns every module table must follow:
--   * tenant_id uuid NOT NULL, defaulting to the transaction's tenant context;
--   * composite primary key (tenant_id, id);
--   * child tables reference parents through (tenant_id, parent_id) so a row can
--     never point at another tenant's record (FK checks ignore RLS, so a
--     single-column FK would allow cross-tenant references);
--   * tenentis.apply_tenant_isolation() for ENABLE + FORCE RLS and the policy;
--   * grants to tenentis_app only, never to PUBLIC.

CREATE TABLE tenentis.contacts (
  tenant_id      uuid NOT NULL DEFAULT tenentis.current_tenant_id()
                 REFERENCES tenentis.tenants (id) ON DELETE RESTRICT,
  id             uuid NOT NULL DEFAULT gen_random_uuid(),
  display_name   text NOT NULL CHECK (char_length(display_name) BETWEEN 1 AND 200),
  email          text CHECK (char_length(email) <= 320),
  custom_fields  jsonb NOT NULL DEFAULT '{}'::jsonb
                 CHECK (tenentis.jsonb_is_flat_object(custom_fields)
                        AND octet_length(custom_fields::text) <= 16384),
  created_by     uuid NOT NULL DEFAULT tenentis.current_subject_id()
                 REFERENCES tenentis.subjects (id) ON DELETE RESTRICT,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id)
);

CREATE INDEX contacts_tenant_name_idx ON tenentis.contacts (tenant_id, display_name);
-- Containment queries (custom_fields @> '{"key": value}') use this index.
CREATE INDEX contacts_custom_fields_idx ON tenentis.contacts USING gin (custom_fields jsonb_path_ops);

CREATE TRIGGER contacts_touch BEFORE UPDATE ON tenentis.contacts
  FOR EACH ROW EXECUTE FUNCTION tenentis.touch_updated_at();

CREATE TABLE tenentis.contact_notes (
  tenant_id   uuid NOT NULL DEFAULT tenentis.current_tenant_id(),
  id          uuid NOT NULL DEFAULT gen_random_uuid(),
  contact_id  uuid NOT NULL,
  body        text NOT NULL CHECK (char_length(body) BETWEEN 1 AND 10000),
  created_by  uuid NOT NULL DEFAULT tenentis.current_subject_id()
              REFERENCES tenentis.subjects (id) ON DELETE RESTRICT,
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, contact_id)
    REFERENCES tenentis.contacts (tenant_id, id) ON DELETE CASCADE
);

CREATE INDEX contact_notes_contact_idx ON tenentis.contact_notes (tenant_id, contact_id);

GRANT SELECT, INSERT, UPDATE, DELETE ON tenentis.contacts, tenentis.contact_notes TO tenentis_app;

SELECT tenentis.apply_tenant_isolation('tenentis.contacts');
SELECT tenentis.apply_tenant_isolation('tenentis.contact_notes');
