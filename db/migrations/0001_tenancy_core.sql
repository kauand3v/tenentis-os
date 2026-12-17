-- 0001: tenancy core: tenant context, tenants, subjects, memberships, audit.
-- Runs as tenentis_migrator (owner). Never run as the application role.

------------------------------------------------------------------------------
-- Trusted context accessors.
--
-- The application sets these ONLY with transaction-local set_config(..., true)
-- inside an explicit transaction (src/db/tenant-transaction.ts). When the
-- setting is absent or empty the accessor returns NULL, which makes every
-- tenant policy evaluate to NULL/false: reads return nothing and writes are
-- rejected (fail closed). A malformed value raises invalid_text_representation.
------------------------------------------------------------------------------
CREATE FUNCTION tenentis.current_tenant_id() RETURNS uuid
  LANGUAGE sql STABLE PARALLEL SAFE
  AS $$ SELECT NULLIF(current_setting('tenentis.tenant_id', true), '')::uuid $$;

CREATE FUNCTION tenentis.current_subject_id() RETURNS uuid
  LANGUAGE sql STABLE PARALLEL SAFE
  AS $$ SELECT NULLIF(current_setting('tenentis.subject_id', true), '')::uuid $$;

-- Rejects nested objects/arrays: tenant-defined data is a flat map of scalars.
CREATE FUNCTION tenentis.jsonb_is_flat_object(doc jsonb) RETURNS boolean
  LANGUAGE sql IMMUTABLE PARALLEL SAFE
  AS $$
    SELECT jsonb_typeof(doc) = 'object'
       AND NOT EXISTS (
         SELECT 1 FROM jsonb_each(doc) AS e
         WHERE jsonb_typeof(e.value) IN ('object', 'array')
       )
  $$;

CREATE FUNCTION tenentis.touch_updated_at() RETURNS trigger
  LANGUAGE plpgsql
  AS $$ BEGIN NEW.updated_at := now(); RETURN NEW; END $$;

GRANT EXECUTE ON FUNCTION tenentis.current_tenant_id() TO tenentis_app, tenentis_authz, tenentis_admin;
GRANT EXECUTE ON FUNCTION tenentis.current_subject_id() TO tenentis_app, tenentis_authz, tenentis_admin;
GRANT EXECUTE ON FUNCTION tenentis.jsonb_is_flat_object(jsonb) TO tenentis_app, tenentis_admin;

------------------------------------------------------------------------------
-- Standard tenant isolation for module tables. Module migrations call this so
-- every tenant-scoped table gets identical ENABLE + FORCE RLS and a policy that
-- binds rows to the transaction's tenant for the application role.
-- Executable only by the migrator.
------------------------------------------------------------------------------
CREATE FUNCTION tenentis.apply_tenant_isolation(target regclass) RETURNS void
  LANGUAGE plpgsql
  AS $$
  BEGIN
    IF NOT EXISTS (
      SELECT 1 FROM pg_attribute
      WHERE attrelid = target AND attname = 'tenant_id' AND NOT attisdropped
        AND atttypid = 'uuid'::regtype AND attnotnull
    ) THEN
      RAISE EXCEPTION '% must have a NOT NULL uuid tenant_id column', target;
    END IF;

    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', target);
    EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', target);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %s AS PERMISSIVE FOR ALL TO tenentis_app '
      'USING (tenant_id = tenentis.current_tenant_id()) '
      'WITH CHECK (tenant_id = tenentis.current_tenant_id())',
      target
    );
  END
  $$;

------------------------------------------------------------------------------
-- Tenants
------------------------------------------------------------------------------
CREATE TABLE tenentis.tenants (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  slug          text NOT NULL UNIQUE
                CHECK (slug ~ '^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$'),
  display_name  text NOT NULL CHECK (char_length(display_name) BETWEEN 1 AND 200),
  status        text NOT NULL DEFAULT 'active'
                CHECK (status IN ('provisioning', 'active', 'suspended', 'archived')),
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);

