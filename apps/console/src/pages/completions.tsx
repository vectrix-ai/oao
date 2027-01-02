import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { useParams } from "react-router";
import {
  CompletionStatusSchema,
  type CompletionSummary,
  type CompletionListOptions,
} from "@oao/contracts";
import { useApi } from "../api/context";
import { Link } from "../components/project-link";
import {
  Button,
  EmptyState,
  ErrorState,
  Field,
  FilterBar,
  Input,
  JsonBlock,
  LoadingState,
  MetaGrid,
  Note,
  Page,
  PageHeader,
  Pagination,
  Panel,
  Select,
  StatusChip,
  TableCard,
  formatCost,
  formatDate,
  formatElapsed,
  formatNumber,
  humanize,
  shortId,
} from "../components/ui";

const formats = {
  text: "Text",
  json_schema: "JSON schema",
  json_object: "JSON object",
};
const tokens = (count: number | null) =>
  count === null ? "—" : formatNumber(count);
const cost = (row: CompletionSummary) =>
  formatCost(
    row.costMicrounits === null ? null : row.costMicrounits / 1_000_000,
  );
const duration = (row: CompletionSummary) =>
  row.completedAt
    ? formatElapsed(Date.parse(row.completedAt) - Date.parse(row.startedAt))
    : "—";
const sentence = (value: string) => {
  const text = humanize(value);
  return text.charAt(0).toUpperCase() + text.slice(1);
};
const limit = 25;

export function CompletionsPage() {
  const api = useApi();
  const [filters, setFilters] = useState<CompletionListOptions>({});
  const [cursors, setCursors] = useState<string[]>([]);
  const cursor = cursors.at(-1);
  const query = useQuery({
    queryKey: ["completions", filters, cursor],
    queryFn: () =>
      api.listCompletions({ ...filters, limit, ...(cursor ? { cursor } : {}) }),
    refetchInterval: (query) =>
      query.state.data?.data.some((row) => row.status === "in_progress")
        ? 5000
        : false,
  });
  const rows = query.data?.data;
  const next = query.data?.pageInfo.nextCursor;
  const filtered = Boolean(
    filters.status || filters.modelPreset || filters.createdOn,
  );
  function update(key: keyof CompletionListOptions, value: string) {
    const updated = { ...filters, [key]: value };
    if (!value) delete updated[key];
    setFilters(updated);
    setCursors([]);
  }
  return (
    <Page>
      <PageHeader
        eyebrow="Observe"
        title="Completions"
        description="One-shot model calls through the OpenAI-compatible endpoint, with their messages, answers, usage and cost."
      />
      <FilterBar label="Completion filters">
        <Field label="Status">
          <Select
            value={filters.status ?? ""}
            onChange={(event) => update("status", event.target.value)}
          >
            <option value="">All statuses</option>
            {CompletionStatusSchema.options.map((status) => (
              <option key={status} value={status}>
                {sentence(status)}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="Model preset">
          <Input
            list="completion-presets"
            placeholder="All presets"
            value={filters.modelPreset ?? ""}
            onChange={(event) => update("modelPreset", event.target.value)}
          />
          <datalist id="completion-presets">
            {[...new Set(rows?.map((row) => row.modelPreset))].map((key) => (
              <option key={key} value={key} />
            ))}
          </datalist>
        </Field>
        <Field label="Created on (UTC)">
          <Input
            type="date"
            value={filters.createdOn ?? ""}
            onChange={(event) => update("createdOn", event.target.value)}
          />
        </Field>
        {filtered ? (
          <Button
            size="sm"
            className="filter-reset"
            onClick={() => {
              setFilters({});
              setCursors([]);
            }}
          >
            Clear filters
          </Button>
        ) : null}
      </FilterBar>
      {query.isPending ? (
        <LoadingState label="Loading completions" />
      ) : query.isError ? (
        <ErrorState error={query.error} retry={() => void query.refetch()} />
      ) : !rows?.length ? (
        <EmptyState
          title={filtered ? "No matching completions" : "No completions yet"}
          description={
            filtered
              ? "Try clearing a filter."
              : "Call a project model preset through Chat Completions to see it here."
          }
        />
      ) : (
        <TableCard
          label="Completions table"
          caption="Completions in this project"
          footer={
            <Pagination
              page={cursors.length + 1}
              pageSize={limit}
              total={cursors.length * limit + rows.length}
              hasMore={Boolean(next)}
              onChange={(page) =>
                setCursors(
                  page <= cursors.length
                    ? cursors.slice(0, -1)
                    : next
                      ? [...cursors, next]
                      : cursors,
                )
              }
            />
          }
        >
          <thead>
            <tr>
              <th>Completion</th>
              <th>Status</th>
              <th>Model preset</th>
              <th>Format</th>
              <th className="numeric">Input</th>
              <th className="numeric">Output</th>
              <th className="numeric">Cost</th>
              <th>Duration</th>
              <th>Created</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.id}>
                <td>
                  <Link
                    className="completion-preview"
                    to={`/completions/${row.id}`}
                    title={row.preview ?? row.id}
                  >
                    {row.preview ??
                      (row.contentStored
                        ? "No user message"
                        : "Content not stored")}
                  </Link>
                  <div className="muted" title={row.id}>
                    <code>{shortId(row.id)}</code>
                  </div>
                </td>
                <td>
                  <StatusChip value={row.status} />
                </td>
                <td>
                  <code>{row.modelPreset}</code>
                </td>
                <td>
                  {formats[row.format]}
                  {row.streamed ? " · streamed" : ""}
                </td>
                <td className="numeric">{tokens(row.inputTokens)}</td>
                <td className="numeric">{tokens(row.outputTokens)}</td>
                <td className="numeric">{cost(row)}</td>
                <td>{duration(row)}</td>
                <td>{formatDate(row.startedAt)}</td>
              </tr>
            ))}
          </tbody>
        </TableCard>
      )}
    </Page>
  );
}

