-- Add OpenRouter EU connections: the OpenRouter API on eu.openrouter.ai, which
-- routes every request to providers inside the EU. Presets reference its
-- models as openrouter-eu/<model>, without changing already-applied
-- provider migrations.

ALTER TABLE oao.project_model_providers
  DROP CONSTRAINT project_model_providers_provider_type_check;
ALTER TABLE oao.project_model_providers
  ADD CONSTRAINT project_model_providers_provider_type_check
  CHECK (provider_type IN ('openrouter', 'openrouter-eu', 'openai', 'anthropic', 'xai', 'bedrock'));

ALTER TABLE oao.project_model_presets
  DROP CONSTRAINT project_model_presets_model_check;
ALTER TABLE oao.project_model_presets
  ADD CONSTRAINT project_model_presets_model_check
  CHECK (
    model ~ '^(openrouter/(?:@preset/)?|openrouter-eu/(?:@preset/)?|openai/|anthropic/|xai/|bedrock/)[a-zA-Z0-9~][a-zA-Z0-9._:~/-]*$'
    AND length(model) BETWEEN 1 AND 300
  );
