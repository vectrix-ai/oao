-- Only the runtime can register an image, never an agent publication or a
-- configuration import. Keep provenance for running machines after rotation.
CREATE TABLE oao.sandbox_tool_snapshots (
  organization_id uuid NOT NULL,
  provider_id uuid NOT NULL,
  region text NOT NULL CHECK (region IN ('fra', 'nyc')),
  preset_id uuid NOT NULL,
  archive_sha256 text NOT NULL CHECK (archive_sha256 ~ '^[0-9a-f]{64}$'),
  snapshot_id text NOT NULL CHECK (snapshot_id <> ''),
  snapshot_name text NOT NULL CHECK (snapshot_name <> ''),
  snapshot_version integer NOT NULL CHECK (snapshot_version > 0),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (organization_id, provider_id, region, snapshot_id, snapshot_version),
  FOREIGN KEY (organization_id, provider_id)
    REFERENCES oao.project_sandbox_providers (organization_id, id) ON DELETE CASCADE
);
CREATE INDEX sandbox_tool_snapshots_latest ON oao.sandbox_tool_snapshots
  (organization_id, provider_id, region, preset_id, archive_sha256, created_at DESC);
ALTER TABLE oao.sandbox_tool_snapshots ENABLE ROW LEVEL SECURITY;
ALTER TABLE oao.sandbox_tool_snapshots FORCE ROW LEVEL SECURITY;
CREATE POLICY org_shared ON oao.sandbox_tool_snapshots
  USING (organization_id = oao.current_organization_id())
  WITH CHECK (organization_id = oao.current_organization_id());
GRANT SELECT, INSERT ON oao.sandbox_tool_snapshots TO oao_app;
