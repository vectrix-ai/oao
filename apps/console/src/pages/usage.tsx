import { COMPLETIONS_AGENT_ID } from "@oao/contracts";
import { BarChart3, RefreshCw, X } from "lucide-react";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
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
import { PanelTable } from "../components/table";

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

const TTL_TOOLTIPS: Readonly<Record<PromptCacheTtlBucket, string>> = {
  default:
    "Configured preset lifetime: provider default (5m on Claude/Bedrock, 30m on OpenAI GPT-5.6+)",
  "1h": "Configured preset lifetime: 1 hour extended cache",
  "12h": "Configured preset lifetime: 12 hour extended cache",
  "24h": "Configured preset lifetime: 24 hour extended cache",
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

const MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
] as const;

/** Smallest 1/2/5 × 10^k at or above the value, and never below one unit. */
function niceStep(value: number): number {
  if (value <= 1) return 1;
  const magnitude = 10 ** Math.floor(Math.log10(value));
  for (const factor of [1, 2, 5])
    if (factor * magnitude >= value) return factor * magnitude;
  return 10 * magnitude;
}

/** A rounded axis: at most four even intervals that cover the largest value. */
function niceAxis(max: number): {
  readonly max: number;
  readonly ticks: readonly number[];
} {
  const step = niceStep(max / 4);
  const intervals = Math.max(1, Math.ceil(max / step));
  return {
    max: intervals * step,
    ticks: Array.from({ length: intervals + 1 }, (_, index) => index * step),
  };
}

/** Decimals that show every cost tick exactly, so no tick reads `$0.3712`. */
function costAxisDecimals(stepMicrounits: number): number {
  for (let decimals = 0; decimals <= 6; decimals += 1) {
    if (stepMicrounits % 10 ** (6 - decimals) === 0)
      return decimals === 1 ? 2 : decimals;
  }
  return 6;
}

function formatCostAxisTick(microunits: number, decimals: number): string {
  return `$${(microunits / 1_000_000).toLocaleString("en-US", {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  })}`;
}

function formatTokenAxisTick(tokens: number): string {
  const scaled = (value: number, unit: string) =>
    `${Number(value.toFixed(2))}${unit}`;
  if (tokens < 1_000) return String(tokens);
  if (tokens < 1_000_000) return scaled(tokens / 1_000, "k");
  if (tokens < 1_000_000_000) return scaled(tokens / 1_000_000, "M");
  return scaled(tokens / 1_000_000_000, "B");
}

const HOUR_TICK_STEPS = [1, 2, 3, 4, 6, 12, 24, 48, 72, 168] as const;
const DAY_TICK_STEPS = [1, 2, 7, 14, 28] as const;

interface XTick {
  readonly index: number;
  readonly label: string;
}

/**
 * X-axis ticks on round UTC boundaries: every N hours on the hour, or every N
 * days counted back from the latest bucket. Midnight ticks carry the date.
 */
function xAxisTicks(
  series: readonly ProjectUsageDashboardSeriesPoint[],
  bucket: ProjectUsageBucket,
  maxLabels: number,
): readonly XTick[] {
  const steps = bucket === "hour" ? HOUR_TICK_STEPS : DAY_TICK_STEPS;
  const step =
    steps.find((candidate) => series.length / candidate <= maxLabels) ??
    steps[steps.length - 1]!;
  const ticks: XTick[] = [];
  series.forEach((point, index) => {
    const at = new Date(point.bucketStart);
    if (Number.isNaN(at.getTime())) return;
    const dateLabel = `${MONTHS[at.getUTCMonth()]} ${at.getUTCDate()}`;
    if (bucket === "day") {
      if ((series.length - 1 - index) % step === 0)
        ticks.push({ index, label: dateLabel });
      return;
    }
    const hour = at.getUTCHours();
    if (step < 24) {
      if (hour % step !== 0) return;
      ticks.push({
        index,
        label: hour === 0 ? dateLabel : `${String(hour).padStart(2, "0")}:00`,
      });
      return;
    }
    const day = Math.floor(at.getTime() / 86_400_000);
    if (hour === 0 && day % (step / 24) === 0)
      ticks.push({ index, label: dateLabel });
  });
  return ticks;
}

/** Width of a 10px Space Mono label: every glyph advances 0.6em. */
function tickLabelWidth(label: string): number {
  return label.length * 6;
}

