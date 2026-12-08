-- Pre-aggregated hourly and daily model usage rollups per project.
-- Maintained incrementally on every model_invocations insert so project cost
-- and cache dashboards read O(buckets x active agent/model pairs) rows instead
-- of scanning raw model_invocations at thousands of agents per hour.
--
-- Rows are sharded across 4 live write buckets (0..3) keyed by run_id so
-- concurrent completions for the same agent/model/hour spread lock contention
-- across 4 rows while keeping read cardinality tiny. Shard 4 is reserved
-- exclusively for the one-time historical backfill in 0074 so the backfill
-- never touches or locks rows written by the live trigger.
--
-- This migration installs the tables and trigger in a short transaction so the
-- ShareRowExclusiveLock taken by CREATE TRIGGER commits immediately. Historical
-- invocations are backfilled in 0074_project_usage_rollups_backfill.sql without
-- blocking live inserts, using model_usage_rollup_live_handoff for exact
-- per-invocation deduplication across the handoff window.

SET LOCAL lock_timeout = '5s';

CREATE FUNCTION oao.extract_cache_write_ttl(
  p_snapshot jsonb,
  p_safe_request jsonb DEFAULT NULL
) RETURNS text
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT CASE
    WHEN p_snapshot->>'cacheWriteTtl' IN ('1h', '12h', '24h')
      THEN p_snapshot->>'cacheWriteTtl'
    WHEN p_safe_request->'modelLimits'->>'promptCacheTtl' IN ('1h', '12h', '24h')
      THEN p_safe_request->'modelLimits'->>'promptCacheTtl'
    ELSE 'default'
  END
$$;

CREATE FUNCTION oao.extract_invocation_cache_savings(
  p_input bigint,
  p_cache_read bigint,
  p_cache_write bigint,
  p_snapshot jsonb
) RETURNS bigint
LANGUAGE plpgsql IMMUTABLE PARALLEL SAFE AS $$
DECLARE
  v_cached_total numeric;
  v_input_rate numeric;
  v_cache_read_cost numeric;
  v_cache_write_cost numeric;
BEGIN
  v_cached_total := COALESCE(p_cache_read, 0)::numeric + COALESCE(p_cache_write, 0)::numeric;
  IF v_cached_total <= 0
     OR p_snapshot IS NULL
     OR jsonb_typeof(p_snapshot->'costByKind') <> 'object' THEN
    RETURN NULL;
  END IF;

  -- Require an explicit unrounded inputUsdPerMillion rate rather than dividing
  -- rounded inputMicrounits by tiny uncached token counts, which amplifies
  -- rounding errors across large cached prefixes. Calls without an explicit
  -- input rate remain counted in cached_calls and excluded from cache_savings_calls.
  IF jsonb_typeof(p_snapshot->'inputUsdPerMillion') <> 'number' THEN
    RETURN NULL;
  END IF;
  v_input_rate := (p_snapshot->>'inputUsdPerMillion')::numeric;
  IF v_input_rate < 0 THEN
    RETURN NULL;
  END IF;

  v_cache_read_cost := COALESCE(
    CASE
      WHEN jsonb_typeof(p_snapshot->'costByKind'->'cacheReadMicrounits') = 'number'
        THEN (p_snapshot->'costByKind'->>'cacheReadMicrounits')::numeric
    END,
    0
  );
  v_cache_write_cost := COALESCE(
    CASE
      WHEN jsonb_typeof(p_snapshot->'costByKind'->'cacheWriteMicrounits') = 'number'
        THEN (p_snapshot->'costByKind'->>'cacheWriteMicrounits')::numeric
    END,
    0
  );

  -- inputUsdPerMillion equals microunits per token (1 USD = 1,000,000 microunits).
  RETURN round((v_cached_total * v_input_rate) - (v_cache_read_cost + v_cache_write_cost))::bigint;
END
$$;

