-- Project integrations are optional. Never copy product payloads into this queue.
CREATE TABLE oao.sentry_connections (
  organization_id uuid NOT NULL, project_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  environment text NOT NULL, minimum_level text NOT NULL, event_types text[],
  destination jsonb,
  ciphertext bytea NOT NULL, nonce bytea NOT NULL, tag bytea NOT NULL,
  key_version integer NOT NULL CHECK (key_version > 0),
  fingerprint text NOT NULL,
  last_delivered_at timestamptz, last_error text,
  PRIMARY KEY (organization_id,project_id),
  UNIQUE (organization_id,project_id,id),
  FOREIGN KEY (organization_id,project_id) REFERENCES oao.projects(organization_id,id) ON DELETE CASCADE
);

CREATE TABLE oao.run_diagnostics (
  organization_id uuid NOT NULL, project_id uuid NOT NULL, run_id uuid NOT NULL,
  connection_id uuid NOT NULL, request_id uuid, failure jsonb,
  PRIMARY KEY (organization_id,project_id,run_id),
  FOREIGN KEY (organization_id,project_id,connection_id)
    REFERENCES oao.sentry_connections(organization_id,project_id,id) ON DELETE CASCADE,
  FOREIGN KEY (organization_id,project_id,run_id)
    REFERENCES oao.runs(organization_id,project_id,id) ON DELETE CASCADE
);

CREATE TABLE oao.observations (
  organization_id uuid NOT NULL, project_id uuid NOT NULL,
  connection_id uuid NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(),
  kind text NOT NULL, run_id uuid, request_id uuid, diagnostic jsonb,
  service text NOT NULL DEFAULT 'runtime-worker',
  occurred_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  due_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  attempts integer NOT NULL DEFAULT 0,
  lease uuid,
  PRIMARY KEY (organization_id,project_id,id),
  FOREIGN KEY (organization_id,project_id,connection_id)
    REFERENCES oao.sentry_connections(organization_id,project_id,id) ON DELETE CASCADE
);
CREATE INDEX observations_due ON oao.observations (due_at);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['sentry_connections','run_diagnostics','observations'] LOOP
    EXECUTE format('ALTER TABLE oao.%I ENABLE ROW LEVEL SECURITY',t);
    EXECUTE format('ALTER TABLE oao.%I FORCE ROW LEVEL SECURITY',t);
    EXECUTE format('CREATE POLICY tenant_isolation ON oao.%I TO oao_app
      USING (organization_id=oao.current_organization_id() AND project_id=oao.current_project_id())
      WITH CHECK (organization_id=oao.current_organization_id() AND project_id=oao.current_project_id())',t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON oao.%I TO oao_app',t);
  END LOOP;
END $$;

-- Runs can settle without a product event (incarnation corruption), or on a
-- different worker. Only the first committed terminal transition owns delivery.
CREATE FUNCTION oao.observe_run() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE connection uuid;
BEGIN
  SELECT id INTO connection FROM oao.sentry_connections
   WHERE organization_id=NEW.organization_id AND project_id=NEW.project_id;
  IF connection IS NULL THEN RETURN NEW; END IF;
  IF TG_OP='INSERT' THEN
    INSERT INTO oao.run_diagnostics (organization_id,project_id,run_id,connection_id,request_id)
    VALUES (NEW.organization_id,NEW.project_id,NEW.id,connection,
      nullif(current_setting('oao.request_id',true),'')::uuid);
  ELSE
    INSERT INTO oao.observations (organization_id,project_id,connection_id,kind,run_id)
    VALUES (NEW.organization_id,NEW.project_id,connection,'run.'||NEW.state::text,NEW.id);
  END IF;
  RETURN NEW;
EXCEPTION WHEN OTHERS THEN
  -- Optional reporting cannot veto an admission or settlement.
  RETURN NEW;
END $$;
CREATE TRIGGER observe_run_request AFTER INSERT ON oao.runs
  FOR EACH ROW EXECUTE FUNCTION oao.observe_run();
CREATE TRIGGER observe_run_terminal AFTER UPDATE OF state ON oao.runs
  FOR EACH ROW WHEN (OLD.settled_at IS NULL AND NEW.settled_at IS NOT NULL)
  EXECUTE FUNCTION oao.observe_run();

CREATE FUNCTION oao.observe_activity() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  request uuid := nullif(current_setting('oao.request_id',true),'')::uuid;
  prior_failure jsonb;
