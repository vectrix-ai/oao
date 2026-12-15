ALTER TABLE oao.project_sandbox_providers
  DROP CONSTRAINT project_sandbox_providers_boxd_eu_check,
  ADD CONSTRAINT project_sandbox_providers_boxd_region_check
    CHECK (provider_type <> 'boxd' OR (target IS NOT NULL AND target IN ('fra', 'nyc')));
