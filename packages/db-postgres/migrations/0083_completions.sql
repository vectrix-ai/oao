SET LOCAL lock_timeout = '5s';

CREATE TABLE oao.completions (
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  id uuid NOT NULL,
  created_by_principal_id uuid NOT NULL,
  model_preset text NOT NULL,
  provider_model text NOT NULL,
  streamed boolean NOT NULL,
  format text NOT NULL CHECK (format IN ('text','json_object','json_schema')),
  status text NOT NULL DEFAULT 'in_progress' CHECK (status IN ('in_progress','completed','failed','cancelled')),
  finish_reason text CHECK (finish_reason IN ('stop','length')),
  failure_code text,
  parsed_json boolean,
  content_stored boolean NOT NULL,
  preview text,
  messages json,
  response_format json,
  settings json,
  metadata json,
  end_user text,
  output_text text,
  started_at timestamptz NOT NULL,
  completed_at timestamptz,
  PRIMARY KEY (organization_id, project_id, id),
  FOREIGN KEY (organization_id, project_id) REFERENCES oao.projects(organization_id, id) ON DELETE CASCADE,
  CHECK (content_stored OR (preview IS NULL AND messages IS NULL AND response_format IS NULL AND
    settings IS NULL AND metadata IS NULL AND end_user IS NULL AND output_text IS NULL))
);
CREATE INDEX completions_recent ON oao.completions (organization_id, project_id, started_at DESC, id DESC);
ALTER TABLE oao.completions ENABLE ROW LEVEL SECURITY;
ALTER TABLE oao.completions FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON oao.completions TO oao_app
  USING (organization_id=oao.current_organization_id() AND project_id=oao.current_project_id());
GRANT SELECT, INSERT, UPDATE ON oao.completions TO oao_app;

ALTER TABLE oao.model_invocations
  ALTER COLUMN run_id DROP NOT NULL,
  ADD COLUMN origin text NOT NULL DEFAULT 'run',
  ADD COLUMN model_preset text,
  ADD COLUMN created_by_principal_id uuid,
  ADD CONSTRAINT model_invocations_origin CHECK (
    (origin='run' AND run_id IS NOT NULL) OR
    (origin='completion' AND run_id IS NULL AND model_preset IS NOT NULL)
  ) NOT VALID;

CREATE OR REPLACE FUNCTION oao.record_model_usage_rollup() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  v_agent_id uuid;
  v_model_preset text;
  v_bucket_hour timestamptz;
  v_bucket_day date;
  v_shard smallint;
  v_ttl text;
  v_input bigint;
  v_cache_read bigint;
  v_cache_write bigint;
  v_output bigint;
  v_cost bigint;
  v_failed bigint;
  v_run_delta bigint;
  v_unpriced bigint;
  v_priced bigint;
  v_has_cost_split boolean;
  v_cost_split_delta bigint;
  v_provider_reported bigint;
  v_unavailable bigint;
  v_input_cost bigint := 0;
  v_cache_read_cost bigint := 0;
  v_cache_write_cost bigint := 0;
  v_output_cost bigint := 0;
  v_cached_call bigint;
  v_savings bigint;
  v_savings_delta bigint := 0;
  v_savings_calls bigint := 0;
  v_duration_ms bigint := 0;
  v_gap_ms numeric;
  v_cache_read_5m bigint := 0;
  v_cache_read_1h bigint := 0;
  v_cache_read_over_1h bigint := 0;
  v_long_cache_hit_call bigint := 0;
  v_cache_write_5m bigint := 0;
  v_cache_write_1h bigint := 0;
