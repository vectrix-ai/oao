import { COMPLETIONS_AGENT_ID } from "@oao/contracts";
import type {
  CostProvenance,
  ProjectUsage,
  ProjectUsageBucket,
  ProjectUsageDashboard,
  ProjectUsageDashboardAgentRow,
  ProjectUsageDashboardCacheTtlRow,
  ProjectUsageDashboardModelRow,
  ProjectUsageDashboardSeriesPoint,
  ProjectUsageGroup,
  PromptCacheTtlBucket,
  SessionUsage,
} from "@oao/contracts";
import type { PgClient } from "@oao/db-postgres";
import { publicValue } from "./http.js";

interface Tenant {
  readonly organizationId: string;
  readonly projectId: string;
}

type Window = readonly [start: number, end: number];

const DELEGATION_TOOLS = ["delegate_agent", "message_agent"];

/** How long at least one of the windows was open; parallel work counts once. */
export function mergedWindowMs(windows: readonly Window[]): number {
  const sorted = [...windows].sort((left, right) => left[0] - right[0]);
  let total = 0;
  let currentStart = 0;
  let currentEnd = Number.NEGATIVE_INFINITY;
  for (const [start, end] of sorted) {
    if (start > currentEnd) {
      if (currentEnd !== Number.NEGATIVE_INFINITY)
        total += currentEnd - currentStart;
      currentStart = start;
      currentEnd = end;
    } else if (end > currentEnd) {
      currentEnd = end;
    }
  }
  return currentEnd === Number.NEGATIVE_INFINITY
    ? total
    : total + currentEnd - currentStart;
}

/**
 * A model call that used tokens but has no price behind it. Calls recorded
 * before prices existed have no pricing source, so they count when their cost
 * is zero. A preset deliberately priced at zero does not.
 */
export const UNPRICED_INVOCATION_SQL = `(m.cost_microunits=0
  AND m.input_tokens+m.output_tokens+m.cache_read_tokens+m.cache_write_tokens>0
  AND COALESCE(m.pricing_snapshot->>'source','')<>'preset_price')`;

type CostByKind = NonNullable<SessionUsage["costByKind"]>;

interface Totals {
  modelCalls: number;
  inputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  costMicrounits: number;
  unpricedCalls: number;
  /** Null once a charged call has no split: calls made before splits were recorded. */
  costByKind: CostByKind | null;
}

const emptyTotals = (): Totals => ({
  modelCalls: 0,
  inputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  outputTokens: 0,
  costMicrounits: 0,
  unpricedCalls: 0,
  costByKind: {
    inputMicrounits: 0,
    cacheReadMicrounits: 0,
    cacheWriteMicrounits: 0,
    outputMicrounits: 0,
  },
});

interface InvocationRow {
  readonly session_id: string;
  readonly agent_id: string;
  readonly model_preset: string | null;
  readonly model_key: string;
  readonly input_tokens: number;
  readonly cache_read_tokens: number;
  readonly cache_write_tokens: number;
  readonly output_tokens: number;
  readonly cost_microunits: number;
  readonly usage_source: string;
  readonly unpriced: boolean;
  readonly cost_by_kind: CostByKind | null;
  readonly cache_hit_gap_ms: number | null;
  readonly cache_write_5m_tokens: number | null;
  readonly cache_write_1h_tokens: number | null;
  readonly started_at: Date | null;
  readonly completed_at: Date | null;
}

const FIVE_MINUTES_MS = 300_000;
const ONE_HOUR_MS = 3_600_000;

interface CacheRetentionTotals {
  cacheRead5mTokens: number;
  cacheRead1hTokens: number;
  cacheReadOver1hTokens: number;
  longCacheHitCalls: number;
  cacheWrite5mTokens: number;
  cacheWrite1hTokens: number;
}

const emptyCacheRetentionTotals = (): CacheRetentionTotals => ({
  cacheRead5mTokens: 0,
  cacheRead1hTokens: 0,
  cacheReadOver1hTokens: 0,
  longCacheHitCalls: 0,
  cacheWrite5mTokens: 0,
  cacheWrite1hTokens: 0,
});

