-- 0006: durable background jobs.
--
-- Needs the role tenentis_worker: run the bootstrap of this version first.
--
-- A job is written by tenentis_app in the same transaction as the change that
-- causes it. tenentis_worker hands jobs out: it sees the queue of all tenants
-- and nothing else. The work itself runs as tenentis_app inside the tenant's
-- context, and marks the job as completed in that same transaction.

CREATE TABLE tenentis.jobs (
  tenant_id         uuid NOT NULL DEFAULT tenentis.current_tenant_id()
                    REFERENCES tenentis.tenants (id) ON DELETE RESTRICT,
  id                uuid NOT NULL,
  type              text NOT NULL CHECK (type ~ '^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$' AND char_length(type) <= 120),
  -- Signed envelope with the payload. Removed when the job completes.
  envelope          text CHECK (octet_length(envelope) <= 262144),
  status            text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'completed', 'dead')),
  dedupe_key        text CHECK (char_length(dedupe_key) BETWEEN 1 AND 200),
  attempts          integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  max_attempts      integer NOT NULL DEFAULT 5 CHECK (max_attempts BETWEEN 1 AND 50),
  run_at            timestamptz NOT NULL DEFAULT now(),
  lease_token       uuid,
  lease_expires_at  timestamptz,
  -- A code, never a message: messages can quote customer data.
  last_error        text CHECK (char_length(last_error) <= 100),
  created_by        uuid NOT NULL DEFAULT tenentis.current_subject_id()
                    REFERENCES tenentis.subjects (id) ON DELETE RESTRICT,
  created_at        timestamptz NOT NULL DEFAULT now(),
  finished_at       timestamptz,
  PRIMARY KEY (tenant_id, id),
  CHECK ((status = 'running') = (lease_token IS NOT NULL AND lease_expires_at IS NOT NULL)),
  CHECK ((status IN ('completed', 'dead')) = (finished_at IS NOT NULL)),
  CHECK (status = 'completed' OR envelope IS NOT NULL)
);

CREATE UNIQUE INDEX jobs_dedupe_idx ON tenentis.jobs (tenant_id, type, dedupe_key) WHERE dedupe_key IS NOT NULL;
CREATE INDEX jobs_queued_idx ON tenentis.jobs (tenant_id, run_at, id) WHERE status = 'queued';
CREATE INDEX jobs_running_idx ON tenentis.jobs (lease_expires_at) WHERE status = 'running';
CREATE INDEX jobs_finished_idx ON tenentis.jobs (finished_at) WHERE finished_at IS NOT NULL;
CREATE INDEX jobs_tenant_time_idx ON tenentis.jobs (tenant_id, created_at, id);

SELECT tenentis.apply_tenant_isolation('tenentis.jobs');

GRANT SELECT,
      INSERT (id, type, envelope, dedupe_key, max_attempts, run_at),
      UPDATE (envelope, status, attempts, run_at, lease_token, lease_expires_at, last_error, created_by, finished_at)
  ON tenentis.jobs TO tenentis_app;

GRANT SELECT, DELETE,
      UPDATE (status, attempts, run_at, lease_token, lease_expires_at, last_error, finished_at)
  ON tenentis.jobs TO tenentis_worker;
CREATE POLICY worker_read ON tenentis.jobs FOR SELECT TO tenentis_worker USING (true);
CREATE POLICY worker_hand_out ON tenentis.jobs FOR UPDATE TO tenentis_worker
  USING (status IN ('queued', 'running')) WITH CHECK (status IN ('queued', 'running', 'dead'));
CREATE POLICY worker_purge ON tenentis.jobs FOR DELETE TO tenentis_worker
  USING ((status = 'completed' AND finished_at < now() - interval '7 days')
      OR (status = 'dead' AND finished_at < now() - interval '30 days'));