BEGIN
  IF NEW.run_id IS NULL THEN
    v_agent_id := '00000000-0000-0000-0000-000000000000';
    v_model_preset := NEW.model_preset;
  ELSE
    SELECT v.agent_definition_id, COALESCE(v.config->>'modelPreset', '')
      INTO v_agent_id, v_model_preset
      FROM oao.runs r
      JOIN oao.agent_versions v
        ON v.organization_id = r.organization_id
       AND v.project_id = r.project_id
       AND v.id = r.agent_version_id
     WHERE r.organization_id = NEW.organization_id
       AND r.project_id = NEW.project_id
       AND r.id = NEW.run_id;

    IF v_agent_id IS NULL THEN
      RETURN NULL;
    END IF;
  END IF;

  v_bucket_hour := date_trunc('hour', NEW.started_at AT TIME ZONE 'UTC') AT TIME ZONE 'UTC';
  v_bucket_day := (NEW.started_at AT TIME ZONE 'UTC')::date;
  v_shard := (hashtext(COALESCE(NEW.run_id, NEW.id)::text) & 3)::smallint;
  v_ttl := oao.extract_cache_write_ttl(NEW.pricing_snapshot, NEW.safe_request);

  v_input := COALESCE(NEW.input_tokens, 0);
  v_cache_read := COALESCE(NEW.cache_read_tokens, 0);
  v_cache_write := COALESCE(NEW.cache_write_tokens, 0);
  v_output := COALESCE(NEW.output_tokens, 0);
  v_cost := COALESCE(NEW.cost_microunits, 0);
  v_failed := CASE WHEN NEW.status = 'failed' THEN 1 ELSE 0 END;
  -- Counts first model invocation attempts; approximate if concurrent calls both claim attempt = 1.
  v_run_delta := CASE WHEN NEW.run_id IS NOT NULL AND NEW.attempt = 1 THEN 1 ELSE 0 END;

  v_unpriced := CASE
    WHEN v_cost = 0
     AND (v_input + v_output + v_cache_read + v_cache_write) > 0
     AND COALESCE(NEW.pricing_snapshot->>'source', '') <> 'preset_price'
      THEN 1
    ELSE 0
  END;
  v_priced := CASE WHEN v_cost > 0 THEN 1 ELSE 0 END;
  v_has_cost_split := (
    NEW.pricing_snapshot IS NOT NULL
    AND jsonb_typeof(NEW.pricing_snapshot->'costByKind') = 'object'
  );
  v_cost_split_delta := CASE WHEN v_cost > 0 AND v_has_cost_split THEN 1 ELSE 0 END;
  v_provider_reported := CASE WHEN NEW.usage_source = 'provider_reported' THEN 1 ELSE 0 END;
  v_unavailable := CASE WHEN NEW.usage_source = 'unavailable' THEN 1 ELSE 0 END;

  IF v_has_cost_split THEN
    v_input_cost := GREATEST(0, COALESCE((NEW.pricing_snapshot->'costByKind'->>'inputMicrounits')::bigint, 0));
    v_cache_read_cost := GREATEST(0, COALESCE((NEW.pricing_snapshot->'costByKind'->>'cacheReadMicrounits')::bigint, 0));
    v_cache_write_cost := GREATEST(0, COALESCE((NEW.pricing_snapshot->'costByKind'->>'cacheWriteMicrounits')::bigint, 0));
    v_output_cost := GREATEST(0, COALESCE((NEW.pricing_snapshot->'costByKind'->>'outputMicrounits')::bigint, 0));
  END IF;

  v_cached_call := CASE WHEN (v_cache_read + v_cache_write) > 0 THEN 1 ELSE 0 END;
  v_savings := oao.extract_invocation_cache_savings(v_input, v_cache_read, v_cache_write, NEW.pricing_snapshot);
  IF v_savings IS NOT NULL THEN
    v_savings_delta := v_savings;
    v_savings_calls := 1;
  END IF;

  IF NEW.completed_at IS NOT NULL AND NEW.completed_at >= NEW.started_at THEN
    v_duration_ms := floor(EXTRACT(EPOCH FROM (NEW.completed_at - NEW.started_at)) * 1000)::bigint;
  END IF;

  -- Classify in-session cache hits by idle gap since the session's previous
  -- model call: <= 5 min (300,000 ms), 5 min - 1 hr (3,600,000 ms), or > 1 hr.
  IF v_cache_read > 0
     AND NEW.pricing_snapshot IS NOT NULL
     AND jsonb_typeof(NEW.pricing_snapshot->'cacheHitGapMs') = 'number' THEN
    v_gap_ms := (NEW.pricing_snapshot->>'cacheHitGapMs')::numeric;
    IF v_gap_ms >= 0 THEN
      IF v_gap_ms <= 300000 THEN
        v_cache_read_5m := v_cache_read;
      ELSIF v_gap_ms <= 3600000 THEN
        v_cache_read_1h := v_cache_read;
        v_long_cache_hit_call := 1;
      ELSE
        v_cache_read_over_1h := v_cache_read;
        v_long_cache_hit_call := 1;
      END IF;
    END IF;
  END IF;

  -- Record provider-confirmed 5m vs 1h cache write tokens when available
  -- (Anthropic, Amazon Bedrock, and OpenRouter Anthropic Messages).
  IF v_cache_write > 0 AND NEW.pricing_snapshot IS NOT NULL THEN
    IF jsonb_typeof(NEW.pricing_snapshot->'cacheWrite1hTokens') = 'number' THEN
      v_cache_write_1h := LEAST(
        v_cache_write,
        GREATEST(0, floor((NEW.pricing_snapshot->>'cacheWrite1hTokens')::numeric)::bigint)
      );
    END IF;
    IF jsonb_typeof(NEW.pricing_snapshot->'cacheWrite5mTokens') = 'number' THEN
      v_cache_write_5m := LEAST(
        v_cache_write - v_cache_write_1h,
        GREATEST(0, floor((NEW.pricing_snapshot->>'cacheWrite5mTokens')::numeric)::bigint)
      );
    END IF;
  END IF;

  INSERT INTO oao.model_usage_hourly (
    organization_id, project_id, bucket_hour, agent_id, model_preset, model_key, cache_write_ttl, shard,
    model_calls, failed_calls, runs_started,
    input_tokens, cache_read_tokens, cache_write_tokens, output_tokens,
    cost_microunits, unpriced_calls, priced_calls, cost_split_calls,
    provider_reported_calls, unavailable_usage_calls,
    input_cost_microunits, cache_read_cost_microunits, cache_write_cost_microunits, output_cost_microunits,
    cached_calls, estimated_cache_savings_microunits, cache_savings_calls, duration_ms,
    cache_read_5m_tokens, cache_read_1h_tokens, cache_read_over_1h_tokens, long_cache_hit_calls,
    cache_write_5m_tokens, cache_write_1h_tokens
  ) VALUES (
    NEW.organization_id, NEW.project_id, v_bucket_hour, v_agent_id, v_model_preset, NEW.model_key, v_ttl, v_shard,
    1, v_failed, v_run_delta,
    v_input, v_cache_read, v_cache_write, v_output,
    v_cost, v_unpriced, v_priced, v_cost_split_delta,
    v_provider_reported, v_unavailable,
    v_input_cost, v_cache_read_cost, v_cache_write_cost, v_output_cost,
    v_cached_call, v_savings_delta, v_savings_calls, v_duration_ms,
    v_cache_read_5m, v_cache_read_1h, v_cache_read_over_1h, v_long_cache_hit_call,
    v_cache_write_5m, v_cache_write_1h
  )
  ON CONFLICT (
    organization_id, project_id, bucket_hour, agent_id, model_preset, model_key, cache_write_ttl, shard
  ) DO UPDATE SET
    model_calls = oao.model_usage_hourly.model_calls + EXCLUDED.model_calls,
    failed_calls = oao.model_usage_hourly.failed_calls + EXCLUDED.failed_calls,
    runs_started = oao.model_usage_hourly.runs_started + EXCLUDED.runs_started,
    input_tokens = oao.model_usage_hourly.input_tokens + EXCLUDED.input_tokens,
    cache_read_tokens = oao.model_usage_hourly.cache_read_tokens + EXCLUDED.cache_read_tokens,
    cache_write_tokens = oao.model_usage_hourly.cache_write_tokens + EXCLUDED.cache_write_tokens,
    output_tokens = oao.model_usage_hourly.output_tokens + EXCLUDED.output_tokens,
    cost_microunits = oao.model_usage_hourly.cost_microunits + EXCLUDED.cost_microunits,
    unpriced_calls = oao.model_usage_hourly.unpriced_calls + EXCLUDED.unpriced_calls,
    priced_calls = oao.model_usage_hourly.priced_calls + EXCLUDED.priced_calls,
    cost_split_calls = oao.model_usage_hourly.cost_split_calls + EXCLUDED.cost_split_calls,
    provider_reported_calls = oao.model_usage_hourly.provider_reported_calls + EXCLUDED.provider_reported_calls,
    unavailable_usage_calls = oao.model_usage_hourly.unavailable_usage_calls + EXCLUDED.unavailable_usage_calls,
    input_cost_microunits = oao.model_usage_hourly.input_cost_microunits + EXCLUDED.input_cost_microunits,
    cache_read_cost_microunits = oao.model_usage_hourly.cache_read_cost_microunits + EXCLUDED.cache_read_cost_microunits,
    cache_write_cost_microunits = oao.model_usage_hourly.cache_write_cost_microunits + EXCLUDED.cache_write_cost_microunits,
    output_cost_microunits = oao.model_usage_hourly.output_cost_microunits + EXCLUDED.output_cost_microunits,
    cached_calls = oao.model_usage_hourly.cached_calls + EXCLUDED.cached_calls,
    estimated_cache_savings_microunits = oao.model_usage_hourly.estimated_cache_savings_microunits + EXCLUDED.estimated_cache_savings_microunits,
    cache_savings_calls = oao.model_usage_hourly.cache_savings_calls + EXCLUDED.cache_savings_calls,
    duration_ms = oao.model_usage_hourly.duration_ms + EXCLUDED.duration_ms,
    cache_read_5m_tokens = oao.model_usage_hourly.cache_read_5m_tokens + EXCLUDED.cache_read_5m_tokens,
    cache_read_1h_tokens = oao.model_usage_hourly.cache_read_1h_tokens + EXCLUDED.cache_read_1h_tokens,
    cache_read_over_1h_tokens = oao.model_usage_hourly.cache_read_over_1h_tokens + EXCLUDED.cache_read_over_1h_tokens,
    long_cache_hit_calls = oao.model_usage_hourly.long_cache_hit_calls + EXCLUDED.long_cache_hit_calls,
    cache_write_5m_tokens = oao.model_usage_hourly.cache_write_5m_tokens + EXCLUDED.cache_write_5m_tokens,
    cache_write_1h_tokens = oao.model_usage_hourly.cache_write_1h_tokens + EXCLUDED.cache_write_1h_tokens;

  INSERT INTO oao.model_usage_daily (
    organization_id, project_id, bucket_day, agent_id, model_preset, model_key, cache_write_ttl, shard,
    model_calls, failed_calls, runs_started,
    input_tokens, cache_read_tokens, cache_write_tokens, output_tokens,
    cost_microunits, unpriced_calls, priced_calls, cost_split_calls,
    provider_reported_calls, unavailable_usage_calls,
    input_cost_microunits, cache_read_cost_microunits, cache_write_cost_microunits, output_cost_microunits,
    cached_calls, estimated_cache_savings_microunits, cache_savings_calls, duration_ms,
    cache_read_5m_tokens, cache_read_1h_tokens, cache_read_over_1h_tokens, long_cache_hit_calls,
    cache_write_5m_tokens, cache_write_1h_tokens
  ) VALUES (
    NEW.organization_id, NEW.project_id, v_bucket_day, v_agent_id, v_model_preset, NEW.model_key, v_ttl, v_shard,
    1, v_failed, v_run_delta,
    v_input, v_cache_read, v_cache_write, v_output,
    v_cost, v_unpriced, v_priced, v_cost_split_delta,
    v_provider_reported, v_unavailable,
    v_input_cost, v_cache_read_cost, v_cache_write_cost, v_output_cost,
    v_cached_call, v_savings_delta, v_savings_calls, v_duration_ms,
    v_cache_read_5m, v_cache_read_1h, v_cache_read_over_1h, v_long_cache_hit_call,
    v_cache_write_5m, v_cache_write_1h
  )
  ON CONFLICT (
    organization_id, project_id, bucket_day, agent_id, model_preset, model_key, cache_write_ttl, shard
  ) DO UPDATE SET
    model_calls = oao.model_usage_daily.model_calls + EXCLUDED.model_calls,
    failed_calls = oao.model_usage_daily.failed_calls + EXCLUDED.failed_calls,
    runs_started = oao.model_usage_daily.runs_started + EXCLUDED.runs_started,
    input_tokens = oao.model_usage_daily.input_tokens + EXCLUDED.input_tokens,
    cache_read_tokens = oao.model_usage_daily.cache_read_tokens + EXCLUDED.cache_read_tokens,
    cache_write_tokens = oao.model_usage_daily.cache_write_tokens + EXCLUDED.cache_write_tokens,
    output_tokens = oao.model_usage_daily.output_tokens + EXCLUDED.output_tokens,
    cost_microunits = oao.model_usage_daily.cost_microunits + EXCLUDED.cost_microunits,
    unpriced_calls = oao.model_usage_daily.unpriced_calls + EXCLUDED.unpriced_calls,
    priced_calls = oao.model_usage_daily.priced_calls + EXCLUDED.priced_calls,
    cost_split_calls = oao.model_usage_daily.cost_split_calls + EXCLUDED.cost_split_calls,
    provider_reported_calls = oao.model_usage_daily.provider_reported_calls + EXCLUDED.provider_reported_calls,
    unavailable_usage_calls = oao.model_usage_daily.unavailable_usage_calls + EXCLUDED.unavailable_usage_calls,
    input_cost_microunits = oao.model_usage_daily.input_cost_microunits + EXCLUDED.input_cost_microunits,
    cache_read_cost_microunits = oao.model_usage_daily.cache_read_cost_microunits + EXCLUDED.cache_read_cost_microunits,
    cache_write_cost_microunits = oao.model_usage_daily.cache_write_cost_microunits + EXCLUDED.cache_write_cost_microunits,
    output_cost_microunits = oao.model_usage_daily.output_cost_microunits + EXCLUDED.output_cost_microunits,
    cached_calls = oao.model_usage_daily.cached_calls + EXCLUDED.cached_calls,
    estimated_cache_savings_microunits = oao.model_usage_daily.estimated_cache_savings_microunits + EXCLUDED.estimated_cache_savings_microunits,
    cache_savings_calls = oao.model_usage_daily.cache_savings_calls + EXCLUDED.cache_savings_calls,
    duration_ms = oao.model_usage_daily.duration_ms + EXCLUDED.duration_ms,
    cache_read_5m_tokens = oao.model_usage_daily.cache_read_5m_tokens + EXCLUDED.cache_read_5m_tokens,
    cache_read_1h_tokens = oao.model_usage_daily.cache_read_1h_tokens + EXCLUDED.cache_read_1h_tokens,
    cache_read_over_1h_tokens = oao.model_usage_daily.cache_read_over_1h_tokens + EXCLUDED.cache_read_over_1h_tokens,
    long_cache_hit_calls = oao.model_usage_daily.long_cache_hit_calls + EXCLUDED.long_cache_hit_calls,
    cache_write_5m_tokens = oao.model_usage_daily.cache_write_5m_tokens + EXCLUDED.cache_write_5m_tokens,
    cache_write_1h_tokens = oao.model_usage_daily.cache_write_1h_tokens + EXCLUDED.cache_write_1h_tokens;

  RETURN NULL;