function addCacheRetention(
  target: CacheRetentionTotals,
  row: InvocationRow,
): void {
  if (
    row.cache_read_tokens > 0 &&
    row.cache_hit_gap_ms !== null &&
    Number.isFinite(row.cache_hit_gap_ms) &&
    row.cache_hit_gap_ms >= 0
  ) {
    if (row.cache_hit_gap_ms <= FIVE_MINUTES_MS) {
      target.cacheRead5mTokens += row.cache_read_tokens;
    } else if (row.cache_hit_gap_ms <= ONE_HOUR_MS) {
      target.cacheRead1hTokens += row.cache_read_tokens;
      target.longCacheHitCalls += 1;
    } else {
      target.cacheReadOver1hTokens += row.cache_read_tokens;
      target.longCacheHitCalls += 1;
    }
  }
  if (row.cache_write_tokens > 0) {
    const write1h =
      row.cache_write_1h_tokens !== null &&
      Number.isFinite(row.cache_write_1h_tokens)
        ? Math.min(
            row.cache_write_tokens,
            Math.max(0, Math.floor(row.cache_write_1h_tokens)),
          )
        : 0;
    const write5m =
      row.cache_write_5m_tokens !== null &&
      Number.isFinite(row.cache_write_5m_tokens)
        ? Math.min(
            row.cache_write_tokens - write1h,
            Math.max(0, Math.floor(row.cache_write_5m_tokens)),
          )
        : 0;
    target.cacheWrite1hTokens += write1h;
    target.cacheWrite5mTokens += write5m;
  }
}

function add(totals: Totals, row: InvocationRow): void {
  totals.modelCalls += 1;
  totals.inputTokens += row.input_tokens;
  totals.cacheReadTokens += row.cache_read_tokens;
  totals.cacheWriteTokens += row.cache_write_tokens;
  totals.outputTokens += row.output_tokens;
  totals.costMicrounits += row.cost_microunits;
  if (row.unpriced) totals.unpricedCalls += 1;
  if (row.cost_by_kind && totals.costByKind)
    totals.costByKind = {
      inputMicrounits:
        totals.costByKind.inputMicrounits + row.cost_by_kind.inputMicrounits,
      cacheReadMicrounits:
        totals.costByKind.cacheReadMicrounits +
        row.cost_by_kind.cacheReadMicrounits,
      cacheWriteMicrounits:
        totals.costByKind.cacheWriteMicrounits +
        row.cost_by_kind.cacheWriteMicrounits,
      outputMicrounits:
        totals.costByKind.outputMicrounits + row.cost_by_kind.outputMicrounits,
    };
  else if (row.cost_microunits > 0) totals.costByKind = null;
}

function callWindow(row: InvocationRow): Window | null {
  if (!row.started_at || !row.completed_at) return null;
  return [row.started_at.getTime(), row.completed_at.getTime()];
}

function provenance(rows: readonly InvocationRow[]): CostProvenance {
  if (rows.every((row) => row.usage_source === "unavailable"))
    return "unavailable";
  if (rows.some((row) => row.unpriced)) return "unpriced";
  return rows.every((row) => row.usage_source === "provider_reported")
    ? "provider_observed"
    : "estimated";
}

/**
 * What a session and the delegates it started used and cost. Null when the
 * session does not exist in this project.
 */
