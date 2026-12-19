import { MAX_SANDBOX_RETENTION_MINUTES } from "@oao/contracts";
import {
  Bot,
  Braces,
  ChevronRight,
  Pencil,
  Plus,
  Save,
  Trash2,
  Wrench,
} from "lucide-react";
import {
  useMutation,
  useQueries,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useEffect, useId, useState, type FormEvent } from "react";
import { useParams } from "react-router";
import { Link, useNavigate } from "../components/project-link";
import { boxdRegionLabel } from "../boxd-regions";
import { useApi } from "../api/context";
import { listAllPages } from "../api/paginate";
import type {
  AgentDelegate,
  AgentDetail,
  AgentSummary,
  AgentVersionConfig,
  HarnessOperationDefinition,
  ModelPreset,
  ProjectModelProvider,
  ProjectSandboxProvider,
  SandboxSnapshotEntry,
  SkillSummary,
  ToolDefinition,
  McpCredentialPolicy,
  McpToolset,
} from "../api/types";
import {
  describePresetProvider,
  describePresetRouting,
} from "../model-presets";
import {
  OaoToolGrantFields,
  defaultOaoToolGrant,
  describeOaoToolGrant,
  withoutOaoTools,
} from "./oao-tools";
import type { ComboboxOption } from "../components/ui";
import {
  Alert,
  Button,
  CheckboxRow,
  Chip,
  Combobox,
  ConfirmDialog,
  Dialog,
  EmptyState,
  EntityCell,
  ErrorState,
  Field,
  FieldRow,
  FilterBar,
  formatDate,
  FormError,
  IconButton,
  Input,
  JsonBlock,
  LoadingState,
  Page,
  PageHeader,
  Pagination,
  Panel,
  SearchField,
  Select,
  StatusChip,
  Switch,
  TableCard,
  Textarea,
  useToast,
  ValidationPanel,
} from "../components/ui";

const agentStatuses = ["", "published", "draft", "archived"];
type SandboxCapability = AgentVersionConfig["sandbox"]["capabilities"][number];

function parseToolsJson(value: string): {
  readonly tools: readonly ToolDefinition[];
  readonly error?: string;
} {
  try {
    const parsed: unknown = JSON.parse(value);
    if (!Array.isArray(parsed))
      return { tools: [], error: "Tools JSON must be an array." };
    if (
      parsed.some(
        (tool) => !tool || typeof tool !== "object" || Array.isArray(tool),
      )
    )
      return { tools: [], error: "Every tool must be a JSON object." };
    const tools = parsed as ToolDefinition[];
    if (
      tools.some(
        (tool) =>
          typeof tool.name !== "string" || tool.name.trim().length === 0,
      )
    )
      return { tools: [], error: "Every tool needs a non-empty string name." };
    return { tools };
  } catch (error) {
    return {
      tools: [],
      error: error instanceof Error ? error.message : "Tools JSON is invalid.",
    };
  }
}

function parseToolJson(value: string): {
  readonly tool?: ToolDefinition;
  readonly error?: string;
} {
  try {
    const parsed: unknown = JSON.parse(value);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
      return { error: "The tool must be a single JSON object." };
    const tool = parsed as ToolDefinition;
    if (typeof tool.name !== "string" || tool.name.trim().length === 0)
      return { error: "The tool needs a non-empty string name." };
    return { tool };
  } catch (error) {
    return {
      error: error instanceof Error ? error.message : "Tool JSON is invalid.",
    };
  }
}

/** Seed for a freshly added tool; the modal editor takes it from here. */
const TOOL_TEMPLATE = {
  schemaVersion: 1,
  name: "new_tool",
  description: "Describe when the model should use this tool.",
  owner: "caller",
  approval: "always",
  inputSchema: {
    type: "object",
    properties: {},
    required: [],
    additionalProperties: false,
  },
  outputSchema: {
    type: "object",
    properties: {},
    required: [],
    additionalProperties: false,
  },
};

const HARNESS_OPERATION_RESULT_SCHEMA = {
  type: "object",
  properties: {
    result: { type: "string", description: "The validated operation result." },
  },
  required: ["result"],
  additionalProperties: false,
};

function isObjectResultSchema(
  value: unknown,
): value is Readonly<Record<string, unknown>> {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    (value as Readonly<Record<string, unknown>>).type === "object"
  );
}

function serializedSchemaBytes(
  value: Readonly<Record<string, unknown>>,
): number {
  return new TextEncoder().encode(JSON.stringify(value)).byteLength;
}

const sandboxCapabilityOptions = [
  [
    "filesystem_read",
    "Read files",
    "Adds read. Shell also adds grep and glob.",
  ],
  ["filesystem_write", "Write files", "Adds write and edit."],
  ["shell", "Shell and search", "Adds bash, grep, and glob."],
  [
    "browser",
    "Browser session",
    "Adds navigate, accessibility snapshot, screenshot, and interaction tools.",
  ],
] as const satisfies readonly (readonly [SandboxCapability, string, string])[];

/**
 * Presets are append-only, so the list only ever grows: it is searched rather
 * than scrolled, and an unavailable preset stays visible but unselectable.
 */
function presetOptions(
  presets: readonly ModelPreset[],
  providers: readonly ProjectModelProvider[],
): readonly ComboboxOption[] {
  const providersById = new Map(
    providers.map((provider) => [provider.id, provider]),
  );
  return presets.map((preset) => {
    const provider = preset.providerId
      ? providersById.get(preset.providerId)
      : undefined;
    const providerLabel = describePresetProvider(preset, providersById);
    const sourceLabel =
      preset.origin === "deployment"
        ? "deployment"
        : (providerLabel ?? "project");
    return {
      value: preset.key,
      label: preset.displayName,
      description: preset.key,
      keywords: [
        preset.model,
        provider?.displayName,
        provider?.key,
        preset.providerType,
      ]
        .filter(Boolean)
        .join(" "),
      hint: preset.available
        ? sourceLabel
        : providerLabel
          ? `${providerLabel} · unavailable`
          : "unavailable",
      ...(preset.available ? {} : { disabled: true }),
    };
  });
}

function snapshotLabel(snapshot: SandboxSnapshotEntry): string {
  if (snapshot.providerType === "boxd")
    return `boxd Linux · ${snapshot.cpu} CPU · ${snapshot.memoryGiB} GiB`;
  const resources = `${snapshot.cpu} CPU · ${snapshot.memoryGiB} GiB · ${snapshot.diskGiB} GiB disk`;
  const image =
    snapshot.imageName && snapshot.imageName !== snapshot.name
      ? ` · ${snapshot.imageName}`
      : "";
  return `${snapshot.name}${image} · ${resources}${snapshot.available ? "" : ` · ${snapshot.state}`}`;
}

function validRetention(value: string) {
  return (
    value === "" ||
    (/^\d+$/u.test(value) && Number(value) <= MAX_SANDBOX_RETENTION_MINUTES)
  );
}

function SandboxRetentionField({
  value,
  onChange,
  disabled,
}: {
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly disabled: boolean;
}) {
  return (
    <Field
      label="Sandbox retention (minutes)"
      hint="Leave blank for provider defaults. Enter 0 to delete after backup or 1–43,200 to keep the machine for that many idle minutes. Both options require default storage."
    >
      <Input
        type="text"
        inputMode="numeric"
        placeholder="Provider default"
        value={value}
        disabled={disabled}
        onChange={(event) => onChange(event.target.value)}
        aria-invalid={!validRetention(value)}
      />
    </Field>
  );
}

function delegateSandboxMismatch(
  coordinator: AgentVersionConfig["sandbox"],
  child: AgentVersionConfig["sandbox"] | null | undefined,
): string | undefined {
  if (!child) return "this child does not have a published sandbox policy";
  if (coordinator.enabled !== child.enabled)
    return child.enabled
      ? "sandbox is enabled for this child but disabled for the coordinator"
      : "sandbox is disabled for this child, so it cannot share the coordinator workspace";
  if (coordinator.provider !== child.provider)
    return `sandbox provider ${child.provider} does not match coordinator provider ${coordinator.provider}`;
  if ((coordinator.snapshotId ?? null) !== (child.snapshotId ?? null))
    return "the sandbox image does not match the coordinator snapshot";
  if (coordinator.retentionMinutes !== child.retentionMinutes)
    return "sandbox retention does not match the coordinator";
  if (coordinator.network !== child.network)
    return `network policy ${child.network} does not match coordinator policy ${coordinator.network}`;
  return undefined;
}

/** One identity per link: a pinned version or a followed agent. */
function delegateTarget(delegate: AgentDelegate): string {
  return delegate.agentId !== undefined
    ? `agent:${delegate.agentId}`
    : `version:${delegate.agentVersionId}`;
}

/**
 * The roster entry a delegate links to. A followed delegate names its agent;
 * a pinned one is matched by version: the agent's latest, or an older one
 * whose owner is known. An older pin whose owner is not known yet falls back
 * to the delegate key, which defaults to the child agent's key; that match
 * is for display only and never lets the delegate follow the agent.
 */
function delegateCandidate(
  delegate: AgentDelegate,
  candidates: readonly AgentSummary[],
  versionOwners: ReadonlyMap<string, string> = new Map(),
): AgentSummary | undefined {
  if (delegate.agentId !== undefined)
    return candidates.find((item) => item.id === delegate.agentId);
  const owner = versionOwners.get(delegate.agentVersionId);
  return (
    candidates.find(
      (item) => item.latestVersionId === delegate.agentVersionId,
    ) ??
    (owner === undefined
      ? undefined
      : candidates.find((item) => item.id === owner)) ??
    candidates.find((item) => item.key === delegate.key)
  );
}

/** Whether a roster entry is already linked, pinned at its latest or followed. */
function isLinkedDelegate(
  candidate: AgentSummary,
  delegates: readonly AgentDelegate[],
): boolean {
  return delegates.some((delegate) =>
    delegate.agentId !== undefined
      ? delegate.agentId === candidate.id
      : candidate.latestVersionId != null &&
        delegate.agentVersionId === candidate.latestVersionId,
  );
}

/**
 * A config without followed Skills, the text publication setting, or the
 * prompt suggestion setting, so the editor's own values replace them.
 */
function withoutFollowedSkills(config: AgentVersionConfig): AgentVersionConfig {
  const copy: { -readonly [Key in keyof AgentVersionConfig]?: unknown } = {
    ...config,
  };
  delete copy.skillIds;
  delete copy.publishTextBeforeToolCalls;
  delete copy.promptSuggestions;
  return copy as AgentVersionConfig;
}

/**
 * Searchable roster of every other agent in the project. Only sandbox-
 * compatible published agents can be picked; the rest stay visible with the
 * reason, so a missing candidate is explained rather than silently absent.
 */
