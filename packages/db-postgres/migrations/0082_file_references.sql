-- Short-lived, bounded snapshots. Keeping bytes and metadata in one transaction
-- makes retries, expiry and project purge atomic (no orphaned storage objects).
CREATE TABLE oao.file_references (
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  id text NOT NULL CHECK (id ~ '^oaofile_[a-f0-9]{64}$'),
  run_id uuid NOT NULL,
  registration_id uuid NOT NULL,
  name text NOT NULL,
  media_type text NOT NULL,
  sha256 text NOT NULL,
  content bytea NOT NULL,
  expires_at timestamptz NOT NULL,
  PRIMARY KEY (organization_id,project_id,id),
  UNIQUE (organization_id,project_id,run_id,registration_id),
  FOREIGN KEY (organization_id,project_id,run_id)
    REFERENCES oao.runs(organization_id,project_id,id) ON DELETE CASCADE
);
CREATE INDEX file_references_due ON oao.file_references(expires_at);

CREATE TABLE oao.file_deliveries (
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  tool_call_id uuid NOT NULL,
  attempt integer NOT NULL,
  file_id text NOT NULL,
  token_hash bytea NOT NULL UNIQUE CHECK (octet_length(token_hash)=32),
  expires_at timestamptz NOT NULL,
  PRIMARY KEY (organization_id,project_id,tool_call_id,attempt),
  FOREIGN KEY (organization_id,project_id,tool_call_id,attempt)
    REFERENCES oao.mcp_call_attempts(organization_id,project_id,tool_call_id,attempt) ON DELETE CASCADE,
  FOREIGN KEY (organization_id,project_id,file_id)
    REFERENCES oao.file_references(organization_id,project_id,id) ON DELETE CASCADE
);
CREATE INDEX file_deliveries_by_file ON oao.file_deliveries(organization_id,project_id,file_id);
ALTER TABLE oao.file_references ENABLE ROW LEVEL SECURITY;
ALTER TABLE oao.file_references FORCE ROW LEVEL SECURITY;
ALTER TABLE oao.file_deliveries ENABLE ROW LEVEL SECURITY;
ALTER TABLE oao.file_deliveries FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON oao.file_references TO oao_app
  USING (organization_id=oao.current_organization_id() AND project_id=oao.current_project_id());
CREATE POLICY tenant_isolation ON oao.file_deliveries TO oao_app
  USING (organization_id=oao.current_organization_id() AND project_id=oao.current_project_id());
GRANT SELECT, INSERT, DELETE ON oao.file_references TO oao_app;
GRANT SELECT, INSERT ON oao.file_deliveries TO oao_app;

-- Before tenant selection only routing information is visible, never content.
GRANT SELECT (organization_id,project_id,id,expires_at) ON oao.file_references TO oao_recovery;
GRANT SELECT (organization_id,project_id,token_hash,expires_at) ON oao.file_deliveries TO oao_recovery;
CREATE POLICY recovery_visibility ON oao.file_references FOR SELECT TO oao_recovery USING (expires_at<=now());
CREATE POLICY recovery_visibility ON oao.file_deliveries FOR SELECT TO oao_recovery USING (expires_at>now());

CREATE FUNCTION oao.list_due_file_references()
RETURNS TABLE ("organizationId" uuid,"projectId" uuid,id text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, oao AS $$
  SELECT f.organization_id,f.project_id,f.id FROM oao.file_references f
  WHERE f.expires_at<=now() ORDER BY f.expires_at LIMIT 100
$$;
CREATE FUNCTION oao.file_delivery_tenant(p_hash bytea)
RETURNS TABLE ("organizationId" uuid,"projectId" uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, oao AS $$
  SELECT d.organization_id,d.project_id FROM oao.file_deliveries d
  WHERE d.token_hash=p_hash AND d.expires_at>now()
$$;
REVOKE ALL ON FUNCTION oao.list_due_file_references(), oao.file_delivery_tenant(bytea) FROM PUBLIC,oao_app;
DO $$
DECLARE
  migration_role name := current_user;
  granted_membership boolean := NOT pg_has_role(current_user, 'oao_recovery', 'SET');
BEGIN
  IF granted_membership THEN
    EXECUTE format('GRANT oao_recovery TO %I WITH SET TRUE, INHERIT TRUE', migration_role);
  END IF;
  GRANT CREATE ON SCHEMA oao TO oao_recovery;
  ALTER FUNCTION oao.list_due_file_references() OWNER TO oao_recovery;
  ALTER FUNCTION oao.file_delivery_tenant(bytea) OWNER TO oao_recovery;
  REVOKE CREATE ON SCHEMA oao FROM oao_recovery;
  EXECUTE format('GRANT EXECUTE ON FUNCTION oao.list_due_file_references(), oao.file_delivery_tenant(bytea) TO %I',migration_role);
  IF granted_membership THEN
    EXECUTE format('REVOKE oao_recovery FROM %I',migration_role);
  END IF;
END
$$;
