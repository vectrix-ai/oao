-- A remote image build must not hold a database connection. The lease
-- expires with the builder's hard deletion timer if the worker crashes.
CREATE TABLE oao.sandbox_tool_snapshot_builds (
  organization_id uuid NOT NULL,
  provider_id uuid NOT NULL,
  region text NOT NULL,
  preset_id uuid NOT NULL,
  archive_sha256 text NOT NULL,
  owner_id uuid NOT NULL,
  expires_at timestamptz NOT NULL,
  PRIMARY KEY (organization_id, provider_id, region, preset_id, archive_sha256),
  FOREIGN KEY (organization_id, provider_id)
    REFERENCES oao.project_sandbox_providers (organization_id, id) ON DELETE CASCADE
);
ALTER TABLE oao.sandbox_tool_snapshot_builds ENABLE ROW LEVEL SECURITY;
ALTER TABLE oao.sandbox_tool_snapshot_builds FORCE ROW LEVEL SECURITY;
CREATE POLICY org_shared ON oao.sandbox_tool_snapshot_builds
  USING (organization_id = oao.current_organization_id())
  WITH CHECK (organization_id = oao.current_organization_id());
GRANT SELECT, INSERT, UPDATE, DELETE ON oao.sandbox_tool_snapshot_builds TO oao_app;