function DelegatePickerDialog({
  candidates,
  linked,
  coordinatorSandbox,
  onClose,
  onAdd,
}: {
  readonly candidates: readonly AgentSummary[];
  readonly linked: readonly AgentDelegate[];
  readonly coordinatorSandbox: AgentVersionConfig["sandbox"];
  readonly onClose: () => void;
  readonly onAdd: (picked: readonly AgentSummary[]) => void;
}) {
  const [search, setSearch] = useState("");
  const [pickedIds, setPickedIds] = useState<readonly string[]>([]);
  const unlinked = candidates.filter(
    (candidate) => !isLinkedDelegate(candidate, linked),
  );
  const needle = search.trim().toLowerCase();
  const matches = needle
    ? unlinked.filter((candidate) =>
        `${candidate.name} ${candidate.key} ${candidate.description}`
          .toLowerCase()
          .includes(needle),
      )
    : unlinked;
  const picked = unlinked.filter((candidate) =>
    pickedIds.includes(candidate.id),
  );
  return (
    <Dialog
      title="Add delegates"
      description="Pick published agents this coordinator may hand work to. Each pick pins the agent's current version; switch a linked delegate to Latest version to follow new publications instead."
      wide
      onClose={onClose}
      onSubmit={(event) => {
        event.preventDefault();
        onAdd(picked);
      }}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button
            variant="primary"
            type="submit"
            disabled={picked.length === 0}
          >
            {picked.length > 1
              ? `Add ${picked.length} delegates`
              : "Add delegate"}
          </Button>
        </>
      }
    >
      <Alert tone="info" role="status">
        A child can be selected only when its latest version has the same
        sandbox enabled state, provider, snapshot, network policy and retention
        as this coordinator. Tool capabilities may differ.
      </Alert>
      <SearchField value={search} onChange={setSearch} label="Search agents" />
      {unlinked.length === 0 ? (
        <EmptyState
          icon="⇢"
          title="Every available agent is already linked"
          description="Publish another agent to add it here."
        />
      ) : matches.length === 0 ? (
        <EmptyState
          icon="⇢"
          title="No matching agents"
          description="Try a different name, key, or description."
        />
      ) : (
        <div className="stack delegate-picker-list">
          {matches.map((candidate) => {
            const hasPublishedVersion =
              candidate.status === "published" &&
              candidate.version != null &&
              candidate.latestVersionId != null;
            const mismatch = delegateSandboxMismatch(
              coordinatorSandbox,
              candidate.sandbox,
            );
            return (
              <CheckboxRow
                key={candidate.id}
                label={`${candidate.name} · ${candidate.version == null ? "draft" : `v${candidate.version}`}`}
                description={`${candidate.description} ${
                  mismatch
                    ? `Unavailable — ${mismatch}. Publish a compatible child version first.`
                    : "Sandbox-compatible with this coordinator."
                } ${
                  candidate.latestVersionId == null
                    ? "No published version is available."
                    : `Exact version ${candidate.latestVersionId}.`
                }`}
                checked={pickedIds.includes(candidate.id)}
                disabled={!hasPublishedVersion || mismatch !== undefined}
                onChange={(event) =>
                  setPickedIds((current) =>
                    event.target.checked
                      ? [...current, candidate.id]
                      : current.filter((id) => id !== candidate.id),
                  )
                }
              />
            );
          })}
        </div>
      )}
    </Dialog>
  );
}

/** One line of preset facts under the picker; the name is already in the field. */
function PresetMeta({
  preset,
  providers,
}: {
  readonly preset: ModelPreset;
  readonly providers: readonly ProjectModelProvider[];
}) {
  const providerLabel = describePresetProvider(
    preset,
    new Map(providers.map((provider) => [provider.id, provider])),
  );
  return (
    <p className="preset-meta">
      <code>{preset.model}</code>
      {providerLabel ? (
        <>
          <span aria-hidden="true">·</span>
          <span>{providerLabel}</span>
        </>
      ) : null}
      <span aria-hidden="true">·</span>
      <span>
        {preset.origin === "deployment"
          ? "Deployment preset"
          : "Project preset"}
      </span>
      <span aria-hidden="true">·</span>
      <span>{describePresetRouting(preset)}</span>
      <Link to="/models">Manage models</Link>
    </p>
  );
}

function initialAgentConfig(
  name: string,
  modelPreset: string,
  sandboxProvider: string,
): AgentVersionConfig {
  return {
    systemPrompt: `You are ${name}, a helpful managed agent. Complete the user's request carefully and do not expose secrets or internal reasoning.`,
    modelPreset,
    tools: [],
    harnessOperations: [],
    skillVersionIds: [],
    mcpBindings: [],
    delegates: [],
    sandbox: {
      enabled: false,
      provider: sandboxProvider,
      network: "none",
      capabilities: ["filesystem_read", "filesystem_write", "shell"],
    },
    limits: { maxTurns: 32, timeoutMs: 60_000 },
  };
}

interface CreateAgentInput {
  readonly name: string;
  readonly description: string;
  readonly modelPreset: string;
  readonly sandbox: AgentVersionConfig["sandbox"];
  readonly skillVersionIds: readonly string[];
}