END
$$;

CREATE OR REPLACE FUNCTION oao.iap_role_scopes(p_role text) RETURNS text[]
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog
AS $$
  SELECT CASE p_role
    WHEN 'owner' THEN ARRAY['*']
    WHEN 'viewer' THEN ARRAY['agent:read','skill:read','mcp:read','credential:read_metadata','session:read','run:read','delegation:read']
    WHEN 'member' THEN ARRAY['agent:read','agent:write','skill:read','skill:write','skill:bind','skill:revoke','mcp:read','mcp:execute','credential:read_metadata','session:read','session:write','run:create','run:read','run:cancel','tool_call:claim','tool_call:submit','approval:resolve','delegation:read','delegation:message','delegation:cancel']
    WHEN 'admin' THEN ARRAY['agent:read','agent:write','skill:read','skill:write','skill:bind','skill:revoke','mcp:read','mcp:write','mcp:discover','mcp:bind','mcp:execute','credential:read_metadata','credential:write','credential:rotate','credential:revoke','session:read','session:write','run:create','run:read','run:cancel','tool_call:claim','tool_call:submit','approval:resolve','delegation:read','delegation:message','delegation:cancel','audit:read','project:admin','completion:create']
  END;
$$;

ALTER TABLE oao.principals NO FORCE ROW LEVEL SECURITY;
ALTER TABLE oao.project_members NO FORCE ROW LEVEL SECURITY;
UPDATE oao.principals p SET scopes=array_append(p.scopes, 'completion:create')
FROM oao.project_members m
WHERE m.organization_id=p.organization_id AND m.project_id=p.project_id AND m.principal_id=p.id
  AND m.role='admin' AND p.kind='human' AND NOT (p.scopes && ARRAY['*','completion:create']);
ALTER TABLE oao.project_members FORCE ROW LEVEL SECURITY;
ALTER TABLE oao.principals FORCE ROW LEVEL SECURITY;
