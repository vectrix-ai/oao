import { BarChart3, RefreshCw, X } from "lucide-react";
import { useQuery } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { Link } from "../components/project-link";
import { useApi } from "../api/context";
import { listAllPages } from "../api/paginate";
import type {
  ProjectUsageBucket,
  ProjectUsageDashboard,
  ProjectUsageDashboardSeriesPoint,
  PromptCacheTtlBucket,
} from "../api/types";
import { Button } from "../components/button";
import { Chip } from "../components/chip";
import { Select } from "../components/field";
import {
  formatCompactDuration,
  formatCompactNumber,
  formatNumber,
} from "../components/format";
import { FilterBar, Page, PageHeader, Panel } from "../components/page";
import { EmptyState, ErrorState, LoadingState } from "../components/states";

type PeriodKey = "24h" | "7d" | "30d" | "90d";
type ChartMode = "cost" | "cache";

interface PeriodPreset {
  readonly key: PeriodKey;
  readonly label: string;
  readonly ms: number;
  readonly bucket: ProjectUsageBucket;
}

const PERIOD_PRESETS: readonly PeriodPreset[] = [
  { key: "24h", label: "24 hours", ms: 24 * 3_600_000, bucket: "hour" },
  { key: "7d", label: "7 days", ms: 7 * 86_400_000, bucket: "hour" },
  { key: "30d", label: "30 days", ms: 30 * 86_400_000, bucket: "day" },
  { key: "90d", label: "90 days", ms: 90 * 86_400_000, bucket: "day" },
];

const TTL_LABELS: Readonly<Record<PromptCacheTtlBucket, string>> = {
  default: "Provider default",
  "1h": "1 hour",
  "12h": "12 hours",
  "24h": "24 hours",
};

function formatUsdMicrounits(microunits: number): string {
  const usd = microunits / 1_000_000;
  const abs = Math.abs(usd);
  if (abs === 0) return "$0.00";
  const sign = usd < 0 ? "-" : "";
  if (abs >= 10)
    return `${sign}$${abs.toLocaleString("en-US", {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    })}`;
  if (abs >= 1) return `${sign}$${abs.toFixed(3)}`;
  if (abs >= 0.01) return `${sign}$${abs.toFixed(4)}`;
  return `${sign}$${abs.toFixed(5)}`;
}

function formatSignedUsdMicrounits(microunits: number | null): string {
  if (microunits === null) return "—";
  if (microunits === 0) return "$0.00";
  const prefix = microunits > 0 ? "+" : "";
  return `${prefix}${formatUsdMicrounits(microunits)}`;
}

function formatPercent(rate: number | null): string {
  if (rate === null) return "—";
  return `${(rate * 100).toFixed(1)}%`;
}

function formatCallsPerHour(value: number): string {
  if (value === 0) return "0 / hr";
  if (value >= 100) return `${formatNumber(Math.round(value))} / hr`;
  if (value >= 10) return `${value.toFixed(1)} / hr`;
  return `${value.toFixed(2)} / hr`;
}

function formatShortAxisLabel(
  point: ProjectUsageDashboardSeriesPoint,
  bucket: ProjectUsageBucket,
): string {
  if (bucket === "hour") return point.label.slice(5);
  return point.label.slice(5);
}

function HitRateCell({ rate }: { readonly rate: number | null }) {
  const pct = rate === null ? 0 : Math.max(0, Math.min(100, rate * 100));
  return (
    <div className="usage-hit-cell">
      <span className="mono">{formatPercent(rate)}</span>
      <span className="usage-hit-track" aria-hidden="true">
        <span className="usage-hit-fill" style={{ width: `${pct}%` }} />
      </span>
    </div>
  );
}