BEGIN
  -- A failed sandbox is correlated to the delivery run at its source.
  -- Terminal state changes are emitted by observe_run, including timeouts.
  IF NEW.event_kind='sandbox.failed' OR
    (NEW.event_kind='run.state_changed' AND NEW.public_payload->>'state' IN ('failed','timed_out','completed','cancelled'))
    THEN RETURN NEW; END IF;
  -- A later successful attempt supersedes the earlier startup failure.
  -- Keep it as a warning without attributing a subsequent run failure to it.
  IF NEW.aggregate_type='run' AND NEW.event_kind IN ('sandbox.started','model.invocation_started') THEN
    SELECT failure INTO prior_failure FROM oao.run_diagnostics
      WHERE organization_id=NEW.organization_id AND project_id=NEW.project_id
        AND run_id=NEW.aggregate_id AND failure IS NOT NULL FOR UPDATE;
    IF FOUND THEN
      UPDATE oao.run_diagnostics SET failure=NULL
        WHERE organization_id=NEW.organization_id AND project_id=NEW.project_id AND run_id=NEW.aggregate_id;
      INSERT INTO oao.observations (organization_id,project_id,connection_id,kind,run_id,diagnostic)
        SELECT NEW.organization_id,NEW.project_id,c.id,'sandbox.recovery_failed',NEW.aggregate_id,prior_failure
        FROM oao.sentry_connections c
        WHERE c.organization_id=NEW.organization_id AND c.project_id=NEW.project_id
          AND c.minimum_level IN ('debug','info','warning');
    END IF;
  END IF;
  INSERT INTO oao.observations (organization_id,project_id,connection_id,id,kind,run_id,occurred_at,service,request_id)
  SELECT NEW.organization_id,NEW.project_id,c.id,NEW.id,NEW.event_kind,
    CASE WHEN NEW.aggregate_type='run' THEN NEW.aggregate_id END,NEW.occurred_at,
    CASE WHEN request IS NULL THEN 'runtime-worker' ELSE 'api' END,request
  FROM oao.sentry_connections c
  WHERE c.organization_id=NEW.organization_id AND c.project_id=NEW.project_id
    AND (c.minimum_level IN ('debug','info') OR NEW.event_kind ~ '(_failed|[.]failed|_timed_out|retry_scheduled)$');
  RETURN NEW;
EXCEPTION WHEN OTHERS THEN RETURN NEW;
END $$;
CREATE TRIGGER observe_activity AFTER INSERT ON oao.product_events
  FOR EACH ROW EXECUTE FUNCTION oao.observe_activity();

-- Cross-tenant workers may lease opaque row identifiers only.
GRANT SELECT (organization_id,project_id,id,due_at,lease,attempts),
      UPDATE (due_at,lease,attempts) ON oao.observations TO oao_recovery;
CREATE POLICY recovery_visibility ON oao.observations FOR ALL TO oao_recovery
  USING (true) WITH CHECK (true);
CREATE FUNCTION oao.claim_observations()
RETURNS TABLE (organization_id uuid,project_id uuid,id uuid,lease uuid)
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,oao AS $$
  WITH due AS (
    SELECT o.organization_id,o.project_id,o.id FROM oao.observations o
    WHERE o.due_at<=clock_timestamp() ORDER BY o.due_at LIMIT 8 FOR UPDATE SKIP LOCKED
  )
  UPDATE oao.observations o SET lease=gen_random_uuid(),due_at=clock_timestamp()+interval '30 seconds',attempts=attempts+1
  FROM due WHERE (o.organization_id,o.project_id,o.id)=(due.organization_id,due.project_id,due.id)
  RETURNING o.organization_id,o.project_id,o.id,o.lease
$$;
REVOKE ALL ON FUNCTION oao.claim_observations() FROM PUBLIC,oao_app;

DO $$
DECLARE
  migration_role name := current_user;
  granted_membership boolean := NOT pg_has_role(current_user, 'oao_recovery', 'SET');
BEGIN
  IF granted_membership THEN
    -- INHERIT is temporary: it lets the migration login grant from the new
    -- function owner after the transfer. The membership is revoked below.
    EXECUTE format('GRANT oao_recovery TO %I WITH SET TRUE, INHERIT TRUE', migration_role);
  END IF;

  GRANT CREATE ON SCHEMA oao TO oao_recovery;
  ALTER FUNCTION oao.claim_observations() OWNER TO oao_recovery;
  REVOKE CREATE ON SCHEMA oao FROM oao_recovery;

  EXECUTE format(
    'GRANT EXECUTE ON FUNCTION oao.claim_observations() TO %I',
    migration_role
  );

  IF granted_membership THEN
    EXECUTE format('REVOKE oao_recovery FROM %I', migration_role);
  END IF;

  IF NOT has_function_privilege(
    migration_role,
    'oao.claim_observations()',
    'EXECUTE'
  ) THEN
    RAISE EXCEPTION 'migration/runtime login lacks observation claim execution';
  END IF;
END
$$;
