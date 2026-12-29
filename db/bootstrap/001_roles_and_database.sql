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
-- Optional roles. They always exist, because migrations grant to them, but they
-- cannot log in until the operator supplies a password:
--   tenentis_members   invitations and member changes inside one tenant.
--   tenentis_worker    hands out background jobs; reaches the job table only.
--   tenentis_eraser    deletes the rows of one archived tenant after a waiting period.

DO $bootstrap$
DECLARE
  r record;
  all_roles constant text[] := ARRAY['tenentis_migrator', 'tenentis_app', 'tenentis_authz', 'tenentis_admin',
                                     'tenentis_members', 'tenentis_worker', 'tenentis_eraser'];
BEGIN
  FOR r IN
    SELECT * FROM (VALUES
      ('tenentis_migrator', current_setting('tenentis_bootstrap.migrator_password'), false),
      ('tenentis_app',      current_setting('tenentis_bootstrap.app_password'), false),
      ('tenentis_authz',    current_setting('tenentis_bootstrap.authz_password'), false),
      ('tenentis_admin',    current_setting('tenentis_bootstrap.admin_password'), false),
      ('tenentis_members',  COALESCE(current_setting('tenentis_bootstrap.members_password', true), ''), true),
      ('tenentis_worker',   COALESCE(current_setting('tenentis_bootstrap.worker_password', true), ''), true),
      ('tenentis_eraser',   COALESCE(current_setting('tenentis_bootstrap.eraser_password', true), ''), true)
    ) AS t(role_name, role_password, optional)
  LOOP
    IF r.optional AND r.role_password = '' THEN
      -- No password: create it without login, or leave the login of an existing one alone.
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r.role_name) THEN
        EXECUTE format('CREATE ROLE %I NOLOGIN', r.role_name);
      END IF;
    ELSIF length(r.role_password) < 16 THEN
      RAISE EXCEPTION 'password for % must be at least 16 characters', r.role_name;
    ELSIF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r.role_name) THEN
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
  FOR r IN SELECT unnest(all_roles) AS role_name EXCEPT SELECT 'tenentis_migrator' LOOP
    EXECUTE format('ALTER ROLE %I IN DATABASE %I SET statement_timeout = %L', r.role_name, current_database(),
                   CASE r.role_name WHEN 'tenentis_eraser' THEN '15min' ELSE '30s' END);
    EXECUTE format('ALTER ROLE %I IN DATABASE %I SET idle_in_transaction_session_timeout = %L', r.role_name, current_database(), '30s');
  END LOOP;

  -- No runtime role may be a member of another Tenentis role (no SET ROLE paths).
  FOR r IN
    SELECT g.rolname AS granted, m.rolname AS member
    FROM pg_auth_members am
    JOIN pg_roles g ON g.oid = am.roleid
    JOIN pg_roles m ON m.oid = am.member
    WHERE m.rolname = ANY (all_roles)
  LOOP
    EXECUTE format('REVOKE %I FROM %I', r.granted, r.member);
  END LOOP;

  -- Database-level access: only the Tenentis roles may connect.
  EXECUTE format('REVOKE ALL ON DATABASE %I FROM PUBLIC', current_database());
  FOR r IN SELECT unnest(all_roles) AS role_name LOOP
    EXECUTE format('GRANT CONNECT ON DATABASE %I TO %I', current_database(), r.role_name);
  END LOOP;
END
$bootstrap$;

-- Nobody but the migrator creates objects. PostgreSQL 15+ already removes
-- CREATE on public from PUBLIC; we make it explicit for older defaults.
REVOKE CREATE ON SCHEMA public FROM PUBLIC;

CREATE SCHEMA IF NOT EXISTS tenentis AUTHORIZATION tenentis_migrator;
ALTER SCHEMA tenentis OWNER TO tenentis_migrator;
REVOKE ALL ON SCHEMA tenentis FROM PUBLIC;
GRANT USAGE ON SCHEMA tenentis TO tenentis_app, tenentis_authz, tenentis_admin, tenentis_members, tenentis_worker, tenentis_eraser;

-- Functions created by the migrator are not executable by PUBLIC by default;
-- migrations grant EXECUTE explicitly.
ALTER DEFAULT PRIVILEGES FOR ROLE tenentis_migrator IN SCHEMA tenentis
  REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
