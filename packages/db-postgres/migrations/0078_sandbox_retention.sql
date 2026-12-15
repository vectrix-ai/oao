-- An absent setting leaves both the publication hash and native timers alone.
ALTER FUNCTION oao.is_valid_agent_publication_config(jsonb)
  RENAME TO is_valid_agent_publication_config_without_retention;
CREATE FUNCTION oao.is_valid_agent_publication_config(p_config jsonb)
RETURNS boolean LANGUAGE plpgsql IMMUTABLE PARALLEL SAFE AS $$
DECLARE minutes jsonb := p_config #> '{sandbox,retentionMinutes}';
BEGIN
  IF minutes IS NOT NULL AND (
    jsonb_typeof(minutes) <> 'number' OR minutes::text !~ '^[0-9]+$'
    OR minutes::numeric NOT BETWEEN 0 AND 43200
  ) THEN RETURN false; END IF;
  RETURN oao.is_valid_agent_publication_config_without_retention(
    p_config #- '{sandbox,retentionMinutes}'
  );
EXCEPTION WHEN OTHERS THEN RETURN false;
END
$$;
REVOKE ALL ON FUNCTION oao.is_valid_agent_publication_config(jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION oao.is_valid_agent_publication_config(jsonb) TO oao_app;

-- One durable timer per owner workspace. A committed 'stopping' instance
-- is irrevocably retired. No new run can use that provider reference again.
ALTER TABLE oao.sandbox_instances
  ADD COLUMN retention_minutes integer CHECK (retention_minutes BETWEEN 0 AND 43200),
  ADD COLUMN release_at timestamptz,
  ADD COLUMN backup_generation bigint,
  ADD COLUMN provider_id uuid,
  ADD COLUMN snapshot_id uuid,
  ADD FOREIGN KEY (organization_id,provider_id)
    REFERENCES oao.project_sandbox_providers (organization_id,id);

CREATE INDEX sandbox_release_due ON oao.sandbox_instances (release_at)
  WHERE release_at IS NOT NULL;
CREATE INDEX workspace_members ON oao.thread_workspace_bindings
  (organization_id,project_id,workspace_id,thread_id);

-- This runs in the transaction which persists the terminal result, including
-- failures, cancellations and recovered runs. The latest settler wins.
CREATE FUNCTION oao.schedule_sandbox_release() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  UPDATE oao.sandbox_instances s
     SET release_at=clock_timestamp()+make_interval(mins=>s.retention_minutes)
    FROM oao.thread_workspace_bindings b
    JOIN oao.agent_workspaces w ON w.organization_id=b.organization_id
     AND w.project_id=b.project_id AND w.id=b.workspace_id
   WHERE b.organization_id=NEW.organization_id AND b.project_id=NEW.project_id
     AND b.thread_id=NEW.thread_id AND s.organization_id=b.organization_id
     AND s.project_id=b.project_id AND s.thread_id=w.owner_thread_id
     AND s.retention_minutes IS NOT NULL AND s.state='running';
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION oao.schedule_sandbox_release() FROM PUBLIC;
CREATE TRIGGER schedule_sandbox_release AFTER UPDATE OF state ON oao.runs
  FOR EACH ROW WHEN (OLD.settled_at IS NULL AND NEW.settled_at IS NOT NULL)
  EXECUTE FUNCTION oao.schedule_sandbox_release();

GRANT SELECT (organization_id,project_id,id,release_at)
  ON oao.sandbox_instances TO oao_recovery;
ALTER POLICY tenant_isolation ON oao.sandbox_instances TO oao_app;
CREATE POLICY recovery_visibility ON oao.sandbox_instances
  FOR SELECT TO oao_recovery USING (release_at IS NOT NULL);

CREATE FUNCTION oao.list_due_sandbox_releases()
RETURNS TABLE (organization_id uuid, project_id uuid, id uuid)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, oao
AS $$
  SELECT s.organization_id,s.project_id,s.id FROM oao.sandbox_instances s
   WHERE s.release_at <= now() ORDER BY s.release_at LIMIT 32
$$;
REVOKE ALL ON FUNCTION oao.list_due_sandbox_releases() FROM PUBLIC;
REVOKE ALL ON FUNCTION oao.list_due_sandbox_releases() FROM oao_app;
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
  ALTER FUNCTION oao.list_due_sandbox_releases() OWNER TO oao_recovery;
  REVOKE CREATE ON SCHEMA oao FROM oao_recovery;

  EXECUTE format(
    'GRANT EXECUTE ON FUNCTION oao.list_due_sandbox_releases() TO %I',
    migration_role
  );

  IF granted_membership THEN
    EXECUTE format('REVOKE oao_recovery FROM %I', migration_role);
  END IF;

  IF NOT has_function_privilege(
    migration_role,
    'oao.list_due_sandbox_releases()',
    'EXECUTE'
  ) THEN
    RAISE EXCEPTION 'migration/runtime login lacks sandbox release listing execution';
  END IF;
END
$$;
