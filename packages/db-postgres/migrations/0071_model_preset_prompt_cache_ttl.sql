-- Allow a model preset to select an extended prompt cache lifetime supported
-- by its provider and model, and allow OpenRouter saved presets (`@preset/...`)
-- to declare an Anthropic Messages API format so they can use Anthropic cache
-- breakpoints and 1-hour caching.

ALTER TABLE oao.model_preset_limits
  ADD COLUMN prompt_cache_ttl text
    CONSTRAINT model_preset_limits_prompt_cache_ttl_valid
      CHECK (prompt_cache_ttl IN ('1h', '12h', '24h'));

CREATE OR REPLACE FUNCTION oao.is_valid_model_generation_settings(p_settings jsonb)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog, oao
AS $$
  SELECT
    jsonb_typeof(p_settings) = 'object'
    AND (
      (
        (SELECT array_agg(key ORDER BY key) FROM jsonb_object_keys(p_settings) AS keys(key))
          = ARRAY['effort','mode','summary','textFormat','verbosity']::text[]
        AND jsonb_typeof(p_settings->'textFormat') = 'string'
        AND p_settings->>'textFormat' = 'text'
        AND jsonb_typeof(p_settings->'mode') = 'string'
        AND p_settings->>'mode' IN ('standard', 'pro')
        AND jsonb_typeof(p_settings->'effort') = 'string'
        AND p_settings->>'effort' IN ('none', 'low', 'medium', 'high', 'xhigh', 'max')
        AND jsonb_typeof(p_settings->'verbosity') = 'string'
        AND p_settings->>'verbosity' IN ('low', 'medium', 'high')
        AND jsonb_typeof(p_settings->'summary') = 'string'
        AND p_settings->>'summary' IN ('auto', 'concise', 'detailed')
      )
      OR
      (
        (SELECT array_agg(key ORDER BY key) FROM jsonb_object_keys(p_settings) AS keys(key))
          = ARRAY['effort','maxTokens','thinking']::text[]
        AND jsonb_typeof(p_settings->'thinking') = 'string'
        AND p_settings->>'thinking' IN ('disabled', 'adaptive')
        AND jsonb_typeof(p_settings->'maxTokens') = 'number'
        AND (p_settings->>'maxTokens')::numeric = trunc((p_settings->>'maxTokens')::numeric)
        AND (p_settings->>'maxTokens')::numeric BETWEEN 1 AND 300000
        AND jsonb_typeof(p_settings->'effort') = 'string'
        AND p_settings->>'effort' IN ('low', 'medium', 'high', 'xhigh', 'max')
      )
      OR
      (
        (SELECT array_agg(key ORDER BY key) FROM jsonb_object_keys(p_settings) AS keys(key))
          = ARRAY['effort','textFormat']::text[]
        AND jsonb_typeof(p_settings->'textFormat') = 'string'
        AND p_settings->>'textFormat' = 'text'
        AND jsonb_typeof(p_settings->'effort') = 'string'
        AND p_settings->>'effort' IN ('low', 'medium', 'high', 'xhigh')
      )
      OR
      (
        (SELECT array_agg(key ORDER BY key) FROM jsonb_object_keys(p_settings) AS keys(key))
          = ARRAY['apiFormat']::text[]
        AND jsonb_typeof(p_settings->'apiFormat') = 'string'
        AND p_settings->>'apiFormat' IN ('responses', 'anthropic-messages')
      )
    )
    AND NOT oao.jsonb_has_forbidden_public_key(p_settings)
$$;

REVOKE ALL ON FUNCTION oao.is_valid_model_generation_settings(jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION oao.is_valid_model_generation_settings(jsonb) TO oao_app;