CREATE TABLE oao.model_usage_hourly (
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  bucket_hour timestamptz NOT NULL
    CHECK (bucket_hour = date_trunc('hour', bucket_hour AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'),
  agent_id uuid NOT NULL,
  model_preset text NOT NULL DEFAULT '',
  model_key text NOT NULL,
  cache_write_ttl text NOT NULL DEFAULT 'default'
    CHECK (cache_write_ttl IN ('default', '1h', '12h', '24h')),
  shard smallint NOT NULL CHECK (shard >= 0 AND shard < 5),
  model_calls bigint NOT NULL DEFAULT 0 CHECK (model_calls >= 0),
  failed_calls bigint NOT NULL DEFAULT 0 CHECK (failed_calls >= 0),
  runs_started bigint NOT NULL DEFAULT 0 CHECK (runs_started >= 0),
  input_tokens bigint NOT NULL DEFAULT 0 CHECK (input_tokens >= 0),
  cache_read_tokens bigint NOT NULL DEFAULT 0 CHECK (cache_read_tokens >= 0),
  cache_write_tokens bigint NOT NULL DEFAULT 0 CHECK (cache_write_tokens >= 0),
  output_tokens bigint NOT NULL DEFAULT 0 CHECK (output_tokens >= 0),
  cost_microunits bigint NOT NULL DEFAULT 0 CHECK (cost_microunits >= 0),
  unpriced_calls bigint NOT NULL DEFAULT 0 CHECK (unpriced_calls >= 0),
  priced_calls bigint NOT NULL DEFAULT 0 CHECK (priced_calls >= 0),
  cost_split_calls bigint NOT NULL DEFAULT 0 CHECK (cost_split_calls >= 0),
  provider_reported_calls bigint NOT NULL DEFAULT 0 CHECK (provider_reported_calls >= 0),
  unavailable_usage_calls bigint NOT NULL DEFAULT 0 CHECK (unavailable_usage_calls >= 0),
  input_cost_microunits bigint NOT NULL DEFAULT 0 CHECK (input_cost_microunits >= 0),
  cache_read_cost_microunits bigint NOT NULL DEFAULT 0 CHECK (cache_read_cost_microunits >= 0),
  cache_write_cost_microunits bigint NOT NULL DEFAULT 0 CHECK (cache_write_cost_microunits >= 0),
  output_cost_microunits bigint NOT NULL DEFAULT 0 CHECK (output_cost_microunits >= 0),
  cached_calls bigint NOT NULL DEFAULT 0 CHECK (cached_calls >= 0),
  estimated_cache_savings_microunits bigint NOT NULL DEFAULT 0,
  cache_savings_calls bigint NOT NULL DEFAULT 0 CHECK (cache_savings_calls >= 0),
  duration_ms bigint NOT NULL DEFAULT 0 CHECK (duration_ms >= 0),
  PRIMARY KEY (
    organization_id,
    project_id,
    bucket_hour,
    agent_id,
    model_preset,
    model_key,
    cache_write_ttl,
    shard
  ),
  FOREIGN KEY (organization_id, project_id)
    REFERENCES oao.projects (organization_id, id)
    ON DELETE CASCADE
);

CREATE INDEX model_usage_hourly_agent_idx
  ON oao.model_usage_hourly (organization_id, project_id, agent_id, bucket_hour);
CREATE INDEX model_usage_hourly_model_idx
  ON oao.model_usage_hourly (organization_id, project_id, model_key, bucket_hour);

CREATE TABLE oao.model_usage_daily (
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  bucket_day date NOT NULL,
  agent_id uuid NOT NULL,
  model_preset text NOT NULL DEFAULT '',
  model_key text NOT NULL,
  cache_write_ttl text NOT NULL DEFAULT 'default'
    CHECK (cache_write_ttl IN ('default', '1h', '12h', '24h')),
  shard smallint NOT NULL CHECK (shard >= 0 AND shard < 5),
  model_calls bigint NOT NULL DEFAULT 0 CHECK (model_calls >= 0),
  failed_calls bigint NOT NULL DEFAULT 0 CHECK (failed_calls >= 0),
  runs_started bigint NOT NULL DEFAULT 0 CHECK (runs_started >= 0),
  input_tokens bigint NOT NULL DEFAULT 0 CHECK (input_tokens >= 0),
  cache_read_tokens bigint NOT NULL DEFAULT 0 CHECK (cache_read_tokens >= 0),
  cache_write_tokens bigint NOT NULL DEFAULT 0 CHECK (cache_write_tokens >= 0),
  output_tokens bigint NOT NULL DEFAULT 0 CHECK (output_tokens >= 0),
  cost_microunits bigint NOT NULL DEFAULT 0 CHECK (cost_microunits >= 0),
  unpriced_calls bigint NOT NULL DEFAULT 0 CHECK (unpriced_calls >= 0),
  priced_calls bigint NOT NULL DEFAULT 0 CHECK (priced_calls >= 0),
  cost_split_calls bigint NOT NULL DEFAULT 0 CHECK (cost_split_calls >= 0),
  provider_reported_calls bigint NOT NULL DEFAULT 0 CHECK (provider_reported_calls >= 0),
  unavailable_usage_calls bigint NOT NULL DEFAULT 0 CHECK (unavailable_usage_calls >= 0),
  input_cost_microunits bigint NOT NULL DEFAULT 0 CHECK (input_cost_microunits >= 0),
  cache_read_cost_microunits bigint NOT NULL DEFAULT 0 CHECK (cache_read_cost_microunits >= 0),
  cache_write_cost_microunits bigint NOT NULL DEFAULT 0 CHECK (cache_write_cost_microunits >= 0),
  output_cost_microunits bigint NOT NULL DEFAULT 0 CHECK (output_cost_microunits >= 0),
  cached_calls bigint NOT NULL DEFAULT 0 CHECK (cached_calls >= 0),
  estimated_cache_savings_microunits bigint NOT NULL DEFAULT 0,
  cache_savings_calls bigint NOT NULL DEFAULT 0 CHECK (cache_savings_calls >= 0),
  duration_ms bigint NOT NULL DEFAULT 0 CHECK (duration_ms >= 0),
  PRIMARY KEY (
    organization_id,
    project_id,
    bucket_day,
    agent_id,
    model_preset,
    model_key,
    cache_write_ttl,
    shard
  ),
  FOREIGN KEY (organization_id, project_id)
    REFERENCES oao.projects (organization_id, id)
    ON DELETE CASCADE
);

CREATE INDEX model_usage_daily_agent_idx
  ON oao.model_usage_daily (organization_id, project_id, agent_id, bucket_day);
CREATE INDEX model_usage_daily_model_idx
  ON oao.model_usage_daily (organization_id, project_id, model_key, bucket_day);

-- Records invocation IDs rolled up during the handoff between 0073 (trigger
-- installation) and 0074 (non-blocking historical backfill) so every invocation
-- is counted at most once. 0074 replaces record_model_usage_rollup() so steady-
-- state inserts no longer write to this table.
CREATE TABLE oao.model_usage_rollup_live_handoff (
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  invocation_id uuid NOT NULL,
  PRIMARY KEY (organization_id, project_id, invocation_id),
  FOREIGN KEY (organization_id, project_id)
    REFERENCES oao.projects (organization_id, id)
    ON DELETE CASCADE
);

ALTER TABLE oao.model_usage_hourly ENABLE ROW LEVEL SECURITY;
ALTER TABLE oao.model_usage_hourly FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON oao.model_usage_hourly
  USING (organization_id = oao.current_organization_id() AND project_id = oao.current_project_id())
  WITH CHECK (organization_id = oao.current_organization_id() AND project_id = oao.current_project_id());

ALTER TABLE oao.model_usage_daily ENABLE ROW LEVEL SECURITY;
ALTER TABLE oao.model_usage_daily FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON oao.model_usage_daily
  USING (organization_id = oao.current_organization_id() AND project_id = oao.current_project_id())
  WITH CHECK (organization_id = oao.current_organization_id() AND project_id = oao.current_project_id());

ALTER TABLE oao.model_usage_rollup_live_handoff ENABLE ROW LEVEL SECURITY;
ALTER TABLE oao.model_usage_rollup_live_handoff FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON oao.model_usage_rollup_live_handoff
  USING (organization_id = oao.current_organization_id() AND project_id = oao.current_project_id())
  WITH CHECK (organization_id = oao.current_organization_id() AND project_id = oao.current_project_id());

GRANT SELECT, INSERT, UPDATE ON oao.model_usage_hourly, oao.model_usage_daily TO oao_app;
GRANT SELECT, INSERT ON oao.model_usage_rollup_live_handoff TO oao_app;

REVOKE ALL ON FUNCTION oao.extract_cache_write_ttl(jsonb,jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION oao.extract_invocation_cache_savings(bigint,bigint,bigint,jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION oao.extract_cache_write_ttl(jsonb,jsonb) TO oao_app;
GRANT EXECUTE ON FUNCTION oao.extract_invocation_cache_savings(bigint,bigint,bigint,jsonb) TO oao_app;

CREATE FUNCTION oao.record_model_usage_rollup() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  v_claimed uuid;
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
BEGIN
  -- Claim this invocation in the handoff table while 0074 backfills historical
  -- rows concurrently; if 0074 already claimed it, skip to avoid double-counting.
  INSERT INTO oao.model_usage_rollup_live_handoff (organization_id, project_id, invocation_id)
  VALUES (NEW.organization_id, NEW.project_id, NEW.id)
  ON CONFLICT (organization_id, project_id, invocation_id) DO NOTHING
  RETURNING invocation_id INTO v_claimed;

  IF v_claimed IS NULL THEN
    RETURN NULL;
  END IF;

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

  INSERT INTO oao.model_usage_hourly (
    organization_id, project_id, bucket_hour, agent_id, model_preset, model_key, cache_write_ttl, shard,
    model_calls, failed_calls, runs_started,
    input_tokens, cache_read_tokens, cache_write_tokens, output_tokens,
    cost_microunits, unpriced_calls, priced_calls, cost_split_calls,
    provider_reported_calls, unavailable_usage_calls,
    input_cost_microunits, cache_read_cost_microunits, cache_write_cost_microunits, output_cost_microunits,
    cached_calls, estimated_cache_savings_microunits, cache_savings_calls, duration_ms
  ) VALUES (
    NEW.organization_id, NEW.project_id, v_bucket_hour, v_agent_id, v_model_preset, NEW.model_key, v_ttl, v_shard,
    1, v_failed, v_run_delta,
    v_input, v_cache_read, v_cache_write, v_output,
    v_cost, v_unpriced, v_priced, v_cost_split_delta,
    v_provider_reported, v_unavailable,
    v_input_cost, v_cache_read_cost, v_cache_write_cost, v_output_cost,
    v_cached_call, v_savings_delta, v_savings_calls, v_duration_ms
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
    duration_ms = oao.model_usage_hourly.duration_ms + EXCLUDED.duration_ms;

  INSERT INTO oao.model_usage_daily (
    organization_id, project_id, bucket_day, agent_id, model_preset, model_key, cache_write_ttl, shard,
    model_calls, failed_calls, runs_started,
    input_tokens, cache_read_tokens, cache_write_tokens, output_tokens,
    cost_microunits, unpriced_calls, priced_calls, cost_split_calls,
    provider_reported_calls, unavailable_usage_calls,
    input_cost_microunits, cache_read_cost_microunits, cache_write_cost_microunits, output_cost_microunits,
    cached_calls, estimated_cache_savings_microunits, cache_savings_calls, duration_ms
  ) VALUES (
    NEW.organization_id, NEW.project_id, v_bucket_day, v_agent_id, v_model_preset, NEW.model_key, v_ttl, v_shard,
    1, v_failed, v_run_delta,
    v_input, v_cache_read, v_cache_write, v_output,
    v_cost, v_unpriced, v_priced, v_cost_split_delta,
    v_provider_reported, v_unavailable,
    v_input_cost, v_cache_read_cost, v_cache_write_cost, v_output_cost,
    v_cached_call, v_savings_delta, v_savings_calls, v_duration_ms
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
    duration_ms = oao.model_usage_daily.duration_ms + EXCLUDED.duration_ms;

  RETURN NULL;
END
$$;

REVOKE ALL ON FUNCTION oao.record_model_usage_rollup() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION oao.record_model_usage_rollup() TO oao_app;

CREATE TRIGGER model_invocations_usage_rollup
AFTER INSERT ON oao.model_invocations
FOR EACH ROW EXECUTE FUNCTION oao.record_model_usage_rollup();