function UsageTimeSeriesChart({
  dashboard,
  mode,
}: {
  readonly dashboard: ProjectUsageDashboard;
  readonly mode: ChartMode;
}) {
  const [hoveredIndex, setHoveredIndex] = useState<number | null>(null);
  const series = dashboard.series;
  const defaultActiveIndex = useMemo(() => {
    for (let i = series.length - 1; i >= 0; i -= 1) {
      if ((series[i]?.modelCalls ?? 0) > 0) return i;
    }
    return series.length - 1;
  }, [series]);
  const activeIndex =
    hoveredIndex !== null && hoveredIndex < series.length
      ? hoveredIndex
      : defaultActiveIndex;
  const activePoint = activeIndex >= 0 ? series[activeIndex] : undefined;

  const width = 920;
  const height = 220;
  const padLeft = 64;
  const padRight = 14;
  const padTop = 14;
  const padBottom = 30;
  const plotW = width - padLeft - padRight;
  const plotH = height - padTop - padBottom;

  const maxValue = useMemo(() => {
    let max = 0;
    for (const point of series) {
      const value =
        mode === "cost"
          ? point.costMicrounits
          : point.inputTokens + point.cacheReadTokens + point.cacheWriteTokens;
      if (value > max) max = value;
    }
    return max > 0 ? max : 1;
  }, [series, mode]);

  const count = Math.max(1, series.length);
  const slotW = plotW / count;
  const barW = Math.max(2, Math.min(28, slotW * 0.72));
  const yTicks = [0, 0.25, 0.5, 0.75, 1];
  const xLabelStep = Math.max(1, Math.ceil(count / 8));

  return (
    <div className="usage-chart-wrap">
      {activePoint ? (
        <div className="usage-chart-readout" aria-live="polite">
          <strong className="mono">{activePoint.label} UTC</strong>
          <span>
            Cost:{" "}
            <strong className="mono">
              {formatUsdMicrounits(activePoint.costMicrounits)}
            </strong>
          </span>
          <span>
            Hit rate:{" "}
            <strong className="mono">
              {formatPercent(activePoint.cacheHitRate)}
            </strong>
          </span>
          <span>
            Read / Write / Uncached:{" "}
            <strong className="mono">
              {formatCompactNumber(activePoint.cacheReadTokens)} /{" "}
              {formatCompactNumber(activePoint.cacheWriteTokens)} /{" "}
              {formatCompactNumber(activePoint.inputTokens)}
            </strong>
          </span>
          <span>
            Calls:{" "}
            <strong className="mono">
              {formatNumber(activePoint.modelCalls)}
            </strong>
          </span>
        </div>
      ) : null}

      <svg
        className="usage-chart-svg"
        viewBox={`0 0 ${width} ${height}`}
        role="img"
        aria-label={
          mode === "cost"
            ? "Project model cost over time"
            : "Project prompt cache tokens over time"
        }
        onMouseLeave={() => setHoveredIndex(null)}
      >
        {yTicks.map((ratio) => {
          const y = padTop + plotH * (1 - ratio);
          const tickVal = maxValue * ratio;
          const label =
            mode === "cost"
              ? formatUsdMicrounits(tickVal)
              : formatCompactNumber(tickVal);
          return (
            <g key={ratio}>
              <line
                x1={padLeft}
                x2={width - padRight}
                y1={y}
                y2={y}
                stroke={ratio === 0 ? "#111111" : "#dcdcd7"}
                strokeWidth={ratio === 0 ? 1.5 : 1}
                strokeDasharray={ratio === 0 ? undefined : "3 3"}
              />
              <text
                x={padLeft - 8}
                y={y + 4}
                textAnchor="end"
                className="usage-chart-tick"
              >
                {label}
              </text>
            </g>
          );
        })}

        {series.map((point, index) => {
          const x = padLeft + index * slotW + (slotW - barW) / 2;
          const isSelected = index === activeIndex;
          let segments: readonly {
            readonly value: number;
            readonly fill: string;
          }[];
          if (mode === "cost") {
            if (point.costByKind) {
              segments = [
                {
                  value: point.costByKind.cacheReadMicrounits,
                  fill: "#f7ff00",
                },
                {
                  value: point.costByKind.cacheWriteMicrounits,
                  fill: "#3d5bf5",
                },
                { value: point.costByKind.inputMicrounits, fill: "#6f6f6a" },
                { value: point.costByKind.outputMicrounits, fill: "#111111" },
              ];
            } else {
              segments = [{ value: point.costMicrounits, fill: "#111111" }];
            }
          } else {
            segments = [
              { value: point.cacheReadTokens, fill: "#f7ff00" },
              { value: point.cacheWriteTokens, fill: "#3d5bf5" },
              { value: point.inputTokens, fill: "#b9b9b4" },
            ];
          }

          let currentY = padTop + plotH;
          const totalH =
            (segments.reduce((acc, seg) => acc + seg.value, 0) / maxValue) *
            plotH;

          return (
            <g
              key={point.bucketStart}
              className="usage-chart-col"
              onMouseEnter={() => setHoveredIndex(index)}
            >
              {isSelected ? (
                <rect
                  x={padLeft + index * slotW}
                  y={padTop}
                  width={slotW}
                  height={plotH}
                  fill="#f5f5f2"
                />
              ) : null}
              {segments.map((seg, segIdx) => {
                if (seg.value <= 0) return null;
                const h = Math.max(1, (seg.value / maxValue) * plotH);
                currentY -= h;
                return (
                  <rect
                    key={segIdx}
                    x={x}
                    y={currentY}
                    width={barW}
                    height={h}
                    fill={seg.fill}
                  />
                );
              })}
              {totalH > 0 ? (
                <rect
                  x={x}
                  y={padTop + plotH - totalH}
                  width={barW}
                  height={totalH}
                  fill="none"
                  stroke="#111111"
                  strokeWidth={isSelected ? 1.5 : 0.75}
                />
              ) : null}
              <rect
                x={padLeft + index * slotW}
                y={padTop}
                width={slotW}
                height={plotH}
                fill="transparent"
              />
              {index % xLabelStep === 0 || index === series.length - 1 ? (
                <text
                  x={padLeft + index * slotW + slotW / 2}
                  y={height - 10}
                  textAnchor="middle"
                  className="usage-chart-tick"
                >
                  {formatShortAxisLabel(point, dashboard.bucket)}
                </text>
              ) : null}
            </g>
          );
        })}
      </svg>

      <div className="usage-chart-legend" aria-label="Chart legend">
        {mode === "cost" ? (
          <>
            <span>
              <i style={{ background: "#f7ff00" }} /> Cache read
            </span>
            <span>
              <i style={{ background: "#3d5bf5" }} /> Cache write
            </span>
            <span>
              <i style={{ background: "#6f6f6a" }} /> Uncached input
            </span>
            <span>
              <i style={{ background: "#111111" }} /> Output / total
            </span>
          </>
        ) : (
          <>
            <span>
              <i style={{ background: "#f7ff00" }} /> Cache read tokens
            </span>
            <span>
              <i style={{ background: "#3d5bf5" }} /> Cache write tokens
            </span>
            <span>
              <i style={{ background: "#b9b9b4" }} /> Uncached input tokens
            </span>
          </>
        )}
      </div>
    </div>
  );
}