-- Lifecycle: provisioning -> active|archived; active <-> suspended; any -> archived;
-- archived is terminal. Enforced in the database, not only in application code.
CREATE FUNCTION tenentis.enforce_tenant_lifecycle() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
  BEGIN
    IF NEW.id <> OLD.id THEN
      RAISE EXCEPTION 'tenant id is immutable' USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.status = OLD.status THEN
      RETURN NEW;
    END IF;
    IF (OLD.status, NEW.status) IN (
      ('provisioning', 'active'), ('provisioning', 'archived'),
      ('active', 'suspended'), ('active', 'archived'),
      ('suspended', 'active'), ('suspended', 'archived')
    ) THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'invalid tenant status transition % -> %', OLD.status, NEW.status
      USING ERRCODE = 'check_violation';
  END
  $$;

CREATE TRIGGER tenants_lifecycle BEFORE UPDATE ON tenentis.tenants
  FOR EACH ROW EXECUTE FUNCTION tenentis.enforce_tenant_lifecycle();
CREATE TRIGGER tenants_touch BEFORE UPDATE ON tenentis.tenants
  FOR EACH ROW EXECUTE FUNCTION tenentis.touch_updated_at();

------------------------------------------------------------------------------
-- Subjects: identity-provider-independent identities. (issuer, external_id)
-- comes from an already verified principal (e.g. OIDC iss + sub).
------------------------------------------------------------------------------
CREATE TABLE tenentis.subjects (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  issuer        text NOT NULL CHECK (char_length(issuer) BETWEEN 1 AND 512),
  external_id   text NOT NULL CHECK (char_length(external_id) BETWEEN 1 AND 512),
  display_name  text CHECK (char_length(display_name) <= 200),
  status        text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (issuer, external_id)
);

CREATE TRIGGER subjects_touch BEFORE UPDATE ON tenentis.subjects
  FOR EACH ROW EXECUTE FUNCTION tenentis.touch_updated_at();

------------------------------------------------------------------------------
-- Memberships
------------------------------------------------------------------------------
CREATE TABLE tenentis.memberships (
  tenant_id   uuid NOT NULL REFERENCES tenentis.tenants (id) ON DELETE RESTRICT,
  subject_id  uuid NOT NULL REFERENCES tenentis.subjects (id) ON DELETE RESTRICT,
  role        text NOT NULL CHECK (role IN ('owner', 'admin', 'member', 'viewer')),
  status      text NOT NULL DEFAULT 'active'
              CHECK (status IN ('invited', 'active', 'suspended', 'revoked')),
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, subject_id)
);

CREATE INDEX memberships_subject_idx ON tenentis.memberships (subject_id);
CREATE TRIGGER memberships_touch BEFORE UPDATE ON tenentis.memberships
  FOR EACH ROW EXECUTE FUNCTION tenentis.touch_updated_at();

------------------------------------------------------------------------------
-- Audit events: append-only, written in the same transaction as the change.
------------------------------------------------------------------------------
CREATE TABLE tenentis.audit_events (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id         uuid REFERENCES tenentis.tenants (id) ON DELETE RESTRICT,
  actor_kind        text NOT NULL CHECK (actor_kind IN ('subject', 'platform_admin', 'system')),
  actor_subject_id  uuid REFERENCES tenentis.subjects (id) ON DELETE RESTRICT,
  actor_label       text CHECK (char_length(actor_label) <= 200),
  event_type        text NOT NULL
                    CHECK (event_type ~ '^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$'
                           AND char_length(event_type) <= 120),
  target_type       text CHECK (char_length(target_type) <= 120),
  target_id         text CHECK (char_length(target_id) <= 200),
  data              jsonb NOT NULL DEFAULT '{}'::jsonb
                    CHECK (jsonb_typeof(data) = 'object' AND octet_length(data::text) <= 8192),
  occurred_at       timestamptz NOT NULL DEFAULT now(),
  transaction_id    xid8 NOT NULL DEFAULT pg_current_xact_id(),
  CHECK (actor_kind <> 'subject' OR actor_subject_id IS NOT NULL),
  CHECK (actor_kind <> 'platform_admin' OR actor_label IS NOT NULL)
);

CREATE INDEX audit_events_tenant_time_idx ON tenentis.audit_events (tenant_id, occurred_at);

