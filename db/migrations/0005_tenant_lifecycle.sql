-- 0005: invitations, member management by the tenant itself, and erasure.
--
-- Needs the roles tenentis_members and tenentis_eraser: run the bootstrap of
-- this version before this migration.
--
--   tenentis_members  changes who has access to ONE tenant, the one in the
--                     transaction context. Its rules are enforced by triggers
--                     below, so they hold whatever the application does.
--   tenentis_eraser   deletes the rows of ONE archived tenant, and only after
--                     the waiting period. It cannot read or delete anything of
--                     a tenant that is in use.

GRANT EXECUTE ON FUNCTION tenentis.current_tenant_id(), tenentis.current_subject_id() TO tenentis_members, tenentis_eraser;

------------------------------------------------------------------------------
-- When a tenant was archived and erased.
------------------------------------------------------------------------------
ALTER TABLE tenentis.tenants ADD COLUMN archived_at timestamptz, ADD COLUMN erased_at timestamptz;

CREATE OR REPLACE FUNCTION tenentis.enforce_tenant_lifecycle() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
  BEGIN
    IF NEW.id <> OLD.id THEN
      RAISE EXCEPTION 'tenant id is immutable' USING ERRCODE = 'check_violation';
    END IF;
    IF OLD.erased_at IS NOT NULL THEN
      RAISE EXCEPTION 'an erased tenant cannot change' USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.status = OLD.status THEN
      IF NEW.archived_at IS DISTINCT FROM OLD.archived_at THEN
        RAISE EXCEPTION 'archived_at is set by the lifecycle' USING ERRCODE = 'check_violation';
      END IF;
      RETURN NEW;
    END IF;
    IF (OLD.status, NEW.status) IN (
      ('provisioning', 'active'), ('provisioning', 'archived'),
      ('active', 'suspended'), ('active', 'archived'),
      ('suspended', 'active'), ('suspended', 'archived')
    ) THEN
      NEW.archived_at := CASE WHEN NEW.status = 'archived' THEN now() END;
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'invalid tenant status transition % -> %', OLD.status, NEW.status
      USING ERRCODE = 'check_violation';
  END
  $$;

------------------------------------------------------------------------------
-- Erasure. The waiting period is a floor in the database; the application asks
-- for more by default. Tenants archived before this migration have no
-- archived_at; updated_at is then the latest possible moment.
------------------------------------------------------------------------------
CREATE FUNCTION tenentis.tenant_is_erasable(tenant uuid) RETURNS boolean
  LANGUAGE sql STABLE
  AS $$
    SELECT EXISTS (
      SELECT 1 FROM tenentis.tenants t
       WHERE t.id = tenant AND t.status = 'archived' AND t.erased_at IS NULL
         AND COALESCE(t.archived_at, t.updated_at) <= now() - interval '7 days'
    )
  $$;
GRANT EXECUTE ON FUNCTION tenentis.tenant_is_erasable(uuid) TO tenentis_eraser;

CREATE FUNCTION tenentis.allow_tenant_erasure(target regclass) RETURNS void
  LANGUAGE plpgsql
  AS $$
  BEGIN
    EXECUTE format('GRANT SELECT, DELETE ON %s TO tenentis_eraser', target);
    EXECUTE format(
      'CREATE POLICY tenant_erasure_read ON %s FOR SELECT TO tenentis_eraser '
      'USING (tenant_id = tenentis.current_tenant_id() AND tenentis.tenant_is_erasable(tenant_id))',
      target
    );
    EXECUTE format(
      'CREATE POLICY tenant_erasure ON %s FOR DELETE TO tenentis_eraser '
      'USING (tenant_id = tenentis.current_tenant_id() AND tenentis.tenant_is_erasable(tenant_id))',
      target
    );
  END
  $$;

-- Every module table created from now on is erasable without a further step.
CREATE OR REPLACE FUNCTION tenentis.apply_tenant_isolation(target regclass) RETURNS void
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
    PERFORM tenentis.allow_tenant_erasure(target);
  END
  $$;

SELECT tenentis.allow_tenant_erasure(t) FROM unnest(ARRAY[
  'tenentis.memberships', 'tenentis.field_definitions', 'tenentis.contacts', 'tenentis.contact_notes'
]::regclass[]) AS t;

-- Constant statements in the application, identifiers quoted by the server.
CREATE FUNCTION tenentis.count_tenant_rows(target regclass) RETURNS bigint
  LANGUAGE plpgsql STABLE
  AS $$
  DECLARE n bigint;
  BEGIN
    EXECUTE format('SELECT count(*) FROM %s WHERE tenant_id = tenentis.current_tenant_id()', target) INTO n;
    RETURN n;
  END
  $$;
CREATE FUNCTION tenentis.delete_tenant_rows(target regclass) RETURNS bigint
  LANGUAGE plpgsql
  AS $$
  DECLARE n bigint;
  BEGIN
    EXECUTE format('DELETE FROM %s WHERE tenant_id = tenentis.current_tenant_id()', target);
    GET DIAGNOSTICS n = ROW_COUNT;
    RETURN n;
  END
  $$;
