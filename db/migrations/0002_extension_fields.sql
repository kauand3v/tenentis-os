-- 0002: controlled JSONB extension fields.
--
-- Tenants may declare custom fields per entity type. Values live in a
-- `custom_fields jsonb` column on the module table and are validated by the
-- application against these definitions (src/extensions/). The database adds
-- structural guarantees that hold even if application validation is bypassed:
-- flat object, scalar values only, bounded size (see module tables).

CREATE TABLE tenentis.field_definitions (
  tenant_id    uuid NOT NULL DEFAULT tenentis.current_tenant_id()
               REFERENCES tenentis.tenants (id) ON DELETE RESTRICT,
  entity_type  text NOT NULL CHECK (entity_type ~ '^[a-z][a-z0-9_]{0,62}$'),
  field_key    text NOT NULL CHECK (field_key ~ '^[a-z][a-z0-9_]{0,62}$'),
  label        text NOT NULL CHECK (char_length(label) BETWEEN 1 AND 200),
  data_type    text NOT NULL CHECK (data_type IN ('text', 'number', 'boolean', 'date', 'enum')),
  required     boolean NOT NULL DEFAULT false,
  options      jsonb NOT NULL DEFAULT '{}'::jsonb
               CHECK (jsonb_typeof(options) = 'object' AND octet_length(options::text) <= 4096),
  status       text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'deprecated')),
  version      integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, entity_type, field_key)
);

CREATE TRIGGER field_definitions_touch BEFORE UPDATE ON tenentis.field_definitions
  FOR EACH ROW EXECUTE FUNCTION tenentis.touch_updated_at();

-- Definitions are deprecated, never deleted, so stored values stay explainable.
GRANT SELECT, INSERT, UPDATE ON tenentis.field_definitions TO tenentis_app;

SELECT tenentis.apply_tenant_isolation('tenentis.field_definitions');
