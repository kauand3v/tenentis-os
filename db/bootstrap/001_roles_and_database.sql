-- Tenentis OS bootstrap: run ONCE per cluster/database by a privileged operator
-- (a PostgreSQL superuser or a role with CREATEROLE + database ownership).
--
-- This file is executed by `pnpm db:bootstrap` (src/cli/bootstrap.ts). Passwords
-- are never written here: the CLI passes them as bind parameters into
-- transaction-local settings, and this script quotes them server-side with
-- format('%L'). The script is idempotent: re-running it re-asserts every role
-- attribute, so drift (for example someone granting BYPASSRLS) is corrected.
--
-- Role model (see docs/architecture/security.md):
--   tenentis_migrator  owns the schema and all objects; runs migrations only.
--   tenentis_app       normal runtime role; NOT owner, NOT superuser, NO BYPASSRLS.
--   tenentis_authz     read-only membership resolution before tenant context exists.
--   tenentis_admin     platform provisioning (tenants, subjects, memberships); no
--                      access to module business data; every action is audited.

DO $bootstrap$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT * FROM (VALUES
      ('tenentis_migrator', current_setting('tenentis_bootstrap.migrator_password')),
      ('tenentis_app',      current_setting('tenentis_bootstrap.app_password')),
      ('tenentis_authz',    current_setting('tenentis_bootstrap.authz_password')),
      ('tenentis_admin',    current_setting('tenentis_bootstrap.admin_password'))
    ) AS t(role_name, role_password)
  LOOP
    IF length(r.role_password) < 16 THEN
      RAISE EXCEPTION 'password for % must be at least 16 characters', r.role_name;
    END IF;

    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r.role_name) THEN
      EXECUTE format('CREATE ROLE %I LOGIN PASSWORD %L', r.role_name, r.role_password);
    ELSE
      EXECUTE format('ALTER ROLE %I LOGIN PASSWORD %L', r.role_name, r.role_password);
    END IF;

    -- Re-assert least privilege on every run.
    EXECUTE format(
      'ALTER ROLE %I NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT',
      r.role_name
    );
  END LOOP;

  -- Server-side timeouts for the runtime roles, scoped to this database. Set
  -- as role defaults (not client startup parameters) so they also apply
  -- through connection poolers such as PgBouncer, which reject unknown startup
  -- parameters. The migrator is exempt: migrations may legitimately run long.
  FOR r IN SELECT unnest(ARRAY['tenentis_app', 'tenentis_authz', 'tenentis_admin']) AS role_name LOOP
    EXECUTE format('ALTER ROLE %I IN DATABASE %I SET statement_timeout = %L', r.role_name, current_database(), '30s');
    EXECUTE format('ALTER ROLE %I IN DATABASE %I SET idle_in_transaction_session_timeout = %L', r.role_name, current_database(), '30s');
  END LOOP;

  -- No runtime role may be a member of another Tenentis role (no SET ROLE paths).
  FOR r IN
    SELECT g.rolname AS granted, m.rolname AS member
    FROM pg_auth_members am
    JOIN pg_roles g ON g.oid = am.roleid
    JOIN pg_roles m ON m.oid = am.member
    WHERE m.rolname IN ('tenentis_migrator', 'tenentis_app', 'tenentis_authz', 'tenentis_admin')
  LOOP
    EXECUTE format('REVOKE %I FROM %I', r.granted, r.member);
  END LOOP;

  -- Database-level access: only the Tenentis roles may connect.
  EXECUTE format('REVOKE ALL ON DATABASE %I FROM PUBLIC', current_database());
  EXECUTE format(
    'GRANT CONNECT ON DATABASE %I TO tenentis_migrator, tenentis_app, tenentis_authz, tenentis_admin',
    current_database()
  );
END
$bootstrap$;

-- Nobody but the migrator creates objects. PostgreSQL 15+ already removes
-- CREATE on public from PUBLIC; we make it explicit for older defaults.
REVOKE CREATE ON SCHEMA public FROM PUBLIC;

CREATE SCHEMA IF NOT EXISTS tenentis AUTHORIZATION tenentis_migrator;
ALTER SCHEMA tenentis OWNER TO tenentis_migrator;
REVOKE ALL ON SCHEMA tenentis FROM PUBLIC;
GRANT USAGE ON SCHEMA tenentis TO tenentis_app, tenentis_authz, tenentis_admin;

-- Functions created by the migrator are not executable by PUBLIC by default;
-- migrations grant EXECUTE explicitly.
ALTER DEFAULT PRIVILEGES FOR ROLE tenentis_migrator IN SCHEMA tenentis
  REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