export function CompletionDetailPage() {
  const api = useApi();
  const { completionId = "" } = useParams();
  const query = useQuery({
    queryKey: ["completion", completionId],
    queryFn: () => api.getCompletion(completionId),
    refetchInterval: (query) =>
      query.state.data?.status === "in_progress" ? 5000 : false,
  });
  if (query.isPending) return <LoadingState label="Loading completion" />;
  if (query.isError)
    return (
      <ErrorState error={query.error} retry={() => void query.refetch()} />
    );
  const row = query.data;
  const strict =
    row.responseFormat?.type === "json_schema" &&
    row.responseFormat.json_schema.strict;
  return (
    <Page>
      <PageHeader
        breadcrumbs={[
          { label: "Completions", to: "/completions" },
          { label: shortId(row.id) },
        ]}
        title={row.preview ?? row.modelPreset}
        description={row.id}
        actions={<StatusChip value={row.status} />}
      />
      <MetaGrid
        items={[
          { label: "Created", value: formatDate(row.startedAt) },
          { label: "Model preset", value: row.modelPreset },
          { label: "Provider model", value: row.providerModel },
          {
            label: "Output",
            value: formats[row.format] + (strict ? ", strict" : ""),
          },
          { label: "Streamed", value: row.streamed ? "Yes" : "No" },
          { label: "Finish reason", value: row.finishReason ?? "—" },
          { label: "Input tokens", value: tokens(row.inputTokens) },
          { label: "Output tokens", value: tokens(row.outputTokens) },
          { label: "Cost", value: cost(row) },
          { label: "Duration", value: duration(row) },
          {
            label: "Called by",
            value: row.apiKeyName
              ? `API key “${row.apiKeyName}”`
              : shortId(row.createdByPrincipalId),
            title: row.createdByPrincipalId,
          },
          {
            label: "Parsed as JSON",
            value:
              row.parsedJson === null ? "—" : row.parsedJson ? "Yes" : "No",
          },
        ]}
      />
      {row.failureCode ? (
        <Note>{sentence(row.failureCode)}</Note>
      ) : row.status === "interrupted" ? (
        <Note>
          This call did not finish recording. Usage and cost are unavailable.
        </Note>
      ) : null}
      {row.contentStored ? (
        <>
          <Panel title="Messages">
            <div className="stack">
              {row.messages?.map((message, index) => (
                <div key={index}>
                  <strong>{message.role}</strong>
                  <pre className="code-block completion-text">
                    {typeof message.content === "string"
                      ? message.content
                      : message.content.map((part) => part.text).join("")}
                  </pre>
                </div>
              ))}
              {row.outputText !== null ? (
                <div>
                  <strong>
                    Assistant{row.status !== "completed" ? " (partial)" : ""}
                  </strong>
                  {row.parsedJson ? (
                    <JsonBlock value={row.outputText} />
                  ) : (
                    <pre className="code-block completion-text">
                      {row.outputText}
                    </pre>
                  )}
                </div>
              ) : null}
            </div>
          </Panel>
          <div className="completion-settings">
            <Panel title="Response format">
              <JsonBlock value={row.responseFormat ?? { type: row.format }} />
            </Panel>
            <Panel title="Request settings">
              <JsonBlock
                value={{
                  ...row.settings,
                  metadata: row.metadata,
                  user: row.endUser,
                }}
              />
            </Panel>
          </div>
        </>
      ) : (
        <Note>
          Content not stored. The caller set <code>store: false</code>.
        </Note>
      )}
    </Page>
  );
}