export async function readSessionUsage(
  transaction: PgClient,
  tenant: Tenant,
  sessionId: string,
): Promise<SessionUsage | null> {
  const scope = [tenant.organizationId, tenant.projectId];
  const sessions = await transaction.query<{
    readonly id: string;
    readonly agent_id: string;
    readonly agent_name: string;
  }>(
    `WITH RECURSIVE tree(session_id) AS (
       SELECT s.id FROM oao.sessions s
        WHERE s.organization_id=$1 AND s.project_id=$2 AND s.id=$3
       UNION
       SELECT relation.child_session_id
         FROM oao.agent_delegations relation
         JOIN tree ON relation.parent_session_id=tree.session_id
        WHERE relation.organization_id=$1 AND relation.project_id=$2
     )
     SELECT s.id,d.id AS agent_id,d.name AS agent_name
       FROM tree
       JOIN oao.sessions s
         ON s.organization_id=$1 AND s.project_id=$2 AND s.id=tree.session_id
       JOIN oao.agent_versions v
         ON v.organization_id=s.organization_id AND v.project_id=s.project_id
        AND v.id=s.agent_version_id
       JOIN oao.agent_definitions d
         ON d.organization_id=v.organization_id AND d.project_id=v.project_id
        AND d.id=v.agent_definition_id`,
    [...scope, sessionId],
  );
  if (sessions.rows.length === 0) return null;
  const sessionIds = sessions.rows.map((row) => row.id);
  const treeScope = [...scope, sessionIds];

  const invocations = await transaction.query<InvocationRow>(
    `SELECT r.session_id,d.id AS agent_id,v.config->>'modelPreset' AS model_preset,
            m.model_key,
            m.input_tokens::float8 AS input_tokens,
            m.cache_read_tokens::float8 AS cache_read_tokens,
            m.cache_write_tokens::float8 AS cache_write_tokens,
            m.output_tokens::float8 AS output_tokens,
            m.cost_microunits::float8 AS cost_microunits,
            m.usage_source,${UNPRICED_INVOCATION_SQL} AS unpriced,
            m.pricing_snapshot->'costByKind' AS cost_by_kind,
            CASE
              WHEN jsonb_typeof(m.pricing_snapshot->'cacheHitGapMs') = 'number'
                THEN (m.pricing_snapshot->>'cacheHitGapMs')::float8
            END AS cache_hit_gap_ms,
            CASE
              WHEN jsonb_typeof(m.pricing_snapshot->'cacheWrite5mTokens') = 'number'
                THEN (m.pricing_snapshot->>'cacheWrite5mTokens')::float8
            END AS cache_write_5m_tokens,
            CASE
              WHEN jsonb_typeof(m.pricing_snapshot->'cacheWrite1hTokens') = 'number'
                THEN (m.pricing_snapshot->>'cacheWrite1hTokens')::float8
            END AS cache_write_1h_tokens,
            m.started_at,m.completed_at
       FROM oao.model_invocations m
       JOIN oao.runs r
         ON r.organization_id=m.organization_id AND r.project_id=m.project_id
        AND r.id=m.run_id
       JOIN oao.agent_versions v
         ON v.organization_id=r.organization_id AND v.project_id=r.project_id
        AND v.id=r.agent_version_id
       JOIN oao.agent_definitions d
         ON d.organization_id=v.organization_id AND d.project_id=v.project_id
        AND d.id=v.agent_definition_id
      WHERE r.organization_id=$1 AND r.project_id=$2
        AND r.session_id=ANY($3::uuid[])`,
    treeScope,
  );
  const runs = await transaction.query<{
    readonly created_at: Date;
    readonly admitted_at: Date | null;
    readonly settled_at: Date | null;
  }>(
    `SELECT created_at,admitted_at,settled_at FROM oao.runs
      WHERE organization_id=$1 AND project_id=$2 AND session_id=ANY($3::uuid[])`,
    treeScope,
  );
  // Sandbox tools are recorded as commands and everything else as tool calls.
  // A delegate's tool call only waits for the child session, whose work is
  // already in this tree, and an approval wait is a person, not a tool.
  const toolRuns = await transaction.query<{
    readonly started_at: Date;
    readonly completed_at: Date;
  }>(
    `SELECT COALESCE(a.resolved_at,c.created_at) AS started_at,
            c.updated_at AS completed_at
       FROM oao.tool_calls c
       JOIN oao.runs r
         ON r.organization_id=c.organization_id AND r.project_id=c.project_id
        AND r.id=c.run_id
       LEFT JOIN oao.approvals a
         ON a.organization_id=c.organization_id AND a.project_id=c.project_id
        AND a.tool_call_id=c.id
      WHERE r.organization_id=$1 AND r.project_id=$2
        AND r.session_id=ANY($3::uuid[]) AND c.stage='result_committed'
        AND c.tool_name<>ALL($4::text[])
     UNION ALL
     SELECT command.started_at,command.completed_at
       FROM oao.sandbox_commands command
       JOIN oao.runs r
         ON r.organization_id=command.organization_id
        AND r.project_id=command.project_id AND r.id=command.run_id
      WHERE r.organization_id=$1 AND r.project_id=$2
        AND r.session_id=ANY($3::uuid[])
        AND command.started_at IS NOT NULL AND command.completed_at IS NOT NULL`,
    [...treeScope, DELEGATION_TOOLS],
  );

  const totals = emptyTotals();
  const cacheRetention = emptyCacheRetentionTotals();
  const byAgent = new Map<
    string,
    {
      name: string;
      sessions: Set<string>;
      totals: Totals;
      windows: Window[];
    }
  >();
  for (const session of sessions.rows) {
    const agent = byAgent.get(session.agent_id) ?? {
      name: session.agent_name,
      sessions: new Set<string>(),
      totals: emptyTotals(),
      windows: [],
    };
    agent.sessions.add(session.id);
    byAgent.set(session.agent_id, agent);
  }
  const byModel = new Map<
    string,
    {
      preset: string | null;
      model: string;
      totals: Totals;
      windows: Window[];
    }
  >();
  const modelWindows: Window[] = [];
  for (const row of invocations.rows) {
    add(totals, row);
    addCacheRetention(cacheRetention, row);
    const window = callWindow(row);
    if (window) modelWindows.push(window);
    // A run's agent version can differ from the session's latest, so an
    // invocation's agent may not be among the sessions' agents.
    const agent = byAgent.get(row.agent_id);
    if (agent) {
      add(agent.totals, row);
      if (window) agent.windows.push(window);
    }
    const modelKey = `${row.model_preset ?? ""}\u0000${row.model_key}`;
    const model = byModel.get(modelKey) ?? {
      preset: row.model_preset,
      model: row.model_key,
      totals: emptyTotals(),
      windows: [],
    };
    add(model.totals, row);
    if (window) model.windows.push(window);
    byModel.set(modelKey, model);
  }

  const now = Date.now();
  const starts = runs.rows.map((run) => run.created_at.getTime());
  const ends = runs.rows.map((run) => run.settled_at?.getTime() ?? now);
  const running = runs.rows.some((run) => !run.settled_at);
  const startedAt = starts.length > 0 ? Math.min(...starts) : null;
  const endedAt = ends.length > 0 ? Math.max(...ends) : null;

  const byCost = <T extends { readonly costMicrounits: number }>(
    left: T,
    right: T,
  ) => right.costMicrounits - left.costMicrounits;
  return {
    sessionId,
    sessionCount: sessions.rows.length,
    costProvenance: provenance(invocations.rows),
    ...totals,
    ...cacheRetention,
    time: {
      startedAt: startedAt === null ? null : new Date(startedAt).toISOString(),
      completedAt:
        endedAt === null || running ? null : new Date(endedAt).toISOString(),
      wallMs: startedAt === null || endedAt === null ? 0 : endedAt - startedAt,
      activeMs: mergedWindowMs(
        runs.rows.flatMap((run): Window[] =>
          run.admitted_at
            ? [[run.admitted_at.getTime(), run.settled_at?.getTime() ?? now]]
            : [],
        ),
      ),
      modelMs: mergedWindowMs(modelWindows),
      toolMs: mergedWindowMs(
        toolRuns.rows.map((tool): Window => [
          tool.started_at.getTime(),
          tool.completed_at.getTime(),
        ]),
      ),
    },
    byAgent: [...byAgent.entries()]
      .map(([agentId, agent]) => ({
        agentId,
        agentName: agent.name,
        sessionCount: agent.sessions.size,
        modelMs: mergedWindowMs(agent.windows),
        ...agent.totals,
      }))
      .sort(byCost),
    byModel: [...byModel.values()]
      .map((model) => ({
        modelPreset: model.preset,
        model: model.model,
        modelMs: mergedWindowMs(model.windows),
        ...model.totals,
      }))
      .sort(byCost),
  };
}

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const DASHBOARD_BREAKDOWN_LIMIT = 50;
const DASHBOARD_MODEL_OPTIONS_LIMIT = 200;
const TTL_ORDER: readonly PromptCacheTtlBucket[] = [
  "default",
  "1h",
  "12h",
  "24h",
];