CREATE FUNCTION tenentis.reject_audit_mutation() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
  BEGIN
    RAISE EXCEPTION 'audit_events is append-only (% rejected)', TG_OP
      USING ERRCODE = 'insufficient_privilege';
  END
  $$;

CREATE TRIGGER audit_events_immutable BEFORE UPDATE OR DELETE ON tenentis.audit_events
  FOR EACH ROW EXECUTE FUNCTION tenentis.reject_audit_mutation();
CREATE TRIGGER audit_events_no_truncate BEFORE TRUNCATE ON tenentis.audit_events
  FOR EACH STATEMENT EXECUTE FUNCTION tenentis.reject_audit_mutation();

------------------------------------------------------------------------------
-- Privileges. Nothing is granted to PUBLIC. No role gets DELETE on core tables:
-- tenants are archived, memberships are revoked, audit is append-only.
------------------------------------------------------------------------------
REVOKE ALL ON ALL TABLES IN SCHEMA tenentis FROM PUBLIC;

GRANT SELECT ON tenentis.tenants, tenentis.subjects, tenentis.memberships TO tenentis_authz;

GRANT SELECT, INSERT, UPDATE ON tenentis.tenants, tenentis.subjects, tenentis.memberships TO tenentis_admin;
GRANT SELECT, INSERT ON tenentis.audit_events TO tenentis_admin;

GRANT SELECT ON tenentis.tenants, tenentis.memberships TO tenentis_app;
GRANT SELECT, INSERT ON tenentis.audit_events TO tenentis_app;

------------------------------------------------------------------------------
-- Row-Level Security. FORCE makes the owner subject to RLS as well; the owner
-- has no policies, so it sees no rows through ordinary DML either.
------------------------------------------------------------------------------
ALTER TABLE tenentis.tenants ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenentis.tenants FORCE ROW LEVEL SECURITY;
ALTER TABLE tenentis.subjects ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenentis.subjects FORCE ROW LEVEL SECURITY;
ALTER TABLE tenentis.memberships ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenentis.memberships FORCE ROW LEVEL SECURITY;
ALTER TABLE tenentis.audit_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenentis.audit_events FORCE ROW LEVEL SECURITY;

-- Application role: only its own tenant, read-only for core tables.
CREATE POLICY app_own_tenant ON tenentis.tenants FOR SELECT TO tenentis_app
  USING (id = tenentis.current_tenant_id());
CREATE POLICY app_own_memberships ON tenentis.memberships FOR SELECT TO tenentis_app
  USING (tenant_id = tenentis.current_tenant_id());
CREATE POLICY app_read_own_audit ON tenentis.audit_events FOR SELECT TO tenentis_app
  USING (tenant_id = tenentis.current_tenant_id());
CREATE POLICY app_append_own_audit ON tenentis.audit_events FOR INSERT TO tenentis_app
  WITH CHECK (
    tenant_id = tenentis.current_tenant_id()
    AND actor_kind = 'subject'
    AND actor_subject_id = tenentis.current_subject_id()
  );

-- Authorization role: resolves memberships before a tenant context exists.
CREATE POLICY authz_read_tenants ON tenentis.tenants FOR SELECT TO tenentis_authz USING (true);
CREATE POLICY authz_read_subjects ON tenentis.subjects FOR SELECT TO tenentis_authz USING (true);
CREATE POLICY authz_read_memberships ON tenentis.memberships FOR SELECT TO tenentis_authz USING (true);

-- Platform admin role: provisioning only. It has no grants on module tables.
CREATE POLICY admin_tenants ON tenentis.tenants FOR ALL TO tenentis_admin USING (true) WITH CHECK (true);
CREATE POLICY admin_subjects ON tenentis.subjects FOR ALL TO tenentis_admin USING (true) WITH CHECK (true);
CREATE POLICY admin_memberships ON tenentis.memberships FOR ALL TO tenentis_admin USING (true) WITH CHECK (true);
CREATE POLICY admin_read_audit ON tenentis.audit_events FOR SELECT TO tenentis_admin USING (true);
CREATE POLICY admin_append_audit ON tenentis.audit_events FOR INSERT TO tenentis_admin
  WITH CHECK (actor_kind = 'platform_admin');