export function AgentsPage() {
  const api = useApi();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const notify = useToast();
  const [search, setSearch] = useState("");
  const [status, setStatus] = useState("");
  const [date, setDate] = useState("");
  const [page, setPage] = useState(1);
  const [creating, setCreating] = useState(false);
  const [deleting, setDeleting] = useState<AgentSummary | null>(null);
  const query = useQuery({
    queryKey: ["agents", { search, status, date, page }],
    queryFn: () => api.listAgents({ search, status, date, page }),
  });
  const modelPresets = useQuery({
    queryKey: ["model-presets"],
    queryFn: () => api.listModelPresets(),
  });
  const modelProviders = useQuery({
    queryKey: ["model-providers"],
    queryFn: () => api.listModelProviders(),
  });
  const sandboxProviders = useQuery({
    queryKey: ["sandbox-providers"],
    queryFn: () => api.listSandboxProviders(),
  });
  const skills = useQuery({
    queryKey: ["skills"],
    queryFn: () => api.listSkills({}),
  });
  const create = useMutation({
    mutationFn: (input: CreateAgentInput) => {
      const config = initialAgentConfig(
        input.name,
        input.modelPreset,
        input.sandbox.provider,
      );
      return api.createAgent({
        name: input.name,
        description: input.description,
        initialConfig: {
          ...config,
          sandbox: input.sandbox,
          skillVersionIds: input.skillVersionIds,
        },
      });
    },
    onSuccess: async (agent) => {
      await queryClient.invalidateQueries({ queryKey: ["agents"] });
      setCreating(false);
      notify("Agent created.");
      navigate(`/agents/${agent.id}`);
    },
  });
  const remove = useMutation({
    mutationFn: (agent: AgentSummary) => api.deleteAgent(agent.id),
    onSuccess: async (_result, agent) => {
      await queryClient.invalidateQueries({ queryKey: ["agents"] });
      setDeleting(null);
      notify(`Deleted ${agent.name}.`);
    },
  });
  const filtered = Boolean(search || status || date);
  const openCreate = () => setCreating(true);

  return (
    <Page>
      <PageHeader
        eyebrow="Build"
        title="Agents"
        description="Versioned agent definitions, approved models, tools, and sandbox policies."
        actions={
          <Button
            variant="primary"
            icon={<Plus size={15} />}
            onClick={openCreate}
          >
            Create agent
          </Button>
        }
      />
      <FilterBar label="Agent filters">
        <SearchField
          value={search}
          onChange={(value) => {
            setSearch(value);
            setPage(1);
          }}
          label="Search agents"
        />
        <Field label="Status">
          <Select
            value={status}
            onChange={(event) => {
              setStatus(event.target.value);
              setPage(1);
            }}
          >
            {agentStatuses.map((value) => (
              <option key={value} value={value}>
                {value
                  ? value[0]!.toUpperCase() + value.slice(1)
                  : "All statuses"}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="Created on">
          <Input
            type="date"
            value={date}
            onChange={(event) => {
              setDate(event.target.value);
              setPage(1);
            }}
          />
        </Field>
        {filtered ? (
          <Button
            className="filter-reset"
            size="sm"
            onClick={() => {
              setSearch("");
              setStatus("");
              setDate("");
              setPage(1);
            }}
          >
            Clear filters
          </Button>
        ) : null}
      </FilterBar>
      {query.isPending ? (
        <LoadingState label="Loading agents" />
      ) : query.isError ? (
        <ErrorState error={query.error} retry={() => void query.refetch()} />
      ) : query.data.data.length === 0 ? (
        <EmptyState
          title={filtered ? "No matching agents" : "No agents yet"}
          description={
            filtered
              ? "Try clearing one or more filters."
              : "An agent is a durable runtime with a versioned prompt, approved model, and tool policy."
          }
          action={
            filtered ? undefined : (
              <Button variant="primary" size="sm" onClick={openCreate}>
                Create agent
              </Button>
            )
          }
        />
      ) : (
        <TableCard
          label="Agents table"
          caption="Agents in this project"
          footer={
            <Pagination
              page={query.data.page}
              pageSize={query.data.pageSize}
              total={query.data.total}
              hasMore={query.data.hasMore === true}
              onChange={setPage}
            />
          }
        >
          <thead>
            <tr>
              <th>Name</th>
              <th>Model</th>
              <th>Status</th>
              <th>Version</th>
              <th>Created</th>
              <th>Updated</th>
              <th className="table-actions-head">
                <span className="sr-only">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {query.data.data.map((agent) => (
              <tr key={agent.id}>
                <td>
                  <Link to={`/agents/${agent.id}`}>
                    <EntityCell
                      icon={<Bot size={15} />}
                      name={agent.name}
                      meta={agent.key}
                    />
                  </Link>
                </td>
                <td className="mono">{agent.model ?? "Not published"}</td>
                <td>
                  <StatusChip value={agent.status} />
                </td>
                <td className="mono">
                  {agent.version == null ? "Draft" : `v${agent.version}`}
                </td>
                <td>{formatDate(agent.createdAt)}</td>
                <td>{formatDate(agent.updatedAt)}</td>
                <td className="table-actions">
                  <IconButton
                    label={`Delete agent ${agent.name}`}
                    title="Delete agent"
                    onClick={() => setDeleting(agent)}
                  >
                    <Trash2 size={14} aria-hidden="true" />
                  </IconButton>
                </td>
              </tr>
            ))}
          </tbody>
        </TableCard>
      )}
      {deleting ? (
        <DeleteAgentDialog
          agent={deleting}
          pending={remove.isPending}
          error={remove.error}
          onClose={() => {
            remove.reset();
            setDeleting(null);
          }}
          onConfirm={() => remove.mutate(deleting)}
        />
      ) : null}
      {creating ? (
        <CreateAgentDialog
          pending={create.isPending}
          error={create.error}
          modelPresets={modelPresets.data?.data ?? []}
          modelPresetsPending={modelPresets.isPending}
          modelPresetsError={modelPresets.error}
          modelProviders={modelProviders.data ?? []}
          sandboxProviders={sandboxProviders.data?.data ?? []}
          sandboxProvidersPending={sandboxProviders.isPending}
          sandboxProvidersError={sandboxProviders.error}
          skills={skills.data?.data ?? []}
          onClose={() => setCreating(false)}
          onSubmit={(input) => create.mutate(input)}
        />
      ) : null}
    </Page>
  );
}

/** Confirms deletion; the agent is archived, so past sessions stay readable. */
function DeleteAgentDialog({
  agent,
  pending,
  error,
  onClose,
  onConfirm,
}: {
  readonly agent: Pick<AgentSummary, "name" | "key">;
  readonly pending: boolean;
  readonly error: Error | null;
  readonly onClose: () => void;
  readonly onConfirm: () => void;
}) {
  return (
    <ConfirmDialog
      title={`Delete “${agent.name}”?`}
      description={`The agent ${agent.key} disappears from this project: it can no longer start sessions, be published, or be picked as a delegate. Existing sessions keep their transcripts, and the key becomes free for a new agent.`}
      confirmLabel="Delete agent"
      pending={pending}
      error={error?.message ?? null}
      onClose={onClose}
      onConfirm={onConfirm}
    />
  );
}

function CreateAgentDialog({
  pending,
  error,
  modelPresets,
  modelPresetsPending,
  modelPresetsError,
  modelProviders,
  sandboxProviders,
  sandboxProvidersPending,
  sandboxProvidersError,
  skills,
  onClose,
  onSubmit,
}: {
  readonly pending: boolean;
  readonly error: Error | null;
  readonly modelPresets: readonly ModelPreset[];
  readonly modelPresetsPending: boolean;
  readonly modelPresetsError: Error | null;
  readonly modelProviders: readonly ProjectModelProvider[];
  readonly sandboxProviders: readonly ProjectSandboxProvider[];
  readonly sandboxProvidersPending: boolean;
  readonly sandboxProvidersError: Error | null;
  readonly skills: readonly SkillSummary[];
  readonly onClose: () => void;
  readonly onSubmit: (input: CreateAgentInput) => void;
}) {
  const [modelPreset, setModelPreset] = useState("");
  const [retention, setRetention] = useState("");
  const [sandboxEnabled, setSandboxEnabled] = useState(false);
  const [sandboxProvider, setSandboxProvider] = useState("");
  const [snapshotId, setSnapshotId] = useState("");
  const [network, setNetwork] = useState<"none" | "restricted">("none");
  const [sandboxCapabilities, setSandboxCapabilities] = useState<
    readonly SandboxCapability[]
  >(["filesystem_read", "filesystem_write", "shell"]);
  const [skillVersionIds, setSkillVersionIds] = useState<readonly string[]>([]);
  const selectedPreset = modelPresets.find(
    (preset) => preset.key === modelPreset,
  );
  const availablePresets = modelPresets.filter((preset) => preset.available);
  const selectedSandboxProvider = sandboxProviders.find(
    (provider) => provider.key === sandboxProvider,
  );
  const api = useApi();
  const isBoxd = selectedSandboxProvider?.providerType === "boxd";
  const snapshots = useQuery({
    queryKey: ["sandbox-snapshots", selectedSandboxProvider?.id],
    queryFn: () => api.listSandboxSnapshots(selectedSandboxProvider!.id),
    enabled: sandboxEnabled && Boolean(selectedSandboxProvider),
  });
  useEffect(() => {
    if (!availablePresets.some((preset) => preset.key === modelPreset))
      setModelPreset(availablePresets[0]?.key ?? "");
  }, [availablePresets, modelPreset]);
  useEffect(() => {
    if (!sandboxProviders.some((provider) => provider.key === sandboxProvider))
      setSandboxProvider(sandboxProviders[0]?.key ?? "");
  }, [sandboxProvider, sandboxProviders]);
  const canSubmit =
    !pending &&
    !modelPresetsPending &&
    !modelPresetsError &&
    availablePresets.some((preset) => preset.key === modelPreset) &&
    (!sandboxEnabled ||
      (validRetention(retention) &&
        !sandboxProvidersPending &&
        !sandboxProvidersError &&
        sandboxProviders.some((provider) => provider.key === sandboxProvider) &&
        snapshotId.length > 0 &&
        (snapshots.data?.data ?? []).some(
          (snapshot) => snapshot.id === snapshotId && snapshot.available,
        )));

  return (
    <Dialog
      title="Create agent"
      description="Creates the definition together with a valid, immutable first version."
      wide
      onClose={onClose}
      onSubmit={(event: FormEvent<HTMLFormElement>) => {
        event.preventDefault();
        const data = new FormData(event.currentTarget);
        onSubmit({
          name: String(data.get("name") ?? ""),
          description: String(data.get("description") ?? ""),
          modelPreset: String(data.get("modelPreset") ?? ""),
          sandbox: {
            enabled: sandboxEnabled,
            provider: sandboxEnabled ? sandboxProvider : "not-configured",
            ...(sandboxEnabled && snapshotId ? { snapshotId } : {}),
            ...(sandboxEnabled && retention !== ""
              ? { retentionMinutes: Number(retention) }
              : {}),
            network,
            capabilities: sandboxCapabilities,
          },
          skillVersionIds,
        });
      }}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button
            variant="primary"
            type="submit"
            loading={pending}
            disabled={!canSubmit}
          >
            {pending ? "Creating…" : "Create agent"}
          </Button>
        </>
      }
    >
      <Field label="Name">
        <Input
          name="name"
          required
          minLength={2}
          autoFocus
          placeholder="e.g. Support operator"
        />
      </Field>
      <Field label="Description">
        <Textarea
          name="description"
          rows={3}
          maxLength={2000}
          placeholder="What should this agent do?"
        />
      </Field>
      <Field
        label="Skills"
        hint="Exact versions are frozen into agent version 1 and inherited by every new session."
      >
        {skills.length === 0 ? (
          <p className="muted">
            No active Skills are available. <Link to="/skills">Create one</Link>
            .
          </p>
        ) : (
          <div className="stack">
            {skills
              .filter((skill) => skill.status === "active" && !skill.disabledAt)
              .map((skill) => (
                <CheckboxRow
                  key={skill.id}
                  label={`${skill.displayName} · v${skill.version}`}
                  description={skill.description}
                  checked={skillVersionIds.includes(skill.latestVersionId)}
                  disabled={pending}
                  onChange={(event) =>
                    setSkillVersionIds((current) =>
                      event.target.checked
                        ? [...current, skill.latestVersionId]
                        : current.filter((id) => id !== skill.latestVersionId),
                    )
                  }
                />
              ))}
          </div>
        )}
      </Field>
      <Field
        label="Approved model preset"
        hint="The first immutable version will be published with this preset."
      >
        <Combobox
          label="Approved model preset"
          name="modelPreset"
          value={modelPreset}
          options={presetOptions(modelPresets, modelProviders)}
          onChange={setModelPreset}
          disabled={
            pending || modelPresetsPending || Boolean(modelPresetsError)
          }
          loading={modelPresetsPending}
          {...(modelPresetsError
            ? { errorMessage: modelPresetsError.message }
            : {})}
          emptyMessage="No approved preset matches this search"
          placeholder="Search approved presets…"
        />
      </Field>
      {selectedPreset && !modelPresetsError ? (
        <PresetMeta preset={selectedPreset} providers={modelProviders} />
      ) : (
        <Alert
          tone={modelPresetsError ? "danger" : "info"}
          role={modelPresetsError ? "alert" : "status"}
        >
          {modelPresetsError ? (
            <>
              <strong>Model presets could not be loaded.</strong>
              <span>{modelPresetsError.message}</span>
            </>
          ) : modelPresetsPending ? (
            <>
              <strong>Loading approved model presets</strong>
              <span>
                The agent can be created after the project catalog loads.
              </span>
            </>
          ) : (
            <>
              <strong>Select an approved model preset</strong>
              <span>
                Add or repair project presets from{" "}
                <Link to="/models">Models</Link>.
              </span>
            </>
          )}
        </Alert>
      )}
      <div className="stack">
        <Switch
          label="Enable sandbox"
          checked={sandboxEnabled}
          disabled={pending}
          onChange={setSandboxEnabled}
        />
        <FieldRow>
          <Field
            label="Sandbox provider"
            hint="Choose an organization sandbox connection."
          >
            <Select
              value={sandboxProvider}
              disabled={pending}
              onChange={(event) => {
                setSandboxProvider(event.target.value);
                setSnapshotId("");
              }}
            >
              {sandboxProviders.map((provider) => (
                <option key={provider.id} value={provider.key}>
                  {provider.displayName} · {provider.providerType}
                  {provider.providerType === "boxd"
                    ? " · " + boxdRegionLabel(provider.target)
                    : ""}
                </option>
              ))}
            </Select>
          </Field>
          <Field
            label={isBoxd ? "boxd machine preset" : "Daytona snapshot"}
            hint={
              isBoxd
                ? "Choose the CPU and memory for the Linux machine."
                : "Select an active snapshot returned by the connected Daytona account."
            }
          >
            <Select
              value={snapshotId}
              disabled={
                pending ||
                !sandboxEnabled ||
                !selectedSandboxProvider ||
                snapshots.isPending ||
                snapshots.isError
              }
              onChange={(event) => setSnapshotId(event.target.value)}
            >
              <option value="" disabled>
                {isBoxd
                  ? "Select a boxd machine preset"
                  : "Select an active Daytona snapshot"}
              </option>
              {(snapshots.data?.data ?? []).map((snapshot) => (
                <option
                  key={snapshot.id}
                  value={snapshot.id}
                  disabled={!snapshot.available}
                >
                  {snapshotLabel(snapshot)}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="Network policy">
            <Select
              value={network}
              disabled={pending || !sandboxEnabled}
              onChange={(event) =>
                setNetwork(event.target.value as "none" | "restricted")
              }
            >
              <option value="none">No network</option>
              <option value="restricted">Restricted</option>
            </Select>
          </Field>
        </FieldRow>
        <SandboxRetentionField
          value={retention}
          onChange={setRetention}
          disabled={pending || !sandboxEnabled}
        />
        {snapshots.isError ? (
          <Alert tone="danger" role="alert">
            <strong>Sandbox options could not be loaded.</strong>
            <span>{snapshots.error.message}</span>
          </Alert>
        ) : snapshots.isPending && sandboxEnabled ? (
          <Alert tone="info" role="status">
            <strong>Loading sandbox options</strong>
          </Alert>
        ) : sandboxEnabled &&
          snapshots.data &&
          !snapshots.data.data.some((snapshot) => snapshot.available) ? (
          <Alert tone="warning" role="alert">
            <strong>No active sandbox options are available.</strong>
            <span>Check your provider account, then try again.</span>
          </Alert>
        ) : null}
        {sandboxProvidersError ? (
          <Alert tone="danger" role="alert">
            <strong>Sandbox providers could not be loaded.</strong>
            <span>{sandboxProvidersError.message}</span>
          </Alert>
        ) : sandboxProvidersPending ? (
          <Alert tone="info" role="status">
            <strong>Loading sandbox providers</strong>
          </Alert>
        ) : sandboxProviders.length === 0 ? (
          <Alert tone="info" role="status">
            <strong>No sandbox provider configured.</strong>
            <span>
              Add a connection in{" "}
              <Link to="/sandbox-providers">Sandbox providers</Link>.
            </span>
          </Alert>
        ) : null}
        <div className="field-row">
          {sandboxCapabilityOptions.map(([capability, label, description]) => (
            <CheckboxRow
              key={capability}
              label={label}
              description={description}
              checked={sandboxCapabilities.includes(capability)}
              disabled={pending || !sandboxEnabled}
              onChange={(event) =>
                setSandboxCapabilities((current) =>
                  event.target.checked
                    ? [...current, capability]
                    : current.filter((entry) => entry !== capability),
                )
              }
            />
          ))}
        </div>
      </div>
      {error ? <FormError>{error.message}</FormError> : null}
    </Dialog>
  );
}

export function AgentDetailPage() {
  const { agentId = "" } = useParams();
  const api = useApi();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const notify = useToast();
  const query = useQuery({
    queryKey: ["agent", agentId],
    queryFn: () => api.getAgent(agentId),
  });
  const modelPresets = useQuery({
    queryKey: ["model-presets"],
    queryFn: () => api.listModelPresets(),
  });
  const modelProviders = useQuery({
    queryKey: ["model-providers"],
    queryFn: () => api.listModelProviders(),
  });
  const sandboxProviders = useQuery({
    queryKey: ["sandbox-providers"],
    queryFn: () => api.listSandboxProviders(),
  });
  // Every page: the editor tells a bound Skill that was removed from one
  // that is merely past the first page.
  const skills = useQuery({
    queryKey: ["skills", "agent-editor"],
    queryFn: () => listAllPages((page) => api.listSkills({ page })),
  });
  const agents = useQuery({
    queryKey: ["agents", "delegate-roster"],
    queryFn: () =>
      listAllPages((page) =>
        api.listAgents({ page, pageSize: Number.POSITIVE_INFINITY }),
      ),
  });
  const mcpToolsets = useQuery({
    queryKey: ["mcp-toolsets"],
    queryFn: () => api.listMcpToolsets(),
  });
  const mcpPolicies = useQuery({
    queryKey: ["mcp-credential-policies"],
    queryFn: () => api.listMcpCredentialPolicies(),
  });
  const publish = useMutation({
    mutationFn: (config: AgentVersionConfig) =>
      api.publishAgentVersion(agentId, config),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ["agent", agentId] });
      await queryClient.invalidateQueries({ queryKey: ["agents"] });
      notify("New agent version published.");
    },
  });
  const remove = useMutation({
    mutationFn: () => api.deleteAgent(agentId),
    onSuccess: async () => {
      queryClient.removeQueries({ queryKey: ["agent", agentId] });
      await queryClient.invalidateQueries({ queryKey: ["agents"] });
      notify(`Deleted ${query.data?.name ?? "agent"}.`);
      navigate("/agents");
    },
  });
  if (query.isPending)
    return (
      <Page>
        <LoadingState label="Loading agent" rows={7} />
      </Page>
    );
  if (query.isError)
    return (
      <Page>
        <ErrorState error={query.error} retry={() => void query.refetch()} />
      </Page>
    );
  return (
    <AgentEditor
      key={`${query.data.id}:${query.data.version}`}
      agent={query.data}
      publishing={publish.isPending}
      publishError={publish.error}
      onPublish={(config) => publish.mutate(config)}
      deleting={remove.isPending}
      deleteError={remove.error}
      onDelete={() => remove.mutate()}
      onDeleteReset={() => remove.reset()}
      modelPresets={modelPresets.data?.data ?? []}
      modelProviders={modelProviders.data ?? []}
      sandboxProviders={sandboxProviders.data?.data ?? []}
      sandboxProvidersError={sandboxProviders.error}
      skills={skills.data ?? []}
      skillsLoaded={skills.isSuccess}
      mcpToolsets={mcpToolsets.data?.data ?? []}
      mcpPolicies={mcpPolicies.data?.data ?? []}
      availableAgents={(agents.data ?? []).filter(
        (candidate) => candidate.id !== query.data.id,
      )}
    />
  );
}

function AgentEditor({
  agent,
  publishing,
  publishError,
  onPublish,
  deleting,
  deleteError,
  onDelete,
  onDeleteReset,
  modelPresets,
  modelProviders,
  sandboxProviders,
  sandboxProvidersError,
  skills,
  skillsLoaded,
  mcpToolsets,
  mcpPolicies,
  availableAgents,
}: {
  readonly agent: Awaited<ReturnType<ReturnType<typeof useApi>["getAgent"]>>;
  readonly publishing: boolean;
  readonly publishError: Error | null;
  readonly onPublish: (config: AgentVersionConfig) => void;
  readonly deleting: boolean;
  readonly deleteError: Error | null;
  readonly onDelete: () => void;
  readonly onDeleteReset: () => void;
  readonly modelPresets: readonly ModelPreset[];
  readonly modelProviders: readonly ProjectModelProvider[];
  readonly sandboxProviders: readonly ProjectSandboxProvider[];
  readonly sandboxProvidersError: Error | null;
  readonly skills: readonly SkillSummary[];
  readonly skillsLoaded: boolean;
  readonly mcpToolsets: readonly McpToolset[];
  readonly mcpPolicies: readonly McpCredentialPolicy[];
  readonly availableAgents: readonly AgentSummary[];
}) {
  const api = useApi();
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [selectedVersion, setSelectedVersion] = useState(agent.version);
  const selected =
    agent.versions.find((version) => version.version === selectedVersion) ??
    agent.versions[0];
  const baseConfig = selected?.config ?? initialAgentConfig(agent.name, "", "");
  const [instructions, setInstructions] = useState(baseConfig.systemPrompt);
  const [modelPreset, setModelPreset] = useState(baseConfig.modelPreset);
  const [sandboxEnabled, setSandboxEnabled] = useState(
    baseConfig.sandbox.enabled,
  );
  const [retention, setRetention] = useState(
    String(baseConfig.sandbox.retentionMinutes ?? ""),
  );
  const [network, setNetwork] = useState(baseConfig.sandbox.network);
  const [sandboxProvider, setSandboxProvider] = useState(
    baseConfig.sandbox.provider,
  );
  const [snapshotId, setSnapshotId] = useState(
    baseConfig.sandbox.snapshotId ?? "",
  );
  const [sandboxCapabilities, setSandboxCapabilities] = useState(
    baseConfig.sandbox.capabilities,
  );
  const [maxTurns, setMaxTurns] = useState(baseConfig.limits.maxTurns);
  const [timeout, setTimeoutValue] = useState(baseConfig.limits.timeoutMs);
  const [skillVersionIds, setSkillVersionIds] = useState(
    baseConfig.skillVersionIds ?? [],
  );
  const [skillIds, setSkillIds] = useState(baseConfig.skillIds ?? []);
  const [mcpBindings, setMcpBindings] = useState(baseConfig.mcpBindings ?? []);
  const [delegates, setDelegates] = useState(baseConfig.delegates ?? []);
  // An older pin's owner is found by its version. The agent its key matches
  // is checked first; only a pin it does not own (a custom key, or one that
  // another agent reused) loads the other agents' versions. Following an
  // agent needs that owner confirmed.
  const olderPins = delegates.filter(
    (delegate) =>
      delegate.agentId === undefined &&
      !availableAgents.some(
        (item) => item.latestVersionId === delegate.agentVersionId,
      ),
  );
  const keyMatchedAgentIds = [
    ...new Set(
      olderPins.flatMap((delegate) => {
        const match = availableAgents.find((item) => item.key === delegate.key);
        return match ? [match.id] : [];
      }),
    ),
  ];
  const agentVersionQuery = (id: string) => ({
    queryKey: ["agent", id],
    queryFn: () => api.getAgent(id),
  });
  const keyMatchedAgents = useQueries({
    queries: keyMatchedAgentIds.map(agentVersionQuery),
  });
  const ownersOf = (
    results: readonly { readonly data?: AgentDetail | undefined }[],
  ): (readonly [string, string])[] =>
    results.flatMap((result) =>
      result.data
        ? result.data.versions.map(
            (version) => [version.id, result.data!.id] as const,
          )
        : [],
    );
  const keyMatchedOwners = new Map(ownersOf(keyMatchedAgents));
  const otherAgentIds =
    keyMatchedAgents.every((result) => !result.isPending) &&
    olderPins.some(
      (delegate) => !keyMatchedOwners.has(delegate.agentVersionId ?? ""),
    )
      ? availableAgents
          .map((item) => item.id)
          .filter((id) => !keyMatchedAgentIds.includes(id))
      : [];
  const otherAgents = useQueries({
    queries: otherAgentIds.map(agentVersionQuery),
  });
  const versionOwners = new Map<string, string>([
    ...keyMatchedOwners,
    ...ownersOf(otherAgents),
  ]);
  const [delegatePicker, setDelegatePicker] = useState(false);
  const [oaoTools, setOaoTools] = useState(baseConfig.oaoTools);
  const [publishText, setPublishText] = useState(
    baseConfig.publishTextBeforeToolCalls === true,
  );
  const [promptSuggestions, setPromptSuggestions] = useState(
    baseConfig.promptSuggestions === true,
  );
  const [tools, setTools] = useState<readonly ToolDefinition[]>(
    baseConfig.tools,
  );
  const [harnessOperations, setHarnessOperations] = useState<
    readonly HarnessOperationDefinition[]
  >(baseConfig.harnessOperations ?? []);
  const [toolEditor, setToolEditor] = useState<number | "new" | null>(null);
  const [harnessOperationEditor, setHarnessOperationEditor] = useState<
    number | "new" | null
  >(null);
  const [bulkToolEditor, setBulkToolEditor] = useState(false);
  const selectedSandboxProvider = sandboxProviders.find(
    (provider) => provider.key === sandboxProvider,
  );
  const isBoxd = selectedSandboxProvider?.providerType === "boxd";
  const snapshots = useQuery({
    queryKey: ["sandbox-snapshots", selectedSandboxProvider?.id],
    queryFn: () => api.listSandboxSnapshots(selectedSandboxProvider!.id),
    enabled: Boolean(selectedSandboxProvider),
  });
  const isLatest = !selected || selectedVersion === agent.version;
  const selectedPreset = modelPresets.find(
    (preset) => preset.key === modelPreset,
  );
  const chooseVersion = (version: number) => {
    const next = agent.versions.find((item) => item.version === version);
    if (!next) return;
    setSelectedVersion(version);
    setInstructions(next.config.systemPrompt);
    setModelPreset(next.config.modelPreset);
    setSandboxEnabled(next.config.sandbox.enabled);
    setSandboxProvider(next.config.sandbox.provider);
    setSnapshotId(next.config.sandbox.snapshotId ?? "");
    setRetention(String(next.config.sandbox.retentionMinutes ?? ""));
    setNetwork(next.config.sandbox.network);
    setSandboxCapabilities(next.config.sandbox.capabilities);
    setTimeoutValue(next.config.limits.timeoutMs);
    setMaxTurns(next.config.limits.maxTurns);
    setSkillVersionIds(next.config.skillVersionIds ?? []);
    setSkillIds(next.config.skillIds ?? []);
    setMcpBindings(next.config.mcpBindings ?? []);
    setDelegates(next.config.delegates ?? []);
    setOaoTools(next.config.oaoTools);
    setPublishText(next.config.publishTextBeforeToolCalls === true);
    setPromptSuggestions(next.config.promptSuggestions === true);
    setTools(next.config.tools);
    setHarnessOperations(next.config.harnessOperations ?? []);
  };
  const config: AgentVersionConfig = {
    ...withoutFollowedSkills(withoutOaoTools(baseConfig)),
    systemPrompt: instructions,
    modelPreset,
    tools,
    harnessOperations,
    skillVersionIds,
    // Omitted when empty, so a config that pins every Skill keeps its shape.
    ...(skillIds.length > 0 ? { skillIds } : {}),
    mcpBindings,
    delegates,
    ...(oaoTools ? { oaoTools } : {}),
    // Omitted when off, so existing configs keep their shape.
    ...(publishText ? { publishTextBeforeToolCalls: true } : {}),
    ...(promptSuggestions ? { promptSuggestions: true } : {}),
    sandbox: {
      enabled: sandboxEnabled,
      provider: sandboxProvider,
      ...(snapshotId ? { snapshotId } : {}),
      ...(sandboxEnabled && retention !== ""
        ? { retentionMinutes: Number(retention) }
        : {}),
      network,
      capabilities: sandboxCapabilities,
    },
    limits: { maxTurns, timeoutMs: timeout },
  };
  // An older pinned version's sandbox is unknown here, so only a pin of the
  // latest version or a followed agent (whose latest version is what runs)
  // is compared with the draft sandbox.
  const incompatibleSelectedDelegates = delegates.flatMap((delegate) => {
    const candidate =
      delegate.agentId !== undefined
        ? availableAgents.find((item) => item.id === delegate.agentId)
        : availableAgents.find(
            (item) => item.latestVersionId === delegate.agentVersionId,
          );
    if (!candidate) return [];
    const mismatch = delegateSandboxMismatch(config.sandbox, candidate.sandbox);
    return mismatch ? [{ delegate, candidate, mismatch }] : [];
  });
  const validation: string[] = [];
  if (instructions.trim().length < 20)
    validation.push("System instructions must contain at least 20 characters.");
  const duplicateToolNames = [
    ...new Set(
      tools
        .map((tool) => tool.name)
        .filter((name, index, all) => all.indexOf(name) !== index),
    ),
  ];
  if (duplicateToolNames.length > 0)
    validation.push(
      `Tool names must be unique: ${duplicateToolNames.join(", ")}.`,
    );
  const duplicateHarnessKeys = [
    ...new Set(
      harnessOperations
        .map((operation) => operation.key)
        .filter((key, index, all) => all.indexOf(key) !== index),
    ),
  ];
  if (duplicateHarnessKeys.length > 0)
    validation.push(
      `Harness Operation keys must be unique: ${duplicateHarnessKeys.join(", ")}.`,
    );
  const harnessToolCollisions = harnessOperations
    .map((operation) => operation.key)
    .filter((key) => tools.some((tool) => tool.name === key));
  if (harnessToolCollisions.length > 0)
    validation.push(
      `Harness Operations collide with configured tools: ${[...new Set(harnessToolCollisions)].join(", ")}.`,
    );
  for (const operation of harnessOperations) {
    if (!/^[a-z][a-z0-9_-]{0,63}$/u.test(operation.key))
      validation.push(
        `Harness Operation key ${operation.key || "(empty)"} must start with a lowercase letter and contain only lowercase letters, numbers, underscores, and hyphens.`,
      );
    if (
      operation.description.trim().length === 0 ||
      operation.description.length > 2_000
    )
      validation.push(
        `Harness Operation ${operation.key || "(empty)"} needs a model-facing description.`,
      );
    if (
      operation.instructions.trim().length === 0 ||
      operation.instructions.length > 100_000
    )
      validation.push(
        `Harness Operation ${operation.key || "(empty)"} needs focused instructions between 1 and 100,000 characters.`,
      );
    if (!isObjectResultSchema(operation.resultSchema))
      validation.push(
        `Harness Operation ${operation.key || "(empty)"} needs a top-level object result schema.`,
      );
    else if (serializedSchemaBytes(operation.resultSchema) > 65_536)
      validation.push(
        `Harness Operation ${operation.key || "(empty)"} result schema must not exceed 65,536 serialized bytes.`,
      );
    if (operation.timeoutMs < 1_000 || operation.timeoutMs > 300_000)
      validation.push(
        `Harness Operation ${operation.key || "(empty)"} timeout must be between 1,000 and 300,000 ms.`,
      );
  }
  if (harnessOperations.length > 32)
    validation.push(
      "An Agent version can define at most 32 Harness Operations.",
    );
  if (!Number.isInteger(maxTurns) || maxTurns < 1 || maxTurns > 256)
    validation.push(
      "Maximum model turns must be an integer between 1 and 256.",
    );
  if (timeout < 1_000 || timeout > 3_600_000)
    validation.push("Run timeout must be between 1,000 and 3,600,000 ms.");
  if (!modelPreset) validation.push("An approved model preset is required.");
  else if (
    modelPresets.length > 0 &&
    !modelPresets.some((preset) => preset.key === modelPreset)
  )
    validation.push(
      `${modelPreset} is not an approved model preset for this project.`,
    );
  else if (
    modelPresets.some(
      (preset) => preset.key === modelPreset && !preset.available,
    )
  )
    validation.push(`${modelPreset} is not available in this deployment.`);
  if (
    sandboxEnabled &&
    !sandboxProviders.some((provider) => provider.key === sandboxProvider)
  )
    validation.push(
      `${sandboxProvider} is not a configured sandbox connection for this organization.`,
    );
  if (sandboxEnabled && sandboxProvidersError)
    validation.push("Sandbox connections could not be verified.");
  if (sandboxEnabled) {
    if (!validRetention(retention))
      validation.push(
        "Enter a whole number from 0 to 43,200 for sandbox retention or leave it blank.",
      );
    if (!snapshotId)
      validation.push(
        isBoxd
          ? "Select a boxd machine preset."
          : "Select an active Daytona snapshot.",
      );
    else if (snapshots.isError)
      validation.push("The selected sandbox image could not be verified.");
    else if (
      snapshots.data &&
      !snapshots.data.data.some(
        (snapshot) => snapshot.id === snapshotId && snapshot.available,
      )
    )
      validation.push(
        `${snapshotId} is unavailable for this sandbox connection.`,
      );
  }
  for (const { candidate, mismatch } of incompatibleSelectedDelegates)
    validation.push(
      `${candidate.name} cannot be delegated: ${mismatch}. Publish a compatible child version first or remove it from this version.`,
    );
  const duplicateDelegates = delegates.filter(
    (delegate, index) =>
      delegates.findIndex(
        (item) => delegateTarget(item) === delegateTarget(delegate),
      ) !== index,
  );
  for (const delegate of duplicateDelegates)
    validation.push(
      `${delegateCandidate(delegate, availableAgents, versionOwners)?.name ?? delegate.key} is linked twice the same way. Remove one link, or pin one and let the other follow the latest version.`,
    );
  // A removed Skill leaves every list, but a binding to it stays in this
  // version's config; show it so it can be removed before publishing.
  const listedSkillIds = new Set(skills.map((skill) => skill.id));
  const listedSkillVersionIds = new Set(
    skills.flatMap((skill) => skill.versionIds),
  );
  const unavailableSkillBindings = skillsLoaded
    ? [
        ...skillIds
          .filter((id) => !listedSkillIds.has(id))
          .map((id) => ({ followed: true, id })),
        ...skillVersionIds
          .filter((id) => !listedSkillVersionIds.has(id))
          .map((id) => ({ followed: false, id })),
      ]
    : [];
  for (const binding of unavailableSkillBindings)
    validation.push(
      `A ${binding.followed ? "followed Skill" : "pinned Skill version"} is no longer available (${binding.id}). Remove it from the Skills section before publishing.`,
    );
  const followedSkillCount = skillIds.length;
  const boundSkillCount = skillVersionIds.length + followedSkillCount;
  const followedDelegateCount = delegates.filter(
    (delegate) => delegate.agentId !== undefined,
  ).length;

  return (
    <Page>
      <PageHeader
        breadcrumbs={[
          { label: "Agents", to: "/agents" },
          { label: agent.name },
        ]}
        eyebrow={`${agent.key} · ${agent.version == null ? "draft" : `v${agent.version}`}`}
        title={agent.name}
        description={agent.description}
        actions={
          <>
            <StatusChip value={agent.status} />
            <Button
              variant="danger"
              icon={<Trash2 size={15} />}
              disabled={publishing || deleting}
              onClick={() => setConfirmDelete(true)}
            >
              Delete agent
            </Button>
            <Button
              variant="primary"
              icon={<Save size={15} />}
              disabled={validation.length > 0 || !isLatest || deleting}
              loading={publishing}
              onClick={() => onPublish(config)}
            >
              {publishing ? "Publishing…" : "Publish new version"}
            </Button>
          </>
        }
      />
      {confirmDelete ? (
        <DeleteAgentDialog
          agent={agent}
          pending={deleting}
          error={deleteError}
          onClose={() => {
            onDeleteReset();
            setConfirmDelete(false);
          }}
          onConfirm={onDelete}
        />
      ) : null}
      <div className="editor-stack">
        <nav className="version-strip" aria-label="Immutable versions">
          <span className="eyebrow">Versions · immutable</span>
          {agent.versions.length === 0 ? (
            <p className="muted">
              No versions yet. Publish the default draft to create version 1.
            </p>
          ) : (
            <>
              <div className="version-strip-list">
                {agent.versions.map((version) => (
                  <button
                    type="button"
                    key={version.id}
                    aria-current={version.version === selectedVersion}
                    className={
                      version.version === selectedVersion
                        ? "version-pill version-pill--active"
                        : "version-pill"
                    }
                    title={`${formatDate(version.createdAt)} · ${version.contentHash}`}
                    onClick={() => chooseVersion(version.version)}
                  >
                    Version {version.version}
                    {version.version === agent.version ? (
                      <Chip tone="info">latest</Chip>
                    ) : null}
                  </button>
                ))}
              </div>
              {selected ? (
                <span
                  className="version-strip-meta"
                  title={selected.contentHash}
                >
                  <time dateTime={selected.createdAt}>
                    {formatDate(selected.createdAt)}
                  </time>
                  <code>{selected.contentHash}</code>
                </span>
              ) : null}
            </>
          )}
        </nav>
        {!isLatest ? (
          <Alert tone="info" title="Viewing an immutable version" role="status">
            Published versions can never change. Select the latest version to
            prepare a new publish.
          </Alert>
        ) : null}
        <Panel
          title="Agent definition"
          description="Changes become immutable when published."
        >
          <div className="stack">
            <Field
              label="Approved model preset"
              hint="Pinned into the next immutable version."
            >
              <Combobox
                label="Approved model preset"
                value={modelPreset}
                options={presetOptions(modelPresets, modelProviders)}
                onChange={setModelPreset}
                disabled={!isLatest}
                emptyMessage="No approved preset matches this search"
                placeholder="Search approved presets…"
              />
            </Field>
            {selectedPreset ? (
              <PresetMeta preset={selectedPreset} providers={modelProviders} />
            ) : (
              <Alert tone="info" role="status">
                <strong>Select an approved model preset</strong>
                <span>
                  Only presets approved for this project can be published.{" "}
                  <Link to="/models">Manage models</Link>
                </span>
              </Alert>
            )}
            <Field
              label="System instructions"
              hint="Provider reasoning is shown only in the authorized session transcript; credentials and authorization headers remain excluded."
            >
              <Textarea
                rows={9}
                value={instructions}
                onChange={(event) => setInstructions(event.target.value)}
                disabled={!isLatest}
              />
            </Field>
          </div>
        </Panel>
        <Panel
          title="Tools"
          collapsible
          defaultCollapsed
          description={
            tools.length === 0
              ? "No caller or platform tools are configured. Enabled sandbox tools are selected under Sandbox policy."
              : `${tools.length} tool ${tools.length === 1 ? "definition is" : "definitions are"} sent to the model and enforced at execution.`
          }
          actions={
            <>
              <Button
                size="sm"
                icon={<Braces size={14} />}
                disabled={!isLatest}
                onClick={() => setBulkToolEditor(true)}
              >
                Edit JSON
              </Button>
              <Button
                size="sm"
                icon={<Plus size={14} />}
                disabled={!isLatest}
                onClick={() => setToolEditor("new")}
              >
                Add tool
              </Button>
            </>
          }
        >
          {tools.length === 0 ? (
            <EmptyState
              icon="⌥"
              title="No tools configured"
              description="Add a tool definition, or paste a complete list with Edit JSON. Enabled sandbox tools are selected below."
            />
          ) : (
            <div className="tool-list">
              {tools.map((tool, index) => (
                <ToolListItem
                  key={`${tool.name}:${index}`}
                  tool={tool}
                  editable={isLatest}
                  onEdit={() => setToolEditor(index)}
                  onRemove={() =>
                    setTools((current) =>
                      current.filter((_, position) => position !== index),
                    )
                  }
                />
              ))}
            </div>
          )}
        </Panel>
        <Panel
          title="Harness Operations"
          collapsible
          defaultCollapsed
          description={
            harnessOperations.length === 0
              ? "No focused scratch operations are exposed to this Agent."
              : `${harnessOperations.length} focused operation ${harnessOperations.length === 1 ? "is" : "are"} exposed as model-callable tools.`
          }
          actions={
            <Button
              size="sm"
              icon={<Plus size={14} />}
              disabled={!isLatest || harnessOperations.length >= 32}
              onClick={() => setHarnessOperationEditor("new")}
            >
              Add operation
            </Button>
          }
        >
          <Alert tone="info" role="status">
            Each call receives <code>{`{ task: string }`}</code> and opens a
            temporary inner agent loop. It inherits this version&apos;s model,
            rendered instructions, tools, complete Skill catalog, and live
            sandbox. Operations cannot attach an individual Skill.
          </Alert>
          {harnessOperations.length === 0 ? (
            <EmptyState
              icon="↻"
              title="No Harness Operations"
              description="Add a focused operation when the orchestrator should be able to run multi-turn model and tool work and receive one validated structured result."
            />
          ) : (
            <div className="tool-list">
              {harnessOperations.map((operation, index) => (
                <HarnessOperationListItem
                  key={`${operation.key}:${index}`}
                  operation={operation}
                  editable={isLatest}
                  onEdit={() => setHarnessOperationEditor(index)}
                  onRemove={() =>
                    setHarnessOperations((current) =>
                      current.filter((_, position) => position !== index),
                    )
                  }
                />
              ))}
            </div>
          )}
        </Panel>
        <Panel
          title="Skills"
          collapsible
          defaultCollapsed
          description={
            boundSkillCount === 0
              ? "No Skills are bound. Instructions and resources load only after activation."
              : `${boundSkillCount} ${boundSkillCount === 1 ? "Skill is" : "Skills are"} bound to this version: ${skillVersionIds.length} pinned, ${followedSkillCount} following the latest version.`
          }
          actions={<Link to="/skills">Manage Skills</Link>}
        >
          {unavailableSkillBindings.length > 0 ? (
            <ul
              className="delegate-list"
              aria-label="Unavailable Skill bindings"
            >
              {unavailableSkillBindings.map((binding) => (
                <li
                  className="delegate-row"
                  key={`${binding.followed ? "skill" : "version"}:${binding.id}`}
                >
                  <div className="delegate-row-main">
                    <strong>
                      {binding.followed
                        ? "Followed Skill unavailable"
                        : "Pinned Skill version unavailable"}
                    </strong>
                    <span className="delegate-row-sub delegate-row-sub--warn">
                      This Skill is no longer in the project, so a new version
                      cannot bind it. <span className="mono">{binding.id}</span>
                    </span>
                  </div>
                  <div className="delegate-row-actions">
                    <IconButton
                      label={`Remove unavailable Skill binding ${binding.id}`}
                      title="Remove binding"
                      disabled={!isLatest}
                      onClick={() =>
                        binding.followed
                          ? setSkillIds((current) =>
                              current.filter((id) => id !== binding.id),
                            )
                          : setSkillVersionIds((current) =>
                              current.filter((id) => id !== binding.id),
                            )
                      }
                    >
                      <Trash2 size={14} aria-hidden="true" />
                    </IconButton>
                  </div>
                </li>
              ))}
            </ul>
          ) : null}
          {skills.length === 0 ? (
            <EmptyState
              icon="◇"
              title="No Skills available"
              description="Create a versioned Skill before attaching it to this agent."
            />
          ) : (
            <div className="stack">
              <p className="muted link-mode-note">
                A pinned Skill keeps its exact version. A Skill that follows the
                latest version binds the version published when each session
                starts.
              </p>
              {skills.map((skill) => {
                const selectedId = skill.versionIds.find((id) =>
                  skillVersionIds.includes(id),
                );
                const followed = skillIds.includes(skill.id);
                const checked = selectedId !== undefined || followed;
                // Disabled Skills stay visible only while this version binds
                // them, so the operator can see why publishing is refused.
                if (skill.disabledAt && !checked) return null;
                const olderPin =
                  selectedId !== undefined &&
                  selectedId !== skill.latestVersionId;
                const followable =
                  !skill.disabledAt && skill.status === "active";
                return (
                  <div className="link-binding" key={skill.id}>
                    <CheckboxRow
                      label={`${skill.displayName} · ${
                        followed
                          ? `latest version, now v${skill.version}`
                          : olderPin
                            ? "older pinned version"
                            : `v${skill.version}`
                      }${skill.disabledAt ? " · disabled" : ""}`}
                      description={
                        skill.disabledAt
                          ? "This Skill is disabled. Unselect it or enable it again before publishing a new version."
                          : skill.description
                      }
                      checked={checked}
                      // A new binding needs an active version; an existing
                      // one can always be removed.
                      disabled={
                        !isLatest || (!checked && skill.status !== "active")
                      }
                      onChange={(event) => {
                        const enabled = event.target.checked;
                        setSkillIds((current) =>
                          current.filter((id) => id !== skill.id),
                        );
                        setSkillVersionIds((current) => {
                          const withoutSkill = current.filter(
                            (id) => !skill.versionIds.includes(id),
                          );
                          return enabled
                            ? [...withoutSkill, skill.latestVersionId]
                            : withoutSkill;
                        });
                      }}
                    />
                    {checked ? (
                      <Field
                        label={`Version of Skill ${skill.displayName}`}
                        labelHidden
                        className="link-mode"
                      >
                        <Select
                          value={followed ? "latest" : "pinned"}
                          disabled={!isLatest}
                          onChange={(event) => {
                            const follow = event.target.value === "latest";
                            setSkillVersionIds((current) => {
                              const withoutSkill = current.filter(
                                (id) => !skill.versionIds.includes(id),
                              );
                              return follow
                                ? withoutSkill
                                : [...withoutSkill, skill.latestVersionId];
                            });
                            setSkillIds((current) => {
                              const withoutSkill = current.filter(
                                (id) => id !== skill.id,
                              );
                              return follow
                                ? [...withoutSkill, skill.id]
                                : withoutSkill;
                            });
                          }}
                        >
                          <option
                            value="pinned"
                            // Pinning from a followed binding takes the latest
                            // version, which must be usable.
                            disabled={followed && skill.status !== "active"}
                          >
                            {olderPin
                              ? "Pinned older version"
                              : `Pinned v${skill.version}`}
                          </option>
                          <option
                            value="latest"
                            disabled={!followed && !followable}
                          >
                            Latest version
                          </option>
                        </Select>
                      </Field>
                    ) : null}
                  </div>
                );
              })}
            </div>
          )}
        </Panel>
        <Panel
          title="MCP toolsets"
          collapsible
          defaultCollapsed
          description={
            mcpBindings.length === 0
              ? "No MCP toolsets are bound. Each binding pins a restricted toolset and an exact-origin credential policy."
              : `${mcpBindings.length} restricted ${mcpBindings.length === 1 ? "toolset is" : "toolsets are"} bound with exact-origin credential policies.`
          }
          actions={<Link to="/mcp">Manage MCP connections</Link>}
        >
          {mcpToolsets.length === 0 ? (
            <EmptyState
              icon="⌘"
              title="No MCP toolsets available"
              description="Discover a remote MCP server and publish a restricted toolset before binding it."
            />
          ) : mcpPolicies.length === 0 ? (
            <Alert tone="warning" role="status">
              Create an exact-origin credential policy before attaching an MCP
              toolset.
            </Alert>
          ) : (
            <div className="stack">
              {mcpToolsets.map((toolset) => {
                const binding = mcpBindings.find(
                  (item) => item.toolsetVersionId === toolset.latestVersionId,
                );
                return (
                  <div className="resource-card" key={toolset.id}>
                    <CheckboxRow
                      label={`${toolset.displayName} · v${toolset.version}`}
                      description={`${toolset.tools.length} allowed tools: ${toolset.tools.map((tool) => tool.remoteToolName).join(", ")}`}
                      checked={binding !== undefined}
                      disabled={!isLatest || toolset.status !== "active"}
                      onChange={(event) =>
                        setMcpBindings((current) =>
                          event.target.checked
                            ? [
                                ...current,
                                {
                                  toolsetVersionId: toolset.latestVersionId,
                                  credentialPolicyVersionId:
                                    mcpPolicies[0]!.latestVersionId,
                                  namespace: toolset.key
                                    .replaceAll("-", "_")
                                    .slice(0, 64),
                                },
                              ]
                            : current.filter(
                                (item) =>
                                  item.toolsetVersionId !==
                                  toolset.latestVersionId,
                              ),
                        )
                      }
                    />
                    {binding ? (
                      <Field
                        label={`Credential policy for ${toolset.displayName}`}
                      >
                        <Select
                          value={binding.credentialPolicyVersionId}
                          disabled={!isLatest}
                          onChange={(event) =>
                            setMcpBindings((current) =>
                              current.map((item) =>
                                item.toolsetVersionId ===
                                toolset.latestVersionId
                                  ? {
                                      ...item,
                                      credentialPolicyVersionId:
                                        event.target.value,
                                    }
                                  : item,
                              ),
                            )
                          }
                        >
                          {mcpPolicies.map((policy) => (
                            <option
                              key={policy.latestVersionId}
                              value={policy.latestVersionId}
                            >
                              {policy.displayName} · {policy.exactOrigin}
                            </option>
                          ))}
                        </Select>
                      </Field>
                    ) : null}
                  </div>
                );
              })}
            </div>
          )}
        </Panel>
        <Panel
          title="Delegates"
          collapsible
          defaultCollapsed
          description={
            delegates.length === 0
              ? "No delegates are linked. A coordinator hands work to child agents that share its workspace; each link pins an exact version or follows the agent's latest published version."
              : `${delegates.length} child ${delegates.length === 1 ? "agent is" : "agents are"} linked: ${delegates.length - followedDelegateCount} pinned, ${followedDelegateCount} following the latest version${
                  incompatibleSelectedDelegates.length > 0
                    ? ` · ${incompatibleSelectedDelegates.length} incompatible with the draft sandbox`
                    : ""
                }.`
          }
          actions={
            <Button
              size="sm"
              icon={<Plus size={14} />}
              disabled={!isLatest || availableAgents.length === 0}
              onClick={() => setDelegatePicker(true)}
            >
              Add delegate
            </Button>
          }
        >
          {availableAgents.length === 0 ? (
            <EmptyState
              icon="⇢"
              title="No delegate agents available"
              description="Create and publish another agent before adding it to this coordinator's roster."
            />
          ) : (
            <div className="stack">
              {incompatibleSelectedDelegates.length > 0 ? (
                <Alert
                  tone="warning"
                  title="Selected delegates do not match the draft sandbox"
                  role="alert"
                >
                  <p>
                    Publish compatible child versions first, or remove the
                    incompatible bindings from this new coordinator version.
                  </p>
                  <Button
                    size="sm"
                    onClick={() =>
                      setDelegates((current) =>
                        current.filter(
                          (delegate) =>
                            !incompatibleSelectedDelegates.some(
                              (entry) =>
                                delegateTarget(entry.delegate) ===
                                delegateTarget(delegate),
                            ),
                        ),
                      )
                    }
                  >
                    Remove incompatible{" "}
                    {incompatibleSelectedDelegates.length === 1
                      ? "delegate"
                      : "delegates"}
                  </Button>
                </Alert>
              ) : null}
              {delegates.length === 0 ? (
                <EmptyState
                  icon="⇢"
                  title="No delegates linked"
                  description={
                    isLatest
                      ? "Add a delegate to let this coordinator hand work to a published child agent."
                      : "This version delegates to no child agents."
                  }
                />
              ) : (
                <>
                  <p className="muted link-mode-note">
                    A pinned delegate keeps its exact version. A delegate that
                    follows the latest version runs the version published when
                    each session starts, fixed for that session.
                  </p>
                  <ul className="delegate-list" aria-label="Linked delegates">
                    {delegates.map((delegate, index) => {
                      const followed = delegate.agentId !== undefined;
                      const candidate = delegateCandidate(
                        delegate,
                        availableAgents,
                        versionOwners,
                      );
                      const name = candidate?.name ?? delegate.key;
                      const pinnedLatest =
                        !followed &&
                        candidate?.latestVersionId === delegate.agentVersionId;
                      const followable =
                        followed ||
                        pinnedLatest ||
                        (candidate !== undefined &&
                          versionOwners.get(delegate.agentVersionId ?? "") ===
                            candidate.id);
                      const published =
                        candidate?.status === "published" &&
                        candidate.version != null &&
                        candidate.latestVersionId != null;
                      // The roster carries each agent's latest sandbox, which
                      // is what a followed delegate runs.
                      const mismatch = candidate
                        ? delegateSandboxMismatch(
                            config.sandbox,
                            candidate.sandbox,
                          )
                        : undefined;
                      const unavailable = followed
                        ? !candidate
                          ? "This agent is not available in this project."
                          : !published
                            ? "This agent has no published version to follow."
                            : undefined
                        : undefined;
                      const warning = unavailable
                        ? unavailable
                        : mismatch
                          ? `Incompatible — ${mismatch}.`
                          : undefined;
                      // Rows are edited by position: two rows may briefly
                      // share a target, which validation then refuses.
                      const target = `${index}:${delegateTarget(delegate)}`;
                      return (
                        <li className="delegate-row" key={target}>
                          <div className="delegate-row-main">
                            <strong>
                              {name}
                              {followed ? (
                                <span className="delegate-row-version">
                                  {candidate?.version != null
                                    ? ` · now v${candidate.version}`
                                    : ""}
                                </span>
                              ) : candidate && candidate.version != null ? (
                                <span className="delegate-row-version">
                                  {pinnedLatest
                                    ? ` · v${candidate.version}`
                                    : " · older pinned version"}
                                </span>
                              ) : null}
                              {followed ? (
                                <span className="delegate-row-badge">
                                  <Chip tone="info" showDot={false}>
                                    Latest
                                  </Chip>
                                </span>
                              ) : null}
                            </strong>
                            <span className="delegate-row-sub">
                              <code>{delegate.key}</code>
                              {" · "}
                              {delegate.description}
                            </span>
                            <span
                              className={`delegate-row-sub${warning ? " delegate-row-sub--warn" : ""}`}
                            >
                              {warning ??
                                "Sandbox-compatible with this coordinator."}{" "}
                              <span className="mono">
                                {followed
                                  ? `follows ${delegate.agentId}`
                                  : delegate.agentVersionId}
                              </span>
                            </span>
                          </div>
                          <div className="delegate-row-actions">
                            <Field
                              label={`Version of delegate ${name}`}
                              labelHidden
                              className="link-mode"
                            >
                              <Select
                                value={followed ? "latest" : "pinned"}
                                disabled={!isLatest || !candidate || !published}
                                onChange={(event) => {
                                  if (!candidate?.latestVersionId) return;
                                  const follow =
                                    event.target.value === "latest";
                                  const next: AgentDelegate = follow
                                    ? {
                                        key: delegate.key,
                                        description: delegate.description,
                                        agentId: candidate.id,
                                        maxParallel: delegate.maxParallel,
                                      }
                                    : {
                                        key: delegate.key,
                                        description: delegate.description,
                                        agentVersionId:
                                          candidate.latestVersionId,
                                        maxParallel: delegate.maxParallel,
                                      };
                                  setDelegates((current) =>
                                    current.map((item, position) =>
                                      position === index ? next : item,
                                    ),
                                  );
                                }}
                              >
                                <option value="pinned">
                                  {!followed && candidate && !pinnedLatest
                                    ? "Pinned older version"
                                    : candidate?.version != null
                                      ? `Pinned v${candidate.version}`
                                      : "Pinned"}
                                </option>
                                <option value="latest" disabled={!followable}>
                                  Latest version
                                </option>
                              </Select>
                            </Field>
                            <IconButton
                              label={`Remove delegate ${name}`}
                              title="Remove delegate"
                              disabled={!isLatest}
                              onClick={() =>
                                setDelegates((current) =>
                                  current.filter(
                                    (_, position) => position !== index,
                                  ),
                                )
                              }
                            >
                              <Trash2 size={14} aria-hidden="true" />
                            </IconButton>
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                </>
              )}
            </div>
          )}
        </Panel>
        <Panel
          title="OAO MCP server"
          collapsible
          defaultCollapsed
          description={
            oaoTools
              ? `Built in: the agent uses OAO's own MCP server with ${describeOaoToolGrant(oaoTools)}.`
              : "Built in: OAO's own MCP server needs no connection. The agent does not use it."
          }
        >
          <div className="stack">
            <CheckboxRow
              label="Use OAO's own MCP server"
              description="The agent can read other agents' sessions and runs and ask them questions. Reading never waits for approval."
              checked={oaoTools !== undefined}
              disabled={!isLatest}
              onChange={(event) => {
                const enabled = event.currentTarget.checked;
                setOaoTools(enabled ? defaultOaoToolGrant() : undefined);
              }}
            />
            {oaoTools ? (
              <OaoToolGrantFields
                grant={oaoTools}
                disabled={!isLatest}
                onChange={setOaoTools}
              />
            ) : null}
          </div>
        </Panel>
        {delegatePicker ? (
          <DelegatePickerDialog
            candidates={availableAgents}
            linked={delegates}
            coordinatorSandbox={config.sandbox}
            onClose={() => setDelegatePicker(false)}
            onAdd={(picked) => {
              setDelegates((current) => [
                ...current,
                ...picked
                  .filter(
                    (candidate) =>
                      candidate.latestVersionId != null &&
                      !isLinkedDelegate(candidate, current),
                  )
                  .map((candidate) => ({
                    key: candidate.key,
                    description: candidate.description || candidate.name,
                    agentVersionId: candidate.latestVersionId!,
                    maxParallel: 1,
                  })),
              ]);
              setDelegatePicker(false);
            }}
          />
        ) : null}
        <Panel
          title="Sandbox policy"
          collapsible
          defaultCollapsed
          description={
            sandboxEnabled
              ? `${(selectedSandboxProvider?.displayName ?? sandboxProvider) || "No provider"} · ${network === "none" ? "no network" : "restricted network"} · ${sandboxCapabilities.length} ${sandboxCapabilities.length === 1 ? "capability" : "capabilities"} · ${Math.round(timeout / 1000)}s timeout`
              : "Sandbox disabled. Runs execute without a workspace or sandbox tools."
          }
          actions={
            <Switch
              label="Sandbox enabled"
              checked={sandboxEnabled}
              disabled={!isLatest}
              onChange={setSandboxEnabled}
            />
          }
        >
          <FieldRow>
            <Field
              label="Sandbox provider"
              hint="Connections are shared across the organization. Keys are encrypted and never copied into an agent version."
            >
              <Select
                value={sandboxProvider}
                onChange={(event) => {
                  setSandboxProvider(event.target.value);
                  setSnapshotId("");
                }}
                disabled={!isLatest}
              >
                {sandboxProviders.map((provider) => (
                  <option key={provider.id} value={provider.key}>
                    {provider.displayName} · {provider.providerType}
                    {provider.providerType === "boxd"
                      ? " · " + boxdRegionLabel(provider.target)
                      : ""}
                  </option>
                ))}
              </Select>
            </Field>
            <Field
              label={isBoxd ? "boxd machine preset" : "Daytona snapshot"}
              hint={
                isBoxd
                  ? "The machine size is saved in this version."
                  : "Snapshot identity is frozen into the new agent version."
              }
            >
              <Select
                value={snapshotId}
                onChange={(event) => setSnapshotId(event.target.value)}
                disabled={
                  !isLatest ||
                  !sandboxEnabled ||
                  !selectedSandboxProvider ||
                  snapshots.isPending ||
                  snapshots.isError
                }
              >
                <option value="" disabled>
                  {isBoxd
                    ? "Select a boxd machine preset"
                    : "Select an active Daytona snapshot"}
                </option>
                {snapshotId &&
                snapshots.data &&
                !snapshots.data.data.some(
                  (snapshot) => snapshot.id === snapshotId,
                ) ? (
                  <option value={snapshotId} disabled>
                    Unavailable snapshot · {snapshotId}
                  </option>
                ) : null}
                {(snapshots.data?.data ?? []).map((snapshot) => (
                  <option
                    key={snapshot.id}
                    value={snapshot.id}
                    disabled={!snapshot.available}
                  >
                    {snapshotLabel(snapshot)}
                  </option>
                ))}
              </Select>
            </Field>
            <Field label="Network policy">
              <Select
                value={network}
                onChange={(event) =>
                  setNetwork(event.target.value as "none" | "restricted")
                }
                disabled={!isLatest || !sandboxEnabled}
              >
                <option value="none">No network</option>
                <option value="restricted">Restricted</option>
              </Select>
            </Field>
          </FieldRow>
          <SandboxRetentionField
            value={retention}
            onChange={setRetention}
            disabled={!isLatest || !sandboxEnabled}
          />
          <div className="stack">
            <p className="muted">
              Model-facing sandbox tools are derived from these immutable
              capabilities. Manage provider credentials and network policy in{" "}
              <Link to="/sandbox-providers">Sandbox providers</Link>.
            </p>
            <div className="field-row">
              {sandboxCapabilityOptions.map(
                ([capability, label, description]) => (
                  <CheckboxRow
                    key={capability}
                    label={label}
                    description={description}
                    checked={sandboxCapabilities.includes(capability)}
                    disabled={!isLatest || !sandboxEnabled}
                    onChange={(event) =>
                      setSandboxCapabilities((current) =>
                        event.target.checked
                          ? [...current, capability]
                          : current.filter((entry) => entry !== capability),
                      )
                    }
                  />
                ),
              )}
            </div>
          </div>
        </Panel>
        <Panel
          title="Live messages"
          collapsible
          defaultCollapsed
          description={
            publishText
              ? "Each model turn's text is published as its own message before the turn's tool calls run."
              : "The agent's text reaches the transcript in its reply when the run settles."
          }
        >
          <CheckboxRow
            label="Publish text before tool calls"
            description="Saves the text the model writes in a turn as an assistant message, with a message.created event, before that turn's tool calls run. Event webhooks, the event stream, and the transcript then show what the agent is doing while it works. The final reply keeps only the text written after the last tool call."
            checked={publishText}
            disabled={!isLatest}
            onChange={(event) => setPublishText(event.currentTarget.checked)}
          />
        </Panel>
        <Panel
          title="Prompt suggestions"
          collapsible
          defaultCollapsed
          description={
            promptSuggestions
              ? "With each final reply, the model predicts the user's next message."
              : "Runs end with the agent's reply and no suggested next message."
          }
        >
          <CheckboxRow
            label="Suggest the user's next message"
            description="Adds an instruction to the agent's system prompt: end each final reply with one marked line that predicts the message the user is most likely to send next. OAO cuts that line out of the reply, stores it on the run when the run completes, and publishes a run.suggestion_created event with the reply, so a chat interface can offer it in its empty input. It costs a few output tokens per reply and no extra model call."
            checked={promptSuggestions}
            disabled={!isLatest}
            onChange={(event) =>
              setPromptSuggestions(event.currentTarget.checked)
            }
          />
        </Panel>
        <Panel
          title="Run limits"
          description="Stored in each immutable agent version."
        >
          <FieldRow>
            <Field label="Run timeout (ms)">
              <Input
                type="number"
                min={1000}
                max={3600000}
                value={timeout}
                onChange={(event) =>
                  setTimeoutValue(Number(event.target.value))
                }
                disabled={!isLatest}
              />
            </Field>
            <Field label="Maximum model turns">
              <Input
                type="number"
                min={1}
                max={256}
                step={1}
                value={maxTurns}
                onChange={(event) => setMaxTurns(Number(event.target.value))}
                disabled={!isLatest}
              />
              <p className="muted">
                1–256 per run. Default 32; 128 can help with bulk imports. The
                run timeout still applies.
              </p>
            </Field>
          </FieldRow>
        </Panel>
        <ValidationPanel
          errors={validation}
          readyMessage="Ready to publish a new immutable version."
        />
        {publishError ? <FormError>{publishError.message}</FormError> : null}
        <RecentAgentSessions agentId={agent.id} />
      </div>
      {toolEditor !== null ? (
        <ToolEditorDialog
          tool={toolEditor === "new" ? null : (tools[toolEditor] ?? null)}
          readOnly={!isLatest}
          onClose={() => setToolEditor(null)}
          onSave={(tool) => {
            setTools((current) =>
              toolEditor === "new"
                ? [...current, tool]
                : current.map((item, position) =>
                    position === toolEditor ? tool : item,
                  ),
            );
            setToolEditor(null);
          }}
        />
      ) : null}
      {harnessOperationEditor !== null ? (
        <HarnessOperationEditorDialog
          operation={
            harnessOperationEditor === "new"
              ? null
              : (harnessOperations[harnessOperationEditor] ?? null)
          }
          readOnly={!isLatest}
          onClose={() => setHarnessOperationEditor(null)}
          onSave={(operation) => {
            setHarnessOperations((current) =>
              harnessOperationEditor === "new"
                ? [...current, operation]
                : current.map((item, position) =>
                    position === harnessOperationEditor ? operation : item,
                  ),
            );
            setHarnessOperationEditor(null);
          }}
        />
      ) : null}
      {bulkToolEditor ? (
        <ToolsJsonDialog
          tools={tools}
          onClose={() => setBulkToolEditor(false)}
          onApply={(next) => {
            setTools(next);
            setBulkToolEditor(false);
          }}
        />
      ) : null}
    </Page>
  );
}

function HarnessOperationListItem({
  operation,
  editable,
  onEdit,
  onRemove,
}: {
  readonly operation: HarnessOperationDefinition;
  readonly editable: boolean;
  readonly onEdit: () => void;
  readonly onRemove: () => void;
}) {
  const [open, setOpen] = useState(false);
  const detailId = useId();
  return (
    <article className="tool-item">
      <button
        type="button"
        className="tool-item-row"
        aria-expanded={open}
        aria-controls={detailId}
        onClick={() => setOpen(!open)}
      >
        <ChevronRight className="caret" size={13} aria-hidden="true" />
        <Bot size={14} aria-hidden="true" />
        <code>{operation.key || "unnamed operation"}</code>
        <span className="tool-item-summary">{operation.description}</span>
        <span className="tool-item-meta">
          <span>{operation.timeoutMs.toLocaleString()} ms</span>
          <StatusChip value="structured result" />
        </span>
      </button>
      <div id={detailId} hidden={!open} className="tool-item-body">
        {open ? (
          <>
            <p>{operation.instructions}</p>
            <div className="tool-item-schemas">
              <div>
                <h4>Fixed input</h4>
                <JsonBlock
                  value={{ task: "Detailed instructions for this invocation" }}
                  label={`Fixed input for ${operation.key}`}
                />
              </div>
              <div>
                <h4>Result schema</h4>
                <JsonBlock
                  value={operation.resultSchema}
                  label={`Result schema for ${operation.key}`}
                />
              </div>
            </div>
            <p className="muted">
              Inherits the parent model, tools, Agent-level Skills, and live
              sandbox. The invocation cannot receive a follow-up; Flue retains
              its internal child-conversation record for durability.
            </p>
            <div className="tool-item-actions">
              <Button size="sm" icon={<Pencil size={14} />} onClick={onEdit}>
                {editable ? "Edit operation" : "View operation"}
              </Button>
              {editable ? (
                <Button
                  size="sm"
                  variant="danger"
                  icon={<Trash2 size={14} />}
                  onClick={onRemove}
                >
                  Remove
                </Button>
              ) : null}
            </div>
          </>
        ) : null}
      </div>
    </article>
  );
}

function HarnessOperationEditorDialog({
  operation,
  readOnly,
  onClose,
  onSave,
}: {
  readonly operation: HarnessOperationDefinition | null;
  readonly readOnly: boolean;
  readonly onClose: () => void;
  readonly onSave: (operation: HarnessOperationDefinition) => void;
}) {
  const [key, setKey] = useState(operation?.key ?? "extract_shipment");
  const [description, setDescription] = useState(
    operation?.description ??
      "Extract a validated shipment record from the available documents.",
  );
  const [instructions, setInstructions] = useState(
    operation?.instructions ??
      "Read the materialized shipment documents in the shared sandbox, verify each required field, and return only the structured result.",
  );
  const [timeoutMs, setTimeoutMs] = useState(operation?.timeoutMs ?? 120_000);
  const [resultSchemaJson, setResultSchemaJson] = useState(() =>
    JSON.stringify(
      operation?.resultSchema ?? HARNESS_OPERATION_RESULT_SCHEMA,
      null,
      2,
    ),
  );
  let resultSchema: Readonly<Record<string, unknown>> | undefined;
  let schemaError = "";
  try {
    const parsed: unknown = JSON.parse(resultSchemaJson);
    if (!isObjectResultSchema(parsed))
      schemaError = 'Result schema must be a JSON object with type "object".';
    else if (serializedSchemaBytes(parsed) > 65_536)
      schemaError = "Result schema must not exceed 65,536 serialized bytes.";
    else resultSchema = parsed;
  } catch (error) {
    schemaError =
      error instanceof Error ? error.message : "Result schema is invalid JSON.";
  }
  const keyValid = /^[a-z][a-z0-9_-]{0,63}$/u.test(key);
  const valid =
    keyValid &&
    description.trim().length > 0 &&
    description.length <= 2_000 &&
    instructions.trim().length > 0 &&
    instructions.length <= 100_000 &&
    timeoutMs >= 1_000 &&
    timeoutMs <= 300_000 &&
    resultSchema !== undefined;
  return (
    <Dialog
      title={
        operation
          ? `Harness Operation · ${operation.key}`
          : "Add Harness Operation"
      }
      description="Configure a focused temporary agent loop. Invocation input is always { task: string }; the parent model, tools, Skills, and sandbox are inherited."
      wide
      onClose={onClose}
      onSubmit={(event: FormEvent<HTMLFormElement>) => {
        event.preventDefault();
        if (!readOnly && valid && resultSchema)
          onSave({
            key: key.trim(),
            description: description.trim(),
            instructions: instructions.trim(),
            resultSchema:
              resultSchema as HarnessOperationDefinition["resultSchema"],
            timeoutMs,
          });
      }}
      footer={
        <>
          <Button onClick={onClose}>{readOnly ? "Close" : "Cancel"}</Button>
          {readOnly ? null : (
            <Button variant="primary" type="submit" disabled={!valid}>
              {operation ? "Save operation" : "Add operation"}
            </Button>
          )}
        </>
      }
    >
      <FieldRow>
        <Field
          label="Operation key"
          hint="Stable model-facing tool name. Use lowercase letters, numbers, underscores, and hyphens."
        >
          <Input
            value={key}
            onChange={(event) => setKey(event.target.value)}
            readOnly={readOnly}
            aria-invalid={!keyValid}
          />
        </Field>
        <Field
          label="Operation timeout (ms)"
          hint="Bounded independently inside the parent run."
        >
          <Input
            type="number"
            min={1_000}
            max={300_000}
            value={timeoutMs}
            onChange={(event) => setTimeoutMs(Number(event.target.value))}
            readOnly={readOnly}
          />
        </Field>
      </FieldRow>
      <Field label="When should the orchestrator call it?">
        <Textarea
          rows={3}
          maxLength={2_000}
          value={description}
          onChange={(event) => setDescription(event.target.value)}
          readOnly={readOnly}
        />
      </Field>
      <Field
        label="Focused instructions"
        hint="You may steer the loop to activate a relevant Agent-level Skill. This does not bind a Skill to the operation."
      >
        <Textarea
          rows={7}
          maxLength={100_000}
          value={instructions}
          onChange={(event) => setInstructions(event.target.value)}
          readOnly={readOnly}
        />
      </Field>
      <Field
        label="Required result schema (JSON)"
        hint="A supported top-level object schema. Flue validates the final structured result before returning it to the parent."
      >
        <Textarea
          rows={13}
          className="textarea--code"
          value={resultSchemaJson}
          onChange={(event) => setResultSchemaJson(event.target.value)}
          readOnly={readOnly}
          aria-invalid={Boolean(schemaError)}
        />
      </Field>
      {schemaError ? (
        <Alert tone="danger" role="alert">
          <strong>Invalid result schema</strong>
          <span>{schemaError}</span>
        </Alert>
      ) : null}
      <Alert tone="info" role="status">
        The operation cannot select a model, sandbox policy, capabilities, or
        Skill. Every invocation sees the complete Skill catalog mounted on this
        immutable Agent version and reuses its live sandbox.
      </Alert>
    </Dialog>
  );
}

/** One tool definition, collapsed to a single row until it is opened. */
function ToolListItem({
  tool,
  editable,
  onEdit,
  onRemove,
}: {
  readonly tool: ToolDefinition;
  readonly editable: boolean;
  readonly onEdit: () => void;
  readonly onRemove: () => void;
}) {
  const [open, setOpen] = useState(false);
  const detailId = useId();
  return (
    <article className="tool-item">
      <button
        type="button"
        className="tool-item-row"
        aria-expanded={open}
        aria-controls={detailId}
        onClick={() => setOpen(!open)}
      >
        <ChevronRight className="caret" size={13} aria-hidden="true" />
        <Wrench size={14} aria-hidden="true" />
        <code>{tool.name || "unnamed tool"}</code>
        <span className="tool-item-summary">{tool.description}</span>
        <span className="tool-item-meta">
          {tool.owner ? <StatusChip value={tool.owner} /> : null}
          {tool.approval ? <span>approval: {tool.approval}</span> : null}
        </span>
      </button>
      <div id={detailId} hidden={!open} className="tool-item-body">
        {open ? (
          <>
            <p>{tool.description}</p>
            <div className="tool-item-schemas">
              <div>
                <h4>Input schema</h4>
                <JsonBlock
                  value={tool.inputSchema}
                  label={`Input schema for ${tool.name}`}
                />
              </div>
              <div>
                <h4>Output schema</h4>
                <JsonBlock
                  value={tool.outputSchema}
                  label={`Output schema for ${tool.name}`}
                />
              </div>
            </div>
            <div className="tool-item-actions">
              <Button size="sm" icon={<Pencil size={14} />} onClick={onEdit}>
                {editable ? "Edit definition" : "View definition"}
              </Button>
              {editable ? (
                <Button
                  size="sm"
                  variant="danger"
                  icon={<Trash2 size={14} />}
                  onClick={onRemove}
                >
                  Remove
                </Button>
              ) : null}
            </div>
          </>
        ) : null}
      </div>
    </article>
  );
}

/** Modal editor for a single tool definition. */
function ToolEditorDialog({
  tool,
  readOnly,
  onClose,
  onSave,
}: {
  readonly tool: ToolDefinition | null;
  readonly readOnly: boolean;
  readonly onClose: () => void;
  readonly onSave: (tool: ToolDefinition) => void;
}) {
  const [json, setJson] = useState(() =>
    JSON.stringify(tool ?? TOOL_TEMPLATE, null, 2),
  );
  const parsed = parseToolJson(json);
  return (
    <Dialog
      title={tool ? `Tool · ${tool.name}` : "Add tool"}
      description="One tool definition as JSON. Property descriptions and nested schemas are sent to the model and enforced at execution."
      wide
      onClose={onClose}
      onSubmit={(event: FormEvent<HTMLFormElement>) => {
        event.preventDefault();
        if (!readOnly && parsed.tool) onSave(parsed.tool);
      }}
      footer={
        <>
          <Button onClick={onClose}>{readOnly ? "Close" : "Cancel"}</Button>
          {readOnly ? null : (
            <Button variant="primary" type="submit" disabled={!parsed.tool}>
              {tool ? "Save tool" : "Add tool"}
            </Button>
          )}
        </>
      }
    >
      <Field
        label="Tool definition (JSON)"
        hint="The API validates the supported schema subset on publish and reports the exact failing path."
      >
        <Textarea
          rows={18}
          className="textarea--code"
          value={json}
          onChange={(event) => setJson(event.target.value)}
          readOnly={readOnly}
          autoFocus
          aria-invalid={Boolean(parsed.error)}
        />
      </Field>
      {parsed.error ? (
        <Alert tone="danger" role="alert">
          <strong>Invalid tool JSON</strong>
          <span>{parsed.error}</span>
        </Alert>
      ) : parsed.tool ? (
        <div className="tool-preview">
          <Wrench size={14} aria-hidden="true" />
          <code>{parsed.tool.name}</code>
          {parsed.tool.owner ? <StatusChip value={parsed.tool.owner} /> : null}
          {parsed.tool.approval ? (
            <span className="mono">approval: {parsed.tool.approval}</span>
          ) : null}
        </div>
      ) : null}
    </Dialog>
  );
}

/** Modal for authoring or pasting the complete tool list as one JSON array. */
function ToolsJsonDialog({
  tools,
  onClose,
  onApply,
}: {
  readonly tools: readonly ToolDefinition[];
  readonly onClose: () => void;
  readonly onApply: (tools: readonly ToolDefinition[]) => void;
}) {
  const [json, setJson] = useState(() => JSON.stringify(tools, null, 2));
  const parsed = parseToolsJson(json);
  return (
    <Dialog
      title="Edit tools as JSON"
      description="The complete tool list for this draft. Applying replaces the draft's tools; nothing changes until you publish a new version."
      wide
      onClose={onClose}
      onSubmit={(event: FormEvent<HTMLFormElement>) => {
        event.preventDefault();
        if (!parsed.error) onApply(parsed.tools);
      }}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button
            variant="primary"
            type="submit"
            disabled={Boolean(parsed.error)}
          >
            Apply tools
          </Button>
        </>
      }
    >
      <Field
        label="Tool definitions (JSON)"
        hint="The API validates the supported schema subset and reports the exact failing path. Published versions remain immutable."
      >
        <Textarea
          rows={18}
          className="textarea--code"
          value={json}
          onChange={(event) => setJson(event.target.value)}
          autoFocus
          aria-invalid={Boolean(parsed.error)}
        />
      </Field>
      {parsed.error ? (
        <Alert tone="danger" role="alert">
          <strong>Invalid tools JSON</strong>
          <span>{parsed.error}</span>
        </Alert>
      ) : null}
    </Dialog>
  );
}

function RecentAgentSessions({ agentId }: { readonly agentId: string }) {
  const api = useApi();
  const query = useQuery({
    queryKey: ["sessions", "agent", agentId],
    queryFn: () => api.listSessions({}),
  });
  const sessions =
    query.data?.data
      .filter((session) => session.agentId === agentId)
      .slice(0, 4) ?? [];
  return (
    <Panel
      title="Recent sessions"
      collapsible
      defaultCollapsed
      description={
        sessions.length === 0
          ? "No sessions yet."
          : `${sessions.length} most recent, pinned to immutable versions.`
      }
      actions={<Link to={`/sessions?agent=${agentId}`}>View all</Link>}
      flush
    >
      {sessions.length === 0 ? (
        <p className="muted" style={{ padding: "var(--sp-5)" }}>
          No sessions yet.
        </p>
      ) : (
        <div className="compact-list">
          {sessions.map((session) => (
            <Link key={session.id} to={`/sessions/${session.id}`}>
              <span className="who">
                <strong>{session.title}</strong>
                <small>{formatDate(session.lastActivityAt)}</small>
              </span>
              <StatusChip value={session.status} />
            </Link>
          ))}
        </div>
      )}
    </Panel>
  );
}