function floorUtcHour(date: Date): Date {
  return new Date(Math.floor(date.getTime() / HOUR_MS) * HOUR_MS);
}

function ceilUtcHour(date: Date): Date {
  return new Date(Math.ceil(date.getTime() / HOUR_MS) * HOUR_MS);
}

function floorUtcDay(date: Date): Date {
  return new Date(Math.floor(date.getTime() / DAY_MS) * DAY_MS);
}

function ceilUtcDay(date: Date): Date {
  return new Date(Math.ceil(date.getTime() / DAY_MS) * DAY_MS);
}

function utcDayString(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function utcHourLabel(date: Date): string {
  return `${date.toISOString().slice(0, 13).replace("T", " ")}:00`;
}

const GROUPS: Readonly<
  Record<ProjectUsageGroup, { readonly key: string; readonly label: string }>
> = {
  hour: {
    key: `to_char(m.started_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:00:00Z')`,
    label: `to_char(m.started_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:00:00Z')`,
  },
  day: {
    key: `to_char(m.started_at AT TIME ZONE 'UTC','YYYY-MM-DD')`,
    label: `to_char(m.started_at AT TIME ZONE 'UTC','YYYY-MM-DD')`,
  },
  agent: {
    key: `COALESCE(d.id::text,'${COMPLETIONS_AGENT_ID}')`,
    label: "COALESCE(max(d.name),'Completions')",
  },
  model: { key: "m.model_key", label: "m.model_key" },
};

const AGGREGATES = `count(DISTINCT r.session_id)::int AS session_count,
  count(*)::int AS model_calls,
  COALESCE(sum(m.input_tokens),0)::float8 AS input_tokens,
  COALESCE(sum(m.cache_read_tokens),0)::float8 AS cache_read_tokens,
  COALESCE(sum(m.cache_write_tokens),0)::float8 AS cache_write_tokens,
  COALESCE(sum(m.output_tokens),0)::float8 AS output_tokens,
  COALESCE(sum(m.cost_microunits),0)::float8 AS cost_microunits,
  (count(*) FILTER (WHERE ${UNPRICED_INVOCATION_SQL}))::int AS unpriced_calls`;

const FROM_INVOCATIONS = `FROM oao.model_invocations m
  LEFT JOIN oao.runs r
    ON r.organization_id=m.organization_id AND r.project_id=m.project_id
   AND r.id=m.run_id
  LEFT JOIN oao.agent_versions v
    ON v.organization_id=r.organization_id AND v.project_id=r.project_id
   AND v.id=r.agent_version_id
  LEFT JOIN oao.agent_definitions d
    ON d.organization_id=v.organization_id AND d.project_id=v.project_id
   AND d.id=v.agent_definition_id
 WHERE m.organization_id=$1 AND m.project_id=$2
   AND (m.run_id IS NULL OR d.id IS NOT NULL) AND m.started_at>=$3 AND m.started_at<$4`;

/** A project's model usage over a period, one row per hour, day, agent, or model. */
export async function readProjectUsage(
  transaction: PgClient,
  tenant: Tenant,
  input: {
    readonly from: Date;
    readonly to: Date;
    readonly groupBy: ProjectUsageGroup;
  },
): Promise<ProjectUsage> {
  const values = [
    tenant.organizationId,
    tenant.projectId,
    input.from,
    input.to,
  ];
  const group = GROUPS[input.groupBy];
  const groups = await transaction.query(
    `SELECT ${group.key} AS key,${group.label} AS label,${AGGREGATES}
       ${FROM_INVOCATIONS}
      GROUP BY ${group.key}
      ORDER BY ${
        input.groupBy === "day" || input.groupBy === "hour"
          ? "1 DESC"
          : "cost_microunits DESC,1"
      }`,
    values,
  );
  const totals = await transaction.query(
    `SELECT ${AGGREGATES} ${FROM_INVOCATIONS}`,
    values,
  );
  return {
    from: input.from.toISOString(),
    to: input.to.toISOString(),
    groupBy: input.groupBy,
    totals: publicValue(totals.rows[0]) as ProjectUsage["totals"],
    data: groups.rows.map(publicValue) as unknown as ProjectUsage["data"],
  };
}

interface RollupAggregateRow {
  readonly runs_started: number;
  readonly model_calls: number;
  readonly failed_calls: number;
  readonly input_tokens: number;
  readonly cache_read_tokens: number;
  readonly cache_write_tokens: number;
  readonly output_tokens: number;
  readonly cost_microunits: number;
  readonly unpriced_calls: number;
  readonly priced_calls: number;
  readonly cost_split_calls: number;
  readonly input_cost_microunits: number;
  readonly cache_read_cost_microunits: number;
  readonly cache_write_cost_microunits: number;
  readonly output_cost_microunits: number;
  readonly cached_calls: number;
  readonly estimated_cache_savings_microunits: number;
  readonly cache_savings_calls: number;
  readonly duration_ms: number;
  readonly cache_read_5m_tokens: number;
  readonly cache_read_1h_tokens: number;
  readonly cache_read_over_1h_tokens: number;
  readonly long_cache_hit_calls: number;
  readonly cache_write_5m_tokens: number;
  readonly cache_write_1h_tokens: number;
}

const DASHBOARD_ROLLUP_COLUMNS = `
  COALESCE(sum(u.runs_started),0)::float8 AS runs_started,
  COALESCE(sum(u.model_calls),0)::float8 AS model_calls,
  COALESCE(sum(u.failed_calls),0)::float8 AS failed_calls,
  COALESCE(sum(u.input_tokens),0)::float8 AS input_tokens,
  COALESCE(sum(u.cache_read_tokens),0)::float8 AS cache_read_tokens,
  COALESCE(sum(u.cache_write_tokens),0)::float8 AS cache_write_tokens,
  COALESCE(sum(u.output_tokens),0)::float8 AS output_tokens,
  COALESCE(sum(u.cost_microunits),0)::float8 AS cost_microunits,
  COALESCE(sum(u.unpriced_calls),0)::float8 AS unpriced_calls,
  COALESCE(sum(u.priced_calls),0)::float8 AS priced_calls,
  COALESCE(sum(u.cost_split_calls),0)::float8 AS cost_split_calls,
  COALESCE(sum(u.input_cost_microunits),0)::float8 AS input_cost_microunits,
  COALESCE(sum(u.cache_read_cost_microunits),0)::float8 AS cache_read_cost_microunits,
  COALESCE(sum(u.cache_write_cost_microunits),0)::float8 AS cache_write_cost_microunits,
  COALESCE(sum(u.output_cost_microunits),0)::float8 AS output_cost_microunits,
  COALESCE(sum(u.cached_calls),0)::float8 AS cached_calls,
  COALESCE(sum(u.estimated_cache_savings_microunits),0)::float8 AS estimated_cache_savings_microunits,
  COALESCE(sum(u.cache_savings_calls),0)::float8 AS cache_savings_calls,
  COALESCE(sum(u.duration_ms),0)::float8 AS duration_ms,
  COALESCE(sum(u.cache_read_5m_tokens),0)::float8 AS cache_read_5m_tokens,
  COALESCE(sum(u.cache_read_1h_tokens),0)::float8 AS cache_read_1h_tokens,
  COALESCE(sum(u.cache_read_over_1h_tokens),0)::float8 AS cache_read_over_1h_tokens,
  COALESCE(sum(u.long_cache_hit_calls),0)::float8 AS long_cache_hit_calls,
  COALESCE(sum(u.cache_write_5m_tokens),0)::float8 AS cache_write_5m_tokens,
  COALESCE(sum(u.cache_write_1h_tokens),0)::float8 AS cache_write_1h_tokens`;

function toCacheRetentionTelemetry(row: RollupAggregateRow) {
  return {
    cacheRead5mTokens: row.cache_read_5m_tokens,
    cacheRead1hTokens: row.cache_read_1h_tokens,
    cacheReadOver1hTokens: row.cache_read_over_1h_tokens,
    longCacheHitCalls: row.long_cache_hit_calls,
    cacheWrite5mTokens: row.cache_write_5m_tokens,
    cacheWrite1hTokens: row.cache_write_1h_tokens,
  };
}

function toDashboardMetrics(row: RollupAggregateRow) {
  const totalPromptTokens =
    row.input_tokens + row.cache_read_tokens + row.cache_write_tokens;
  const cacheHitRate =
    totalPromptTokens > 0 ? row.cache_read_tokens / totalPromptTokens : null;
  const costByKind: CostByKind | null =
    row.priced_calls === row.cost_split_calls
      ? {
          inputMicrounits: row.input_cost_microunits,
          cacheReadMicrounits: row.cache_read_cost_microunits,
          cacheWriteMicrounits: row.cache_write_cost_microunits,
          outputMicrounits: row.output_cost_microunits,
        }
      : null;
  const estimatedCacheSavingsMicrounits =
    row.cache_savings_calls > 0 ? row.estimated_cache_savings_microunits : null;
  return {
    modelCalls: row.model_calls,
    failedCalls: row.failed_calls,
    inputTokens: row.input_tokens,
    cacheReadTokens: row.cache_read_tokens,
    cacheWriteTokens: row.cache_write_tokens,
    outputTokens: row.output_tokens,
    cacheHitRate,
    costMicrounits: row.cost_microunits,
    costByKind,
    cachedCalls: row.cached_calls,
    cacheSavingsCalls: row.cache_savings_calls,
    estimatedCacheSavingsMicrounits,
    unpricedCalls: row.unpriced_calls,
    ...toCacheRetentionTelemetry(row),
  };
}

const ZERO_ROLLUP: RollupAggregateRow = {
  runs_started: 0,
  model_calls: 0,
  failed_calls: 0,
  input_tokens: 0,
  cache_read_tokens: 0,
  cache_write_tokens: 0,
  output_tokens: 0,
  cost_microunits: 0,
  unpriced_calls: 0,
  priced_calls: 0,
  cost_split_calls: 0,
  input_cost_microunits: 0,
  cache_read_cost_microunits: 0,
  cache_write_cost_microunits: 0,
  output_cost_microunits: 0,
  cached_calls: 0,
  estimated_cache_savings_microunits: 0,
  cache_savings_calls: 0,
  duration_ms: 0,
  cache_read_5m_tokens: 0,
  cache_read_1h_tokens: 0,
  cache_read_over_1h_tokens: 0,
  long_cache_hit_calls: 0,
  cache_write_5m_tokens: 0,
  cache_write_1h_tokens: 0,
};

/**
 * Reads pre-aggregated project cost and prompt cache metrics directly from
 * `oao.model_usage_hourly` or `oao.model_usage_daily` (never scanning raw
 * `oao.model_invocations`), scaling cleanly to thousands of agents per hour.
 */
export async function readProjectUsageDashboard(
  transaction: PgClient,
  tenant: Tenant,
  input: {
    readonly from: Date;
    readonly to: Date;
    readonly bucket: ProjectUsageBucket;
    readonly agentId?: string | null;
    readonly model?: string | null;
  },
): Promise<ProjectUsageDashboard> {
  const isHourly = input.bucket === "hour";
  const alignedFrom = isHourly
    ? floorUtcHour(input.from)
    : floorUtcDay(input.from);
  const rawAlignedTo = isHourly ? ceilUtcHour(input.to) : ceilUtcDay(input.to);
  const stepMs = isHourly ? HOUR_MS : DAY_MS;
  const alignedTo =
    rawAlignedTo.getTime() <= alignedFrom.getTime()
      ? new Date(alignedFrom.getTime() + stepMs)
      : rawAlignedTo;

  const table = isHourly ? "oao.model_usage_hourly" : "oao.model_usage_daily";
  const timeCol = isHourly ? "u.bucket_hour" : "u.bucket_day";
  const baseParams: unknown[] = [
    tenant.organizationId,
    tenant.projectId,
    isHourly ? alignedFrom : utcDayString(alignedFrom),
    isHourly ? alignedTo : utcDayString(alignedTo),
  ];
  const baseConditions = [
    "u.organization_id=$1",
    "u.project_id=$2",
    `${timeCol}>=${isHourly ? "$3" : "$3::date"}`,
    `${timeCol}<${isHourly ? "$4" : "$4::date"}`,
  ];
  const agentId = input.agentId ?? null;
  const model = input.model ?? null;
  const agentParams = [...baseParams];
  const agentConditions = [...baseConditions];
  if (agentId) {
    agentParams.push(agentId);
    agentConditions.push(`u.agent_id=$${agentParams.length}`);
  }
  const params = [...agentParams];
  const conditions = [...agentConditions];
  if (model) {
    params.push(model);
    conditions.push(`u.model_key=$${params.length}`);
  }
  const where = `WHERE ${conditions.join(" AND ")}`;

  const seriesResult = await transaction.query<
    RollupAggregateRow & { readonly bucket_start: string }
  >(
    `SELECT ${
      isHourly
        ? `to_char(u.bucket_hour AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:00:00.000Z')`
        : `to_char(u.bucket_day,'YYYY-MM-DD') || 'T00:00:00.000Z'`
    } AS bucket_start,${DASHBOARD_ROLLUP_COLUMNS}
       FROM ${table} u
       ${where}
      GROUP BY ${timeCol}
      ORDER BY ${timeCol} ASC`,
    params,
  );
  const ttlResult = await transaction.query<
    RollupAggregateRow & { readonly cache_write_ttl: PromptCacheTtlBucket }
  >(
    `SELECT u.cache_write_ttl,${DASHBOARD_ROLLUP_COLUMNS}
       FROM ${table} u
       ${where}
      GROUP BY u.cache_write_ttl`,
    params,
  );
  const agentResult = await transaction.query<
    RollupAggregateRow & {
      readonly agent_id: string;
      readonly agent_name: string;
    }
  >(
    `SELECT u.agent_id,
            CASE WHEN u.agent_id='${COMPLETIONS_AGENT_ID}' THEN 'Completions' ELSE COALESCE(max(d.name), u.agent_id::text) END AS agent_name,
            ${DASHBOARD_ROLLUP_COLUMNS}
       FROM ${table} u
       LEFT JOIN oao.agent_definitions d
         ON d.organization_id=u.organization_id
        AND d.project_id=u.project_id
        AND d.id=u.agent_id
       ${where}
      GROUP BY u.agent_id
      ORDER BY cost_microunits DESC, model_calls DESC, u.agent_id ASC
      LIMIT ${DASHBOARD_BREAKDOWN_LIMIT}`,
    params,
  );
  const modelResult = await transaction.query<
    RollupAggregateRow & {
      readonly model_preset: string | null;
      readonly model_key: string;
    }
  >(
    `SELECT NULLIF(u.model_preset, '') AS model_preset,
            u.model_key,
            ${DASHBOARD_ROLLUP_COLUMNS}
       FROM ${table} u
       ${where}
      GROUP BY u.model_preset, u.model_key
      ORDER BY cost_microunits DESC, model_calls DESC, u.model_key ASC
      LIMIT ${DASHBOARD_BREAKDOWN_LIMIT}`,
    params,
  );
  // Distinct models active in this period and agent filter regardless of the
  // active model filter or top-50 spend breakdown limit, so filter pickers stay navigable.
  const availableModelsResult = await transaction.query<{
    readonly model_key: string;
  }>(
    `SELECT DISTINCT u.model_key
       FROM ${table} u
      WHERE ${agentConditions.join(" AND ")}
      ORDER BY u.model_key ASC
      LIMIT ${DASHBOARD_MODEL_OPTIONS_LIMIT}`,
    agentParams,
  );

  // Every rollup row has a cache_write_ttl in ('default','1h','12h','24h'), so
  // summing ttlResult yields the exact period summary with no extra DB query.
  const totalAgg: {
    -readonly [K in keyof RollupAggregateRow]: number;
  } = { ...ZERO_ROLLUP };
  const ttlByKey = new Map<PromptCacheTtlBucket, RollupAggregateRow>();
  for (const row of ttlResult.rows) {
    ttlByKey.set(row.cache_write_ttl, row);
    totalAgg.runs_started += row.runs_started;
    totalAgg.model_calls += row.model_calls;
    totalAgg.failed_calls += row.failed_calls;
    totalAgg.input_tokens += row.input_tokens;
    totalAgg.cache_read_tokens += row.cache_read_tokens;
    totalAgg.cache_write_tokens += row.cache_write_tokens;
    totalAgg.output_tokens += row.output_tokens;
    totalAgg.cost_microunits += row.cost_microunits;
    totalAgg.unpriced_calls += row.unpriced_calls;
    totalAgg.priced_calls += row.priced_calls;
    totalAgg.cost_split_calls += row.cost_split_calls;
    totalAgg.input_cost_microunits += row.input_cost_microunits;
    totalAgg.cache_read_cost_microunits += row.cache_read_cost_microunits;
    totalAgg.cache_write_cost_microunits += row.cache_write_cost_microunits;
    totalAgg.output_cost_microunits += row.output_cost_microunits;
    totalAgg.cached_calls += row.cached_calls;
    totalAgg.estimated_cache_savings_microunits +=
      row.estimated_cache_savings_microunits;
    totalAgg.cache_savings_calls += row.cache_savings_calls;
    totalAgg.duration_ms += row.duration_ms;
    totalAgg.cache_read_5m_tokens += row.cache_read_5m_tokens;
    totalAgg.cache_read_1h_tokens += row.cache_read_1h_tokens;
    totalAgg.cache_read_over_1h_tokens += row.cache_read_over_1h_tokens;
    totalAgg.long_cache_hit_calls += row.long_cache_hit_calls;
    totalAgg.cache_write_5m_tokens += row.cache_write_5m_tokens;
    totalAgg.cache_write_1h_tokens += row.cache_write_1h_tokens;
  }

  const seriesByStart = new Map(
    seriesResult.rows.map((row) => [row.bucket_start, row]),
  );
  const series: ProjectUsageDashboardSeriesPoint[] = [];
  for (
    let cursor = alignedFrom.getTime();
    cursor < alignedTo.getTime();
    cursor += stepMs
  ) {
    const bucketDate = new Date(cursor);
    const bucketStart = bucketDate.toISOString();
    const row = seriesByStart.get(bucketStart) ?? ZERO_ROLLUP;
    series.push({
      bucketStart,
      label: isHourly ? utcHourLabel(bucketDate) : utcDayString(bucketDate),
      runsStarted: row.runs_started,
      ...toDashboardMetrics(row),
    });
  }

  const byCacheTtl: ProjectUsageDashboardCacheTtlRow[] = TTL_ORDER.flatMap(
    (ttl) => {
      const row = ttlByKey.get(ttl);
      if (!row || row.model_calls === 0) return [];
      const totalPromptTokens =
        row.input_tokens + row.cache_read_tokens + row.cache_write_tokens;
      return [
        {
          ttl,
          modelCalls: row.model_calls,
          inputTokens: row.input_tokens,
          cacheReadTokens: row.cache_read_tokens,
          cacheWriteTokens: row.cache_write_tokens,
          outputTokens: row.output_tokens,
          cacheHitRate:
            totalPromptTokens > 0
              ? row.cache_read_tokens / totalPromptTokens
              : null,
          costMicrounits: row.cost_microunits,
          cacheWriteCostMicrounits:
            row.priced_calls === row.cost_split_calls
              ? row.cache_write_cost_microunits
              : null,
          cachedCalls: row.cached_calls,
          cacheSavingsCalls: row.cache_savings_calls,
          estimatedCacheSavingsMicrounits:
            row.cache_savings_calls > 0
              ? row.estimated_cache_savings_microunits
              : null,
          ...toCacheRetentionTelemetry(row),
        },
      ];
    },
  );

  const byAgent: ProjectUsageDashboardAgentRow[] = agentResult.rows.map(
    (row) => ({
      agentId: row.agent_id,
      agentName: row.agent_name,
      runsStarted: row.runs_started,
      ...toDashboardMetrics(row),
    }),
  );

  const byModel: ProjectUsageDashboardModelRow[] = modelResult.rows.map(
    (row) => ({
      modelPreset: row.model_preset,
      model: row.model_key,
      ...toDashboardMetrics(row),
    }),
  );

  // Clamp the elapsed window end to now so widening `to` outward to the next
  // UTC boundary or passing a future `to` does not depress callsPerHour with
  // unelapsed future hours, while past ranges use their full aligned span.
  const effectiveEndMs = Math.min(
    alignedTo.getTime(),
    Math.max(Date.now(), alignedFrom.getTime() + HOUR_MS),
  );
  const spanHours = Math.max(
    1,
    (effectiveEndMs - alignedFrom.getTime()) / HOUR_MS,
  );
  const summaryMetrics = toDashboardMetrics(totalAgg);
  const totalPromptTokens =
    totalAgg.input_tokens +
    totalAgg.cache_read_tokens +
    totalAgg.cache_write_tokens;

  return {
    from: alignedFrom.toISOString(),
    to: alignedTo.toISOString(),
    bucket: input.bucket,
    filters: { agentId, model },
    availableModels: availableModelsResult.rows.map((row) => row.model_key),
    summary: {
      runsStarted: totalAgg.runs_started,
      callsPerHour: totalAgg.model_calls / spanHours,
      averageCallMs:
        totalAgg.model_calls > 0 && totalAgg.duration_ms > 0
          ? Math.round(totalAgg.duration_ms / totalAgg.model_calls)
          : null,
      totalPromptTokens,
      ...summaryMetrics,
    },
    series,
    byCacheTtl,
    byAgent,
    byModel,
  };
}