GRANT EXECUTE ON FUNCTION tenentis.count_tenant_rows(regclass), tenentis.delete_tenant_rows(regclass) TO tenentis_eraser;

-- The tenant row stays as a tombstone, without its name, and so does the audit trail.
GRANT SELECT, UPDATE (slug, display_name, erased_at) ON tenentis.tenants TO tenentis_eraser;
CREATE POLICY eraser_read_tenant ON tenentis.tenants FOR SELECT TO tenentis_eraser
  USING (id = tenentis.current_tenant_id());
CREATE POLICY eraser_mark_tenant ON tenentis.tenants FOR UPDATE TO tenentis_eraser
  USING (id = tenentis.current_tenant_id() AND status = 'archived' AND erased_at IS NULL
         AND COALESCE(archived_at, updated_at) <= now() - interval '7 days')
  WITH CHECK (id = tenentis.current_tenant_id() AND erased_at IS NOT NULL);
GRANT INSERT ON tenentis.audit_events TO tenentis_eraser;
CREATE POLICY eraser_append_audit ON tenentis.audit_events FOR INSERT TO tenentis_eraser
  WITH CHECK (tenant_id = tenentis.current_tenant_id() AND actor_kind = 'platform_admin');

------------------------------------------------------------------------------
-- Invitations. The token is shown once and never stored, only its SHA-256.
------------------------------------------------------------------------------
CREATE TABLE tenentis.invitations (
  tenant_id     uuid NOT NULL DEFAULT tenentis.current_tenant_id()
                REFERENCES tenentis.tenants (id) ON DELETE RESTRICT,
  id            uuid NOT NULL DEFAULT gen_random_uuid(),
  role          text NOT NULL CHECK (role IN ('admin', 'member', 'viewer')),
  label         text CHECK (char_length(label) BETWEEN 1 AND 200),
  token_hash    bytea NOT NULL UNIQUE CHECK (octet_length(token_hash) = 32),
  created_by    uuid NOT NULL DEFAULT tenentis.current_subject_id()
                REFERENCES tenentis.subjects (id) ON DELETE RESTRICT,
  created_at    timestamptz NOT NULL DEFAULT now(),
  expires_at    timestamptz NOT NULL,
  accepted_by   uuid REFERENCES tenentis.subjects (id) ON DELETE RESTRICT,
  accepted_at   timestamptz,
  accepted_in   xid8,
  revoked_at    timestamptz,
  PRIMARY KEY (tenant_id, id),
  CHECK (expires_at > created_at AND expires_at <= created_at + interval '30 days'),
  CHECK ((accepted_by IS NULL) = (accepted_at IS NULL)),
  CHECK (accepted_at IS NULL OR revoked_at IS NULL)
);
SELECT tenentis.apply_tenant_isolation('tenentis.invitations');

GRANT SELECT, INSERT (role, label, token_hash, expires_at), UPDATE (accepted_by, revoked_at) ON tenentis.invitations TO tenentis_members;
CREATE POLICY members_invitations ON tenentis.invitations FOR ALL TO tenentis_members
  USING (tenant_id = tenentis.current_tenant_id()) WITH CHECK (tenant_id = tenentis.current_tenant_id());

GRANT SELECT ON tenentis.tenants TO tenentis_members;
CREATE POLICY members_own_tenant ON tenentis.tenants FOR SELECT TO tenentis_members
  USING (id = tenentis.current_tenant_id());

GRANT SELECT, INSERT (tenant_id, subject_id, role, status), UPDATE (role, status) ON tenentis.memberships TO tenentis_members;
CREATE POLICY members_manage ON tenentis.memberships FOR ALL TO tenentis_members
  USING (tenant_id = tenentis.current_tenant_id()) WITH CHECK (tenant_id = tenentis.current_tenant_id());

-- Names and states of the people in this tenant, and the caller. Never the external identity.
GRANT SELECT (id, display_name, status), INSERT (id, issuer, external_id) ON tenentis.subjects TO tenentis_members;
CREATE POLICY members_read_people ON tenentis.subjects FOR SELECT TO tenentis_members
  USING (id = tenentis.current_subject_id()
         OR EXISTS (SELECT 1 FROM tenentis.memberships m
                     WHERE m.tenant_id = tenentis.current_tenant_id() AND m.subject_id = subjects.id));
-- A person who accepts an invitation may be new. They can only register themselves.
CREATE POLICY members_register_self ON tenentis.subjects FOR INSERT TO tenentis_members
  WITH CHECK (id = tenentis.current_subject_id() AND status = 'active');

GRANT INSERT ON tenentis.audit_events TO tenentis_members;
CREATE POLICY members_append_audit ON tenentis.audit_events FOR INSERT TO tenentis_members
  WITH CHECK (tenant_id = tenentis.current_tenant_id() AND actor_kind = 'subject'
              AND actor_subject_id = tenentis.current_subject_id());

