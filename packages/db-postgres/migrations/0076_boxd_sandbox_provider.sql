ALTER TABLE oao.project_sandbox_providers
  DROP CONSTRAINT project_sandbox_providers_provider_type_check,
  ADD CONSTRAINT project_sandbox_providers_provider_type_check
    CHECK (provider_type IN ('daytona', 'boxd')),
  ADD CONSTRAINT project_sandbox_providers_boxd_eu_check
    CHECK (provider_type <> 'boxd' OR target IS NOT DISTINCT FROM 'fra');