function SavingsCell({
  savingsMicrounits,
  cachedCalls,
  cacheSavingsCalls,
}: {
  readonly savingsMicrounits: number | null;
  readonly cachedCalls: number;
  readonly cacheSavingsCalls: number;
}) {
  const isPartial = cacheSavingsCalls > 0 && cacheSavingsCalls < cachedCalls;
  const isUnavailable = cacheSavingsCalls === 0 && cachedCalls > 0;
  return (
    <div
      title={
        isPartial
          ? `Estimated from ${formatNumber(cacheSavingsCalls)} of ${formatNumber(cachedCalls)} cached calls with itemized pricing`
          : isUnavailable
            ? `Unavailable for ${formatNumber(cachedCalls)} cached calls without itemized input/cache rates`
            : undefined
      }
    >
      <span className="mono">
        {formatSignedUsdMicrounits(savingsMicrounits)}
      </span>
      {isPartial || isUnavailable ? (
        <div className="usage-sub-key mono">
          {formatNumber(cacheSavingsCalls)}/{formatNumber(cachedCalls)} calls
        </div>
      ) : null}
    </div>
  );
}

export function UsageDashboardPage() {
  const api = useApi();
  const context = useQuery({
    queryKey: ["context"],
    queryFn: () => api.getContext(),
  });
  const projectId = context.data?.project.id ?? null;
  const [filterProjectId, setFilterProjectId] = useState<string | null>(
    projectId,
  );
  const [period, setPeriod] = useState<PeriodKey>("7d");
  const [chartMode, setChartMode] = useState<ChartMode>("cache");
  const [agentId, setAgentId] = useState("");
  const [modelFilter, setModelFilter] = useState("");
  const [windowAnchor, setWindowAnchor] = useState(() => Date.now());

  const projectChanged = projectId !== null && filterProjectId !== projectId;
  if (projectChanged) {
    setFilterProjectId(projectId);
    if (agentId !== "") setAgentId("");
    if (modelFilter !== "") setModelFilter("");
  }
  const activeAgentId = projectChanged ? "" : agentId;
  const activeModelFilter = projectChanged ? "" : modelFilter;

  const preset =
    PERIOD_PRESETS.find((item) => item.key === period) ?? PERIOD_PRESETS[1]!;

  const range = useMemo(() => {
    const to = new Date(windowAnchor);
    const from = new Date(windowAnchor - preset.ms);
    return {
      from: from.toISOString(),
      to: to.toISOString(),
      bucket: preset.bucket,
    };
  }, [windowAnchor, preset]);

  const contextReady = projectId !== null;

  const agents = useQuery({
    queryKey: ["agents", "usage-filter", projectId],
    queryFn: () =>
      listAllPages((page) =>
        api.listAgents({
          page,
          pageSize: Number.POSITIVE_INFINITY,
          ...(projectId ? { projectId } : {}),
        }),
      ),
    enabled: contextReady,
  });

  const dashboard = useQuery({
    queryKey: [
      "project-usage-dashboard",
      projectId,
      range.from,
      range.to,
      range.bucket,
      activeAgentId,
      activeModelFilter,
    ],
    queryFn: () =>
      api.getProjectUsageDashboard({
        ...(projectId ? { projectId } : {}),
        from: range.from,
        to: range.to,
        bucket: range.bucket,
        ...(activeAgentId ? { agentId: activeAgentId } : {}),
        ...(activeModelFilter ? { model: activeModelFilter } : {}),
      }),
    enabled: contextReady,
  });

  const modelOptions = useMemo(() => {
    const set = new Set<string>(dashboard.data?.availableModels ?? []);
    if (activeModelFilter) set.add(activeModelFilter);
    return [...set].sort();
  }, [dashboard.data, activeModelFilter]);

  const data = dashboard.data;
  const hasFilters = Boolean(activeAgentId || activeModelFilter);

  return (
    <Page wide>
      <PageHeader
        eyebrow="Observe"
        title="Usage & prompt cache"
        description="Pre-aggregated cost, prompt cache hit rate, cache savings, and throughput per project."
        actions={
          <Button
            size="sm"
            onClick={() => {
              setWindowAnchor(Date.now());
            }}
            disabled={dashboard.isFetching}
          >
            <RefreshCw size={14} aria-hidden="true" />
            Refresh
          </Button>
        }
      />

      <FilterBar label="Dashboard period and filters">
        <div
          className="tabs tabs--segmented"
          role="group"
          aria-label="Time range"
        >
          {PERIOD_PRESETS.map((item) => (
            <button
              key={item.key}
              type="button"
              className="tab"
              aria-selected={period === item.key}
              onClick={() => {
                setPeriod(item.key);
                setWindowAnchor(Date.now());
              }}
            >
              {item.label}
            </button>
          ))}
        </div>

        <div className="usage-filter-selects">
          <Select
            aria-label="Filter by agent"
            value={agentId}
            onChange={(event) => setAgentId(event.target.value)}
          >
            <option value="">All agents</option>
            {(agents.data ?? []).map((agent) => (
              <option key={agent.id} value={agent.id}>
                {agent.name}
              </option>
            ))}
          </Select>

          <Select
            aria-label="Filter by model"
            value={modelFilter}
            onChange={(event) => setModelFilter(event.target.value)}
          >
            <option value="">All models</option>
            {modelOptions.map((model) => (
              <option key={model} value={model}>
                {model}
              </option>
            ))}
          </Select>

          {hasFilters ? (
            <Button
              size="sm"
              variant="ghost"
              onClick={() => {
                setAgentId("");
                setModelFilter("");
              }}
            >
              <X size={13} aria-hidden="true" />
              Clear filters
            </Button>
          ) : null}
        </div>
      </FilterBar>

      {dashboard.isPending ? (
        <LoadingState label="Loading project usage dashboard" rows={6} />
      ) : dashboard.isError ? (
        <ErrorState
          error={dashboard.error}
          retry={() => void dashboard.refetch()}
        />
      ) : !data || data.summary.modelCalls === 0 ? (
        <EmptyState
          icon="◈"
          title="No model invocations in this period"
          description={
            hasFilters
              ? "No calls matched the selected agent or model filter in this time range."
              : "Run an agent session to start recording cost, prompt cache hit rates, and cache lifetime rollups."
          }
          action={
            hasFilters ? (
              <Button
                size="sm"
                onClick={() => {
                  setAgentId("");
                  setModelFilter("");
                }}
              >
                Clear filters
              </Button>
            ) : (
              <Link className="btn btn--primary" to="/sessions">
                Go to Sessions
              </Link>
            )
          }
        />
      ) : (
        <div className="usage-dashboard-stack">
          <section className="usage-kpis" aria-label="Key metrics">
            <article className="usage-kpi-card">
              <span className="usage-kpi-label">Total cost</span>
              <strong className="usage-kpi-value mono">
                {formatUsdMicrounits(data.summary.costMicrounits)}
              </strong>
              <p className="usage-kpi-sub">
                {data.summary.costByKind ? (
                  <>
                    Read{" "}
                    {formatUsdMicrounits(
                      data.summary.costByKind.cacheReadMicrounits,
                    )}{" "}
                    · Write{" "}
                    {formatUsdMicrounits(
                      data.summary.costByKind.cacheWriteMicrounits,
                    )}{" "}
                    · Out{" "}
                    {formatUsdMicrounits(
                      data.summary.costByKind.outputMicrounits,
                    )}
                  </>
                ) : (
                  "Includes provider-billed totals without per-kind split"
                )}
                {data.summary.unpricedCalls > 0
                  ? ` · ${formatNumber(data.summary.unpricedCalls)} unpriced`
                  : ""}
              </p>
            </article>

            <article className="usage-kpi-card">
              <span className="usage-kpi-label">Cache hit rate</span>
              <strong className="usage-kpi-value mono">
                {formatPercent(data.summary.cacheHitRate)}
              </strong>
              <div className="usage-kpi-meter" aria-hidden="true">
                <div
                  className="usage-kpi-meter-fill"
                  style={{
                    width: `${Math.max(
                      0,
                      Math.min(100, (data.summary.cacheHitRate ?? 0) * 100),
                    )}%`,
                  }}
                />
              </div>
              <p className="usage-kpi-sub">
                {formatCompactNumber(data.summary.cacheReadTokens)} read /{" "}
                {formatCompactNumber(data.summary.totalPromptTokens)} prompt
                tokens · {formatCompactNumber(data.summary.cacheWriteTokens)}{" "}
                written
              </p>
            </article>

            <article className="usage-kpi-card">
              <span className="usage-kpi-label">Net cache savings</span>
              <div className="usage-kpi-value-row">
                <strong className="usage-kpi-value mono">
                  {formatSignedUsdMicrounits(
                    data.summary.estimatedCacheSavingsMicrounits,
                  )}
                </strong>
                {data.summary.estimatedCacheSavingsMicrounits !== null ? (
                  <Chip
                    tone={
                      data.summary.cacheSavingsCalls < data.summary.cachedCalls
                        ? "neutral"
                        : data.summary.estimatedCacheSavingsMicrounits >= 0
                          ? "success"
                          : "danger"
                    }
                  >
                    {data.summary.cacheSavingsCalls < data.summary.cachedCalls
                      ? `Partial (${formatPercent(data.summary.cacheSavingsCalls / data.summary.cachedCalls)})`
                      : data.summary.estimatedCacheSavingsMicrounits >= 0
                        ? "Saving"
                        : "Write-heavy"}
                  </Chip>
                ) : null}
              </div>
              <p className="usage-kpi-sub">
                {data.summary.cacheSavingsCalls > 0 &&
                data.summary.cacheSavingsCalls < data.summary.cachedCalls
                  ? `Estimated from ${formatNumber(data.summary.cacheSavingsCalls)} of ${formatNumber(data.summary.cachedCalls)} cached calls with itemized pricing.`
                  : data.summary.cacheSavingsCalls === 0 &&
                      data.summary.cachedCalls > 0
                    ? `Unavailable for ${formatNumber(data.summary.cachedCalls)} cached calls without itemized input/cache rates.`
                    : "Net savings vs. uncached input rates after cache-write overhead."}
              </p>
            </article>

            <article className="usage-kpi-card">
              <span className="usage-kpi-label">Throughput</span>
              <strong className="usage-kpi-value mono">
                {formatCallsPerHour(data.summary.callsPerHour)}
              </strong>
              <p className="usage-kpi-sub">
                {formatNumber(data.summary.modelCalls)} calls ·{" "}
                {formatNumber(data.summary.runsStarted)} runs started
                {data.summary.averageCallMs !== null
                  ? ` · avg ${formatCompactDuration(data.summary.averageCallMs)}`
                  : ""}
                {data.summary.failedCalls > 0
                  ? ` · ${formatNumber(data.summary.failedCalls)} failed`
                  : ""}
              </p>
            </article>
          </section>

          <Panel
            title={
              chartMode === "cost"
                ? `Cost over time (${data.bucket === "hour" ? "hourly UTC" : "daily UTC"})`
                : `Prompt cache volume (${data.bucket === "hour" ? "hourly UTC" : "daily UTC"})`
            }
            description={`Showing ${data.series.length} pre-aggregated ${data.bucket} buckets.`}
            actions={
              <div
                className="tabs tabs--segmented"
                role="group"
                aria-label="Chart metric"
              >
                <button
                  type="button"
                  className="tab"
                  aria-selected={chartMode === "cache"}
                  onClick={() => setChartMode("cache")}
                >
                  Prompt cache
                </button>
                <button
                  type="button"
                  className="tab"
                  aria-selected={chartMode === "cost"}
                  onClick={() => setChartMode("cost")}
                >
                  Cost
                </button>
              </div>
            }
          >
            <UsageTimeSeriesChart dashboard={data} mode={chartMode} />
          </Panel>

          {data.byCacheTtl.length > 0 ? (
            <Panel
              title="Prompt cache lifetime comparison"
              description="Compare provider default vs. extended cache lifetimes (1h, 12h, 24h) by hit rate, write spend, and net savings."
              flush
            >
              <div className="table-wrap">
                <table className="table">
                  <thead>
                    <tr>
                      <th>Cache lifetime</th>
                      <th className="num">Calls</th>
                      <th>Hit rate</th>
                      <th className="num">Cache read</th>
                      <th className="num">Cache write</th>
                      <th className="num">Write cost</th>
                      <th className="num">Total cost</th>
                      <th className="num">Net savings</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.byCacheTtl.map((row) => (
                      <tr key={row.ttl}>
                        <td>
                          <Chip
                            tone={row.ttl === "default" ? "neutral" : "success"}
                          >
                            {TTL_LABELS[row.ttl]}
                          </Chip>
                        </td>
                        <td className="num mono">
                          {formatNumber(row.modelCalls)}
                        </td>
                        <td>
                          <HitRateCell rate={row.cacheHitRate} />
                        </td>
                        <td className="num mono">
                          {formatCompactNumber(row.cacheReadTokens)}
                        </td>
                        <td className="num mono">
                          {formatCompactNumber(row.cacheWriteTokens)}
                        </td>
                        <td className="num mono">
                          {row.cacheWriteCostMicrounits === null
                            ? "—"
                            : formatUsdMicrounits(row.cacheWriteCostMicrounits)}
                        </td>
                        <td className="num mono">
                          {formatUsdMicrounits(row.costMicrounits)}
                        </td>
                        <td className="num">
                          <SavingsCell
                            savingsMicrounits={
                              row.estimatedCacheSavingsMicrounits
                            }
                            cachedCalls={row.cachedCalls}
                            cacheSavingsCalls={row.cacheSavingsCalls}
                          />
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </Panel>
          ) : null}

          <div className="usage-breakdown-grid">
            <Panel
              title="By agent"
              description="Top agents by spend in this period."
              flush
            >
              <div className="table-wrap">
                <table className="table">
                  <thead>
                    <tr>
                      <th>Agent</th>
                      <th className="num">Runs</th>
                      <th className="num">Calls</th>
                      <th>Hit rate</th>
                      <th className="num">Cost</th>
                      <th className="num">Net savings</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.byAgent.map((row) => (
                      <tr key={row.agentId}>
                        <td>
                          <div className="usage-entity-cell">
                            <Link to={`/agents/${row.agentId}`}>
                              {row.agentName}
                            </Link>
                            <button
                              type="button"
                              className="usage-inline-filter"
                              onClick={() =>
                                setAgentId(
                                  agentId === row.agentId ? "" : row.agentId,
                                )
                              }
                            >
                              {agentId === row.agentId ? "Filtered" : "Filter"}
                            </button>
                          </div>
                        </td>
                        <td className="num mono">
                          {formatNumber(row.runsStarted)}
                        </td>
                        <td className="num mono">
                          {formatNumber(row.modelCalls)}
                        </td>
                        <td>
                          <HitRateCell rate={row.cacheHitRate} />
                        </td>
                        <td className="num mono">
                          {formatUsdMicrounits(row.costMicrounits)}
                        </td>
                        <td className="num">
                          <SavingsCell
                            savingsMicrounits={
                              row.estimatedCacheSavingsMicrounits
                            }
                            cachedCalls={row.cachedCalls}
                            cacheSavingsCalls={row.cacheSavingsCalls}
                          />
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </Panel>

            <Panel
              title="By model"
              description="Top models and presets by spend in this period."
              flush
            >
              <div className="table-wrap">
                <table className="table">
                  <thead>
                    <tr>
                      <th>Model</th>
                      <th className="num">Calls</th>
                      <th>Hit rate</th>
                      <th className="num">Read / Write</th>
                      <th className="num">Cost</th>
                      <th className="num">Net savings</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.byModel.map((row) => (
                      <tr key={`${row.modelPreset ?? ""}:${row.model}`}>
                        <td>
                          <div className="usage-entity-cell">
                            <div>
                              <div className="mono">{row.model}</div>
                              {row.modelPreset ? (
                                <div className="usage-sub-key mono">
                                  {row.modelPreset}
                                </div>
                              ) : null}
                            </div>
                            <button
                              type="button"
                              className="usage-inline-filter"
                              onClick={() =>
                                setModelFilter(
                                  modelFilter === row.model ? "" : row.model,
                                )
                              }
                            >
                              {modelFilter === row.model
                                ? "Filtered"
                                : "Filter"}
                            </button>
                          </div>
                        </td>
                        <td className="num mono">
                          {formatNumber(row.modelCalls)}
                        </td>
                        <td>
                          <HitRateCell rate={row.cacheHitRate} />
                        </td>
                        <td className="num mono">
                          {formatCompactNumber(row.cacheReadTokens)} /{" "}
                          {formatCompactNumber(row.cacheWriteTokens)}
                        </td>
                        <td className="num mono">
                          {formatUsdMicrounits(row.costMicrounits)}
                        </td>
                        <td className="num">
                          <SavingsCell
                            savingsMicrounits={
                              row.estimatedCacheSavingsMicrounits
                            }
                            cachedCalls={row.cachedCalls}
                            cacheSavingsCalls={row.cacheSavingsCalls}
                          />
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </Panel>
          </div>
        </div>
      )}
    </Page>
  );
}

export { BarChart3 as UsageNavIcon };