/** Tracks the rendered width so the chart draws 1:1 and text never scales. */
function useElementWidth(fallback: number) {
  const ref = useRef<HTMLDivElement | null>(null);
  const [width, setWidth] = useState(fallback);
  useEffect(() => {
    const element = ref.current;
    if (!element || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver((entries) => {
      const next = entries[0]?.contentRect.width;
      if (next && next > 0) setWidth(Math.round(next));
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  return [ref, width] as const;
}

function HitRateCell({ rate }: { readonly rate: number | null }) {
  const pct = rate === null ? 0 : Math.max(0, Math.min(100, rate * 100));
  return (
    <div className="usage-hit-cell">
      <span className="usage-hit-value mono">{formatPercent(rate)}</span>
      <span className="usage-hit-track" aria-hidden="true">
        <span className="usage-hit-fill" style={{ width: `${pct}%` }} />
      </span>
    </div>
  );
}

const CHART_COLORS = {
  cacheRead: "#f7ff00",
  cacheWrite: "#3d5bf5",
  input: "#b9b9b4",
  output: "#111111",
} as const;

function UsageTimeSeriesChart({
  dashboard,
  mode,
}: {
  readonly dashboard: ProjectUsageDashboard;
  readonly mode: ChartMode;
}) {
  const [hoveredIndex, setHoveredIndex] = useState<number | null>(null);
  const [plotRef, measuredWidth] = useElementWidth(920);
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

  const axis = useMemo(() => {
    let max = 0;
    for (const point of series) {
      const value =
        mode === "cost"
          ? point.costMicrounits
          : point.inputTokens + point.cacheReadTokens + point.cacheWriteTokens;
      if (value > max) max = value;
    }
    return niceAxis(max > 0 ? max : 1);
  }, [series, mode]);
  const costDecimals = costAxisDecimals(axis.ticks[1] ?? 1);
  const yLabels = axis.ticks.map((tick) =>
    mode === "cost"
      ? formatCostAxisTick(tick, costDecimals)
      : formatTokenAxisTick(tick),
  );

  const width = Math.max(320, measuredWidth);
  const height = 248;
  // The gutter grows with the longest tick, so `$0.00012` and `$1,234.56`
  // both sit fully inside the drawing.
  const padLeft = Math.max(40, Math.max(...yLabels.map(tickLabelWidth)) + 14);
  const padRight = 12;
  const padTop = 12;
  const padBottom = 30;
  const plotW = width - padLeft - padRight;
  const plotH = height - padTop - padBottom;

  const count = Math.max(1, series.length);
  const slotW = plotW / count;
  const barW = Math.max(1, Math.min(28, slotW * 0.72));

  // Keep each label inside the drawing, and drop any that would touch the
  // one before it.
  const xLabels: {
    readonly index: number;
    readonly label: string;
    readonly x: number;
  }[] = [];
  let previousRight = Number.NEGATIVE_INFINITY;
  for (const tick of xAxisTicks(
    series,
    dashboard.bucket,
    Math.max(2, Math.floor(plotW / 72)),
  )) {
    const labelW = tickLabelWidth(tick.label);
    const centre = padLeft + tick.index * slotW + slotW / 2;
    const left = Math.max(2, Math.min(width - 2 - labelW, centre - labelW / 2));
    if (left < previousRight + 12) continue;
    previousRight = left + labelW;
    xLabels.push({ index: tick.index, label: tick.label, x: left });
  }

  return (
    <div className="usage-chart-wrap">
      {activePoint ? (
        <div className="usage-chart-readout" aria-live="polite">
          <span className="usage-chart-readout-when mono">
            {activePoint.label} UTC
          </span>
          <dl className="usage-chart-stats">
            <div>
              <dt>Cost</dt>
              <dd>{formatUsdMicrounits(activePoint.costMicrounits)}</dd>
            </div>
            <div>
              <dt>Hit rate</dt>
              <dd>{formatPercent(activePoint.cacheHitRate)}</dd>
            </div>
            <div>
              <dt>Cache read</dt>
              <dd>{formatCompactNumber(activePoint.cacheReadTokens)}</dd>
            </div>
            <div>
              <dt>Cache write</dt>
              <dd>{formatCompactNumber(activePoint.cacheWriteTokens)}</dd>
            </div>
            <div>
              <dt>Uncached</dt>
              <dd>{formatCompactNumber(activePoint.inputTokens)}</dd>
            </div>
            <div>
              <dt>Calls</dt>
              <dd>{formatNumber(activePoint.modelCalls)}</dd>
            </div>
          </dl>
        </div>
      ) : null}

      <div className="usage-chart-plot" ref={plotRef}>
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
          {axis.ticks.map((tick, tickIndex) => {
            const y = padTop + plotH * (1 - tick / axis.max);
            return (
              <g key={tick}>
                <line
                  x1={padLeft}
                  x2={width - padRight}
                  y1={y}
                  y2={y}
                  className={
                    tick === 0 ? "usage-chart-baseline" : "usage-chart-grid"
                  }
                />
                <text
                  x={padLeft - 8}
                  y={y + 3.5}
                  textAnchor="end"
                  className="usage-chart-tick"
                >
                  {yLabels[tickIndex]}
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
                    fill: CHART_COLORS.cacheRead,
                  },
                  {
                    value: point.costByKind.cacheWriteMicrounits,
                    fill: CHART_COLORS.cacheWrite,
                  },
                  {
                    value: point.costByKind.inputMicrounits,
                    fill: CHART_COLORS.input,
                  },
                  {
                    value: point.costByKind.outputMicrounits,
                    fill: CHART_COLORS.output,
                  },
                ];
              } else {
                segments = [
                  { value: point.costMicrounits, fill: CHART_COLORS.output },
                ];
              }
            } else {
              segments = [
                { value: point.cacheReadTokens, fill: CHART_COLORS.cacheRead },
                {
                  value: point.cacheWriteTokens,
                  fill: CHART_COLORS.cacheWrite,
                },
                { value: point.inputTokens, fill: CHART_COLORS.input },
              ];
            }

            let currentY = padTop + plotH;
            const totalH =
              (segments.reduce((acc, seg) => acc + seg.value, 0) / axis.max) *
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
                    className="usage-chart-active"
                  />
                ) : null}
                {segments.map((seg, segIdx) => {
                  if (seg.value <= 0) return null;
                  const h = Math.max(1, (seg.value / axis.max) * plotH);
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
                {/* An ink outline only where the bar is wide enough to hold
                    one; on hairline bars it would just smear the colours. */}
                {totalH > 0 && barW >= 5 ? (
                  <rect
                    x={x}
                    y={padTop + plotH - totalH}
                    width={barW}
                    height={totalH}
                    fill="none"
                    stroke="#111111"
                    strokeWidth={isSelected ? 1.5 : 1}
                  />
                ) : null}
                <rect
                  x={padLeft + index * slotW}
                  y={padTop}
                  width={slotW}
                  height={plotH}
                  fill="transparent"
                />
              </g>
            );
          })}

          {xLabels.map((tick) => (
            <g key={tick.index}>
              <line
                x1={padLeft + tick.index * slotW + slotW / 2}
                x2={padLeft + tick.index * slotW + slotW / 2}
                y1={padTop + plotH}
                y2={padTop + plotH + 4}
                className="usage-chart-baseline"
              />
              <text
                x={tick.x}
                y={height - 8}
                textAnchor="start"
                className="usage-chart-tick"
              >
                {tick.label}
              </text>
            </g>
          ))}
        </svg>
      </div>

      <div className="usage-chart-legend" aria-label="Chart legend">
        {mode === "cost" ? (
          <>
            <span>
              <i style={{ background: CHART_COLORS.cacheRead }} /> Cache read
            </span>
            <span>
              <i style={{ background: CHART_COLORS.cacheWrite }} /> Cache write
            </span>
            <span>
              <i style={{ background: CHART_COLORS.input }} /> Uncached input
            </span>
            <span>
              <i style={{ background: CHART_COLORS.output }} /> Output / total
            </span>
          </>
        ) : (
          <>
            <span>
              <i style={{ background: CHART_COLORS.cacheRead }} /> Cache read
              tokens
            </span>
            <span>
              <i style={{ background: CHART_COLORS.cacheWrite }} /> Cache write
              tokens
            </span>
            <span>
              <i style={{ background: CHART_COLORS.input }} /> Uncached input
              tokens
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
      {formatSignedUsdMicrounits(savingsMicrounits)}
      {isPartial || isUnavailable ? (
        <span className="cell-sub">
          {formatNumber(cacheSavingsCalls)}/{formatNumber(cachedCalls)} calls
        </span>
      ) : null}
    </div>
  );
}

function LongHitsCell({
  cacheRead1hTokens,
  cacheReadOver1hTokens,
  longCacheHitCalls,
}: {
  readonly cacheRead1hTokens: number;
  readonly cacheReadOver1hTokens: number;
  readonly longCacheHitCalls: number;
}) {
  const longReadTokens = cacheRead1hTokens + cacheReadOver1hTokens;
  if (longCacheHitCalls === 0 && longReadTokens === 0) {
    return (
      <span title="No in-session cache reads observed after an idle gap longer than 5 minutes">
        —
      </span>
    );
  }
  const breakdown =
    cacheReadOver1hTokens > 0
      ? `Cache reads after this session was idle >5m: ${formatNumber(cacheRead1hTokens)} tokens (5m–1h), ${formatNumber(cacheReadOver1hTokens)} tokens (>1h). May include shared prefixes refreshed by other sessions.`
      : `Cache reads after this session was idle 5m–1h: ${formatNumber(cacheRead1hTokens)} tokens. May include shared prefixes refreshed by other sessions.`;
  return (
    <div title={breakdown}>
      {formatCompactNumber(longReadTokens)}
      <span className="cell-sub">
        {formatNumber(longCacheHitCalls)}{" "}
        {longCacheHitCalls === 1 ? "call" : "calls"}
      </span>
    </div>
  );
}

function WriteTierCell({
  cacheWrite5mTokens,
  cacheWrite1hTokens,
}: {
  readonly cacheWrite5mTokens: number;
  readonly cacheWrite1hTokens: number;
}) {
  if (cacheWrite5mTokens === 0 && cacheWrite1hTokens === 0) {
    return (
      <span title="Provider does not report a 5m vs. 1h cache write split for these calls">
        —
      </span>
    );
  }
  return (
    <span
      title={`Provider-confirmed cache writes: ${formatNumber(cacheWrite5mTokens)} tokens (5m) / ${formatNumber(cacheWrite1hTokens)} tokens (1h)`}
    >
      {formatCompactNumber(cacheWrite5mTokens)} /{" "}
      {formatCompactNumber(cacheWrite1hTokens)}
    </span>
  );
}

/** One label/value line under a KPI's headline figure. */
function KpiRow({
  label,
  value,
  title,
}: {
  readonly label: string;
  readonly value: string;
  readonly title?: string;
}) {
  return (
    <div {...(title ? { title } : {})}>
      <dt>{label}</dt>
      <dd>{value}</dd>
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
            <option value={COMPLETIONS_AGENT_ID}>Completions (no agent)</option>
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
              {data.summary.costByKind ? (
                <dl className="usage-kpi-rows">
                  <KpiRow
                    label="Cache read"
                    value={formatUsdMicrounits(
                      data.summary.costByKind.cacheReadMicrounits,
                    )}
                  />
                  <KpiRow
                    label="Cache write"
                    value={formatUsdMicrounits(
                      data.summary.costByKind.cacheWriteMicrounits,
                    )}
                  />
                  <KpiRow
                    label="Uncached input"
                    value={formatUsdMicrounits(
                      data.summary.costByKind.inputMicrounits,
                    )}
                  />
                  <KpiRow
                    label="Output"
                    value={formatUsdMicrounits(
                      data.summary.costByKind.outputMicrounits,
                    )}
                  />
                </dl>
              ) : (
                <p className="usage-kpi-sub">
                  Provider-billed total, with no split per kind.
                </p>
              )}
              {data.summary.unpricedCalls > 0 ? (
                <p className="usage-kpi-sub">
                  {formatNumber(data.summary.unpricedCalls)} unpriced{" "}
                  {data.summary.unpricedCalls === 1 ? "call" : "calls"} left
                  out.
                </p>
              ) : null}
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
              <dl className="usage-kpi-rows">
                <KpiRow
                  label="Read from cache"
                  value={formatCompactNumber(data.summary.cacheReadTokens)}
                />
                <KpiRow
                  label="Long hits (>5m)"
                  value={
                    data.summary.longCacheHitCalls > 0
                      ? `${formatCompactNumber(data.summary.cacheRead1hTokens + data.summary.cacheReadOver1hTokens)} · ${formatNumber(data.summary.longCacheHitCalls)}`
                      : "0"
                  }
                  title="Cache reads after this session was idle for >5 minutes (tokens · calls). May include shared prefixes refreshed by other sessions."
                />
                <KpiRow
                  label="Prompt tokens"
                  value={formatCompactNumber(data.summary.totalPromptTokens)}
                />
                <KpiRow
                  label="Written to cache"
                  value={formatCompactNumber(data.summary.cacheWriteTokens)}
                />
              </dl>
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
              <dl className="usage-kpi-rows">
                <KpiRow
                  label="Model calls"
                  value={formatNumber(data.summary.modelCalls)}
                />
                <KpiRow
                  label="Runs started"
                  value={formatNumber(data.summary.runsStarted)}
                />
                {data.summary.averageCallMs !== null ? (
                  <KpiRow
                    label="Average call"
                    value={formatCompactDuration(data.summary.averageCallMs)}
                  />
                ) : null}
                {data.summary.failedCalls > 0 ? (
                  <KpiRow
                    label="Failed calls"
                    value={formatNumber(data.summary.failedCalls)}
                  />
                ) : null}
              </dl>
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
              description="Compare configured lifetimes (provider default is 5m on Claude/Bedrock) with in-session long cache hits (>5m idle gap) and provider-reported 5m/1h writes."
              flush
            >
              <PanelTable
                label="Cache lifetime table"
                className="usage-table usage-table--wide"
              >
                <thead>
                  <tr>
                    <th>Cache lifetime</th>
                    <th className="numeric">Calls</th>
                    <th>Hit rate</th>
                    <th className="numeric">Long hits (&gt;5m)</th>
                    <th className="numeric">Read / Write</th>
                    <th className="numeric">5m / 1h writes</th>
                    <th className="numeric">Write cost</th>
                    <th className="numeric">Total cost</th>
                    <th className="numeric">Net savings</th>
                  </tr>
                </thead>
                <tbody>
                  {data.byCacheTtl.map((row) => (
                    <tr key={row.ttl}>
                      <td title={TTL_TOOLTIPS[row.ttl]}>
                        <Chip
                          tone={row.ttl === "default" ? "neutral" : "success"}
                        >
                          {TTL_LABELS[row.ttl]}
                        </Chip>
                      </td>
                      <td className="numeric">
                        {formatNumber(row.modelCalls)}
                      </td>
                      <td>
                        <HitRateCell rate={row.cacheHitRate} />
                      </td>
                      <td className="numeric">
                        <LongHitsCell
                          cacheRead1hTokens={row.cacheRead1hTokens}
                          cacheReadOver1hTokens={row.cacheReadOver1hTokens}
                          longCacheHitCalls={row.longCacheHitCalls}
                        />
                      </td>
                      <td className="numeric">
                        {formatCompactNumber(row.cacheReadTokens)} /{" "}
                        {formatCompactNumber(row.cacheWriteTokens)}
                      </td>
                      <td className="numeric">
                        <WriteTierCell
                          cacheWrite5mTokens={row.cacheWrite5mTokens}
                          cacheWrite1hTokens={row.cacheWrite1hTokens}
                        />
                      </td>
                      <td className="numeric">
                        {row.cacheWriteCostMicrounits === null
                          ? "—"
                          : formatUsdMicrounits(row.cacheWriteCostMicrounits)}
                      </td>
                      <td className="numeric">
                        {formatUsdMicrounits(row.costMicrounits)}
                      </td>
                      <td className="numeric">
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
              </PanelTable>
            </Panel>
          ) : null}

          <Panel
            title="By agent"
            description="Top agents by spend in this period."
            flush
          >
            <PanelTable
              label="Usage by agent"
              className="usage-table usage-table--wide"
            >
              <thead>
                <tr>
                  <th>Agent</th>
                  <th className="numeric">Runs</th>
                  <th className="numeric">Calls</th>
                  <th>Hit rate</th>
                  <th className="numeric">Long hits (&gt;5m)</th>
                  <th className="numeric">Cost</th>
                  <th className="numeric">Net savings</th>
                  <th>
                    <span className="sr-only">Filter</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {data.byAgent.map((row) => (
                  <tr key={row.agentId}>
                    <td className="usage-entity">
                      <Link
                        className="usage-entity-name"
                        to={
                          row.agentId === COMPLETIONS_AGENT_ID
                            ? "/completions"
                            : `/agents/${row.agentId}`
                        }
                        title={row.agentName}
                      >
                        {row.agentName}
                      </Link>
                    </td>
                    <td className="numeric">
                      {row.agentId === COMPLETIONS_AGENT_ID
                        ? "—"
                        : formatNumber(row.runsStarted)}
                    </td>
                    <td className="numeric">{formatNumber(row.modelCalls)}</td>
                    <td>
                      <HitRateCell rate={row.cacheHitRate} />
                    </td>
                    <td className="numeric">
                      <LongHitsCell
                        cacheRead1hTokens={row.cacheRead1hTokens}
                        cacheReadOver1hTokens={row.cacheReadOver1hTokens}
                        longCacheHitCalls={row.longCacheHitCalls}
                      />
                    </td>
                    <td className="numeric">
                      {formatUsdMicrounits(row.costMicrounits)}
                    </td>
                    <td className="numeric">
                      <SavingsCell
                        savingsMicrounits={row.estimatedCacheSavingsMicrounits}
                        cachedCalls={row.cachedCalls}
                        cacheSavingsCalls={row.cacheSavingsCalls}
                      />
                    </td>
                    <td className="actions">
                      <button
                        type="button"
                        className="usage-inline-filter"
                        aria-pressed={agentId === row.agentId}
                        title={
                          agentId === row.agentId
                            ? "Clear this agent filter"
                            : `Show only ${row.agentName}`
                        }
                        onClick={() =>
                          setAgentId(agentId === row.agentId ? "" : row.agentId)
                        }
                      >
                        {agentId === row.agentId ? "Filtered" : "Filter"}
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </PanelTable>
          </Panel>

          <Panel
            title="By model"
            description="Top models and presets by spend in this period."
            flush
          >
            <PanelTable
              label="Usage by model"
              className="usage-table usage-table--wide"
            >
              <thead>
                <tr>
                  <th>Model</th>
                  <th className="numeric">Calls</th>
                  <th>Hit rate</th>
                  <th className="numeric">Long hits (&gt;5m)</th>
                  <th className="numeric">Read / Write</th>
                  <th className="numeric">Cost</th>
                  <th className="numeric">Net savings</th>
                  <th>
                    <span className="sr-only">Filter</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {data.byModel.map((row) => (
                  <tr key={`${row.modelPreset ?? ""}:${row.model}`}>
                    <td className="usage-entity">
                      <span
                        className="usage-entity-name mono"
                        title={row.model}
                      >
                        {row.model}
                      </span>
                      {row.modelPreset ? (
                        <span
                          className="usage-entity-name cell-sub"
                          title={row.modelPreset}
                        >
                          {row.modelPreset}
                        </span>
                      ) : null}
                    </td>
                    <td className="numeric">{formatNumber(row.modelCalls)}</td>
                    <td>
                      <HitRateCell rate={row.cacheHitRate} />
                    </td>
                    <td className="numeric">
                      <LongHitsCell
                        cacheRead1hTokens={row.cacheRead1hTokens}
                        cacheReadOver1hTokens={row.cacheReadOver1hTokens}
                        longCacheHitCalls={row.longCacheHitCalls}
                      />
                    </td>
                    <td className="numeric">
                      {formatCompactNumber(row.cacheReadTokens)} /{" "}
                      {formatCompactNumber(row.cacheWriteTokens)}
                    </td>
                    <td className="numeric">
                      {formatUsdMicrounits(row.costMicrounits)}
                    </td>
                    <td className="numeric">
                      <SavingsCell
                        savingsMicrounits={row.estimatedCacheSavingsMicrounits}
                        cachedCalls={row.cachedCalls}
                        cacheSavingsCalls={row.cacheSavingsCalls}
                      />
                    </td>
                    <td className="actions">
                      <button
                        type="button"
                        className="usage-inline-filter"
                        aria-pressed={modelFilter === row.model}
                        title={
                          modelFilter === row.model
                            ? "Clear this model filter"
                            : `Show only ${row.model}`
                        }
                        onClick={() =>
                          setModelFilter(
                            modelFilter === row.model ? "" : row.model,
                          )
                        }
                      >
                        {modelFilter === row.model ? "Filtered" : "Filter"}
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </PanelTable>
          </Panel>
        </div>
      )}
    </Page>
  );
}

export { BarChart3 as UsageNavIcon };
