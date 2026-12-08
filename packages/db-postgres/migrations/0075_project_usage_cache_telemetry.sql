-- Incremental cache retention (idle-gap) and provider-reported 5m/1h cache write
-- telemetry for project usage dashboards.
--
-- All DDL here is metadata-only in PostgreSQL 11+ (fast DEFAULT 0, NOT VALID
-- check constraints that validate all future writes without scanning existing
-- rows under ACCESS EXCLUSIVE lock, nullable timestamp on session_summaries,
-- and CREATE OR REPLACE FUNCTION on the trigger function): no table rewrites,
-- no table scans, no backfill scan on model_invocations, and zero extra SQL
-- round trips on either the write path or dashboard read path.

SET LOCAL lock_timeout = '5s';

ALTER TABLE oao.session_summaries
  ADD COLUMN last_model_invocation_at timestamptz;

ALTER TABLE oao.model_usage_hourly
  ADD COLUMN cache_read_5m_tokens bigint NOT NULL DEFAULT 0,
  ADD COLUMN cache_read_1h_tokens bigint NOT NULL DEFAULT 0,
  ADD COLUMN cache_read_over_1h_tokens bigint NOT NULL DEFAULT 0,
  ADD COLUMN long_cache_hit_calls bigint NOT NULL DEFAULT 0,
  ADD COLUMN cache_write_5m_tokens bigint NOT NULL DEFAULT 0,
  ADD COLUMN cache_write_1h_tokens bigint NOT NULL DEFAULT 0,
  ADD CONSTRAINT model_usage_hourly_cache_telemetry_non_negative CHECK (
    cache_read_5m_tokens >= 0
    AND cache_read_1h_tokens >= 0
    AND cache_read_over_1h_tokens >= 0
    AND long_cache_hit_calls >= 0
    AND cache_write_5m_tokens >= 0
    AND cache_write_1h_tokens >= 0
  ) NOT VALID;

ALTER TABLE oao.model_usage_daily
  ADD COLUMN cache_read_5m_tokens bigint NOT NULL DEFAULT 0,
  ADD COLUMN cache_read_1h_tokens bigint NOT NULL DEFAULT 0,
  ADD COLUMN cache_read_over_1h_tokens bigint NOT NULL DEFAULT 0,
  ADD COLUMN long_cache_hit_calls bigint NOT NULL DEFAULT 0,
  ADD COLUMN cache_write_5m_tokens bigint NOT NULL DEFAULT 0,
  ADD COLUMN cache_write_1h_tokens bigint NOT NULL DEFAULT 0,
  ADD CONSTRAINT model_usage_daily_cache_telemetry_non_negative CHECK (
    cache_read_5m_tokens >= 0
    AND cache_read_1h_tokens >= 0
    AND cache_read_over_1h_tokens >= 0
    AND long_cache_hit_calls >= 0
    AND cache_write_5m_tokens >= 0
    AND cache_write_1h_tokens >= 0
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

  v_bucket_hour := date_trunc('hour', NEW.started_at AT TIME ZONE 'UTC') AT TIME ZONE 'UTC';
  v_bucket_day := (NEW.started_at AT TIME ZONE 'UTC')::date;
  v_shard := (hashtext(NEW.run_id::text) & 3)::smallint;
  v_ttl := oao.extract_cache_write_ttl(NEW.pricing_snapshot, NEW.safe_request);

  v_input := COALESCE(NEW.input_tokens, 0);
  v_cache_read := COALESCE(NEW.cache_read_tokens, 0);
  v_cache_write := COALESCE(NEW.cache_write_tokens, 0);
  v_output := COALESCE(NEW.output_tokens, 0);
  v_cost := COALESCE(NEW.cost_microunits, 0);
  v_failed := CASE WHEN NEW.status = 'failed' THEN 1 ELSE 0 END;
  -- Counts first model invocation attempts; approximate if concurrent calls both claim attempt = 1.
  v_run_delta := CASE WHEN NEW.attempt = 1 THEN 1 ELSE 0 END;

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