------------------------------------------------------------------------------
-- Rules for the role tenentis_members. Other roles are not affected: operators
-- keep using tenentis_admin, whose every change is audited.
------------------------------------------------------------------------------
CREATE FUNCTION tenentis.guard_invitation() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
  BEGIN
    IF current_user <> 'tenentis_members' THEN
      RETURN NEW;
    END IF;
    IF TG_OP = 'UPDATE' THEN
      IF OLD.accepted_at IS NOT NULL OR OLD.revoked_at IS NOT NULL THEN
        RAISE EXCEPTION 'the invitation was already used or revoked' USING ERRCODE = 'insufficient_privilege';
      END IF;
      IF NEW.accepted_by IS NOT NULL THEN
        IF OLD.expires_at <= now() OR NEW.accepted_by <> tenentis.current_subject_id() THEN
          RAISE EXCEPTION 'the invitation cannot be accepted' USING ERRCODE = 'insufficient_privilege';
        END IF;
        NEW.accepted_at := now();
        NEW.accepted_in := pg_current_xact_id();
        RETURN NEW;
      END IF;
    END IF;
    -- Creating and revoking are for administrators.
    IF NOT EXISTS (SELECT 1 FROM tenentis.memberships m
                    WHERE m.tenant_id = NEW.tenant_id AND m.subject_id = tenentis.current_subject_id()
                      AND m.status = 'active' AND m.role IN ('owner', 'admin')) THEN
      RAISE EXCEPTION 'only an administrator can manage invitations' USING ERRCODE = 'insufficient_privilege';
    END IF;
    RETURN NEW;
  END
  $$;
CREATE TRIGGER invitations_guard BEFORE INSERT OR UPDATE ON tenentis.invitations
  FOR EACH ROW EXECUTE FUNCTION tenentis.guard_invitation();

CREATE FUNCTION tenentis.guard_membership_change() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
  DECLARE
    actor uuid := tenentis.current_subject_id();
    actor_role text;
  BEGIN
    IF current_user <> 'tenentis_members' THEN
      RETURN NEW;
    END IF;
    -- One change at a time per tenant, so that two owners cannot remove each
    -- other at the same moment. Everything below reads after this lock.
    PERFORM pg_advisory_xact_lock(hashtextextended('tenentis.memberships:' || NEW.tenant_id, 0));

    -- Joining: only through an invitation accepted in this same transaction.
    IF NEW.subject_id = actor AND NEW.status = 'active'
       AND (TG_OP = 'INSERT' OR OLD.status IN ('invited', 'revoked')) THEN
      IF EXISTS (SELECT 1 FROM tenentis.invitations i
                  WHERE i.tenant_id = NEW.tenant_id AND i.accepted_by = actor
                    AND i.accepted_in = pg_current_xact_id() AND i.role = NEW.role) THEN
        RETURN NEW;
      END IF;
      RAISE EXCEPTION 'joining a tenant needs an invitation' USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF TG_OP = 'INSERT' THEN
      RAISE EXCEPTION 'members join by accepting an invitation' USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF OLD.status IN ('invited', 'revoked') THEN
      RAISE EXCEPTION 'a former member needs a new invitation' USING ERRCODE = 'insufficient_privilege';
    END IF;

    SELECT m.role INTO actor_role FROM tenentis.memberships m
     WHERE m.tenant_id = NEW.tenant_id AND m.subject_id = actor AND m.status = 'active';
    IF actor_role IS NULL THEN
      RAISE EXCEPTION 'the actor is not an active member' USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF NEW.subject_id = actor THEN
      IF NEW.role <> OLD.role OR NEW.status <> 'revoked' THEN
        RAISE EXCEPTION 'members can leave, but not change their own access' USING ERRCODE = 'insufficient_privilege';
      END IF;
    ELSIF actor_role NOT IN ('owner', 'admin') THEN
      RAISE EXCEPTION 'only an administrator can change members' USING ERRCODE = 'insufficient_privilege';
    ELSIF 'owner' IN (OLD.role, NEW.role) AND actor_role <> 'owner' THEN
      RAISE EXCEPTION 'only an owner can change owners' USING ERRCODE = 'insufficient_privilege';
    END IF;

    IF OLD.role = 'owner' AND OLD.status = 'active' AND (NEW.role <> 'owner' OR NEW.status <> 'active')
       AND NOT EXISTS (SELECT 1 FROM tenentis.memberships m
                        WHERE m.tenant_id = NEW.tenant_id AND m.subject_id <> NEW.subject_id
                          AND m.role = 'owner' AND m.status = 'active') THEN
      RAISE EXCEPTION 'a tenant needs at least one active owner' USING ERRCODE = 'TN001';
    END IF;
    RETURN NEW;
  END
  $$;
CREATE TRIGGER memberships_guard BEFORE INSERT OR UPDATE ON tenentis.memberships
  FOR EACH ROW EXECUTE FUNCTION tenentis.guard_membership_change();
