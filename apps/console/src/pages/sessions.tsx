import {
  Ban,
  Bot,
  BookOpen,
  Bug,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Clock3,
  Coins,
  Copy,
  Download,
  FileText,
  GitBranch,
  Hash,
  Layers,
  MessagesSquare,
  Play,
  Plus,
  RotateCcw,
  SearchCode,
  Send,
  ShieldQuestion,
  Sparkles,
  TerminalSquare,
  PanelRight,
  Paperclip,
  Timer,
  User,
  Wrench,
  X,
} from "lucide-react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  RUN_DOCUMENT_CONTENT_TYPE_BY_EXTENSION,
  RUN_DOCUMENT_EXTENSIONS,
} from "@oao/contracts";
import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
} from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router";
import { useApi } from "../api/context";
import { requestStatus } from "../api/errors";
import {
  projectAccessTitle,
  projectLabel,
  projectOpenFailure,
} from "../components/project-access";
import { listAllPages } from "../api/paginate";
import type {
  RunFileUpload,
  RunSteeringMessage,
  RunSubmissionMode,
  SessionDetail,
  SessionUsage,
  SessionSummary,
  TimelineEvent,
  TimelineKind,
} from "../api/types";
import {
  Button,
  Chip,
  ConfirmDialog,
  Dialog,
  EmptyState,
  ErrorState,
  Field,
  FileDropInput,
  FilterBar,
  FormError,
  IconButton,
  InfoHint,
  Input,
  JsonBlock,
  LoadingState,
  ProjectAccessState,
  MarkdownContent,
  Page,
  PageHeader,
  Pagination,
  SearchField,
  Select,
  StatusChip,
  TableCard,
  Tabs,
  Textarea,
  formatCompactDuration,
  formatCompactNumber,
  formatCost,
  formatElapsed,
  formatDate,
  formatDuration,
  formatFileSize,
  formatNumber,
  formatTime,
  formatTimestamp,
  humanize,
  shortId,
  useToast,
} from "../components/ui";

const runStatuses = [
  "",
  "queued",
  "running",
  "waiting_for_tool",
  "waiting_for_approval",
  "retry_scheduled",
  "completed",
  "failed",
  "cancelled",
  "timed_out",
];

const settledStates = ["completed", "failed", "cancelled", "timed_out"];
const RUN_FILE_ACCEPT = [
  "txt",
  "md",
  "csv",
  "tsv",
  "json",
  "jsonl",
  "xml",
  "yaml",
  "yml",
  "js",
  "jsx",
  "ts",
  "tsx",
  "html",
  "css",
  "svg",
  "png",
  "jpg",
  "jpeg",
  "webp",
  "gif",
  ...RUN_DOCUMENT_EXTENSIONS,
]
  .map((extension) => `.${extension}`)
  .join(",");

function inferredContentType(file: File): string {
  const extension = file.name.toLowerCase().split(".").at(-1) ?? "";
  const byExtension: Readonly<Record<string, string>> = {
    txt: "text/plain",
    md: "text/markdown",
    csv: "text/csv",
    tsv: "text/tab-separated-values",
    json: "application/json",
    jsonl: "application/x-ndjson",
    xml: "application/xml",
    yaml: "application/yaml",
    yml: "application/yaml",
    js: "application/javascript",
    jsx: "application/javascript",
    ts: "application/typescript",
    tsx: "application/typescript",
    html: "text/html",
    css: "text/css",
    svg: "text/xml",
    png: "image/png",
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    webp: "image/webp",
    gif: "image/gif",
  };
  return (
    RUN_DOCUMENT_CONTENT_TYPE_BY_EXTENSION[
      extension as keyof typeof RUN_DOCUMENT_CONTENT_TYPE_BY_EXTENSION
    ] ??
    byExtension[extension] ??
    (file.type || "application/octet-stream")
  );
}

function fileBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error(`Could not read ${file.name}.`));
    reader.onload = () => {
      const value = String(reader.result ?? "");
      const comma = value.indexOf(",");
      if (comma < 0) reject(new Error(`Could not encode ${file.name}.`));
      else resolve(value.slice(comma + 1));
    };
    reader.readAsDataURL(file);
  });
}

async function encodeRunFiles(
  attached: readonly File[],
): Promise<RunFileUpload[]> {
  const files = attached.filter((file) => file.size > 0);
  if (files.length > 8) throw new Error("Attach at most 8 files per message.");
  if (files.some((file) => file.size > 10 * 1024 * 1024))
    throw new Error("Each attached file must be no larger than 10 MiB.");
  if (files.reduce((total, file) => total + file.size, 0) > 20 * 1024 * 1024)
    throw new Error("Attached files must be no larger than 20 MiB combined.");
  return Promise.all(
    files.map(async (file) => ({
      name: file.name,
      contentType: inferredContentType(file),
      dataBase64: await fileBase64(file),
    })),
  );
}

function storageObjectHref(providerId: string, objectKey: string): string {
  const segments = objectKey.split("/");
  const name = segments.pop() ?? "";
  const params = new URLSearchParams();
  if (segments.length > 0) params.set("prefix", `${segments.join("/")}/`);
  if (name) params.set("highlight", name);
  const query = params.toString();
  return `/storage-providers/${encodeURIComponent(providerId)}${
    query ? `?${query}` : ""
  }`;
}

function costLabel(provenance: string): string {
  return provenance === "provider_observed"
    ? "Reported by the model provider and stored with the run."
    : provenance === "estimated"
      ? "Estimated from the tokens used and the model preset's price, or OAO's built-in price list."
      : provenance === "unpriced"
        ? "Some or all model calls have no price, so this cost leaves them out. Set a price on the model preset."
        : "Cost data was not available.";
}

function costSuffix(provenance: string): string {
  return provenance === "estimated"
    ? "est."
    : provenance === "unpriced"
      ? "no price"
      : provenance === "unavailable"
        ? "n/a"
        : "observed";
}

interface SessionTreeRow {
  readonly session: SessionSummary;
  readonly depth: number;
}

function runIsLive(
  session: Pick<SessionSummary, "completedAt" | "status">,
): boolean {
  return (
    session.completedAt === null && !settledStates.includes(session.status)
  );
}

function useLiveClock(enabled: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!enabled) return;
    const update = () => setNow(Date.now());
    update();
    const interval = window.setInterval(update, 1_000);
    return () => window.clearInterval(interval);
  }, [enabled]);
  return now;
}

function sessionElapsed(
  session: Pick<SessionSummary, "completedAt" | "startedAt" | "status">,
  now: number,
): string | null {
  if (session.startedAt === null) return null;
  const startedAt = Date.parse(session.startedAt);
  const endedAt = session.completedAt
    ? Date.parse(session.completedAt)
    : runIsLive(session)
      ? now
      : null;
  if (
    !Number.isFinite(startedAt) ||
    endedAt === null ||
    !Number.isFinite(endedAt) ||
    endedAt < startedAt
  )
    return null;
  return formatCompactDuration(endedAt - startedAt);
}

function SessionElapsed({
  session,
  now,
}: {
  readonly session: SessionSummary;
  readonly now: number;
}) {
  const live = runIsLive(session);
  const elapsed = sessionElapsed(session, now);
  if (elapsed === null) return <>—</>;
  if (live)
    return (
      <span
        className="session-elapsed-live"
        role="timer"
        aria-label={`Elapsed time ${elapsed}`}
      >
        <Chip tone="success" live showDot={false}>
          <Play size={9} fill="currentColor" aria-hidden="true" />
          {elapsed} live
        </Chip>
      </span>
    );
  return <span className="mono">{elapsed}</span>;
}

/**
 * Keep the API's activity ordering for roots and siblings while placing every
 * visible delegated session immediately after its visible coordinator.
 */
function sessionTreeRows(
  sessions: readonly SessionSummary[],
): SessionTreeRow[] {
  const visibleIds = new Set(sessions.map((session) => session.id));
  const children = new Map<string, SessionSummary[]>();
  for (const session of sessions) {
    if (!session.parentSessionId || !visibleIds.has(session.parentSessionId))
      continue;
    const siblings = children.get(session.parentSessionId) ?? [];
    siblings.push(session);
    children.set(session.parentSessionId, siblings);
  }

  const result: SessionTreeRow[] = [];
  const seen = new Set<string>();
  const append = (session: SessionSummary, depth: number): void => {
    if (seen.has(session.id)) return;
    seen.add(session.id);
    result.push({ session, depth });
    for (const child of children.get(session.id) ?? [])
      append(child, depth + 1);
  };

  for (const session of sessions) {
    if (!session.parentSessionId || !visibleIds.has(session.parentSessionId))
      append(session, 0);
  }
  // A corrupt cycle must not hide sessions from an operator.
  for (const session of sessions) append(session, 0);
  return result;
}

export function SessionsPage() {
  const api = useApi();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const notify = useToast();
  const [searchParams] = useSearchParams();
  const [search, setSearch] = useState("");
  const [status, setStatus] = useState("");
  const [date, setDate] = useState("");
  const [page, setPage] = useState(1);
  const [creating, setCreating] = useState(false);
  const query = useQuery({
    queryKey: ["sessions", { search, status, date, page }],
    queryFn: () => api.listSessions({ search, status, date, page }),
  });
  const agents = useQuery({
    queryKey: ["agents", "session-picker"],
    queryFn: () => api.listAgents({}),
  });
  const create = useMutation({
    mutationFn: (input: {
      agentId: string;
      title: string;
      initialMessage: string;
      files?: readonly RunFileUpload[];
    }) => api.createSession(input),
    onSuccess: async (session) => {
      await queryClient.invalidateQueries({ queryKey: ["sessions"] });
      setCreating(false);
      notify("Session created.");
      navigate(`/sessions/${session.id}`);
    },
  });
  const selectedAgent = searchParams.get("agent");
  const rows = selectedAgent
    ? query.data?.data.filter((session) => session.agentId === selectedAgent)
    : query.data?.data;
  const overviewNow = useLiveClock(rows?.some(runIsLive) ?? false);
  const treeRows = sessionTreeRows(rows ?? []);
  const filtered = Boolean(search || status || date || selectedAgent);

  return (
    <Page>
      <PageHeader
        eyebrow="Observe"
        title="Sessions"
        description="Durable runs, public status, measured usage, and observed provider cost."
        actions={
          <Button
            variant="primary"
            icon={<Plus size={15} />}
            onClick={() => setCreating(true)}
          >
            Create session
          </Button>
        }
      />
      <FilterBar label="Session filters">
        <SearchField
          value={search}
          onChange={(value) => {
            setSearch(value);
            setPage(1);
          }}
          label="Search ID, title, or agent"
        />
        <Field label="Status">
          <Select
            value={status}
            onChange={(event) => {
              setStatus(event.target.value);
              setPage(1);
            }}
          >
            {runStatuses.map((value) => (
              <option key={value} value={value}>
                {value ? humanize(value) : "All statuses"}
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
        {search || status || date ? (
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
        <LoadingState label="Loading sessions" />
      ) : query.isError ? (
        <ErrorState error={query.error} retry={() => void query.refetch()} />
      ) : rows?.length === 0 ? (
        <EmptyState
          title={filtered ? "No matching sessions" : "No sessions yet"}
          description={
            filtered
              ? "Try clearing one or more filters."
              : "A session is a durable thread of runs against one published agent version."
          }
          action={
            filtered ? undefined : (
              <Button
                variant="primary"
                size="sm"
                onClick={() => setCreating(true)}
              >
                Create session
              </Button>
            )
          }
        />
      ) : query.data ? (
        <TableCard
          label="Sessions table"
          caption="Sessions in this project"
          footer={
            <Pagination
              page={query.data.page}
              pageSize={query.data.pageSize}
              total={query.data.total}
              onChange={setPage}
            />
          }
        >
          <thead>
            <tr>
              <th>Session</th>
              <th>Status</th>
              <th className="numeric">Elapsed</th>
              <th>Agent</th>
              <th className="numeric">Input</th>
              <th className="numeric">Output</th>
              <th className="numeric">Observed cost</th>
              <th>Created</th>
              <th>Last activity</th>
            </tr>
          </thead>
          <tbody>
            {treeRows.map(({ session, depth }) => (
              <tr
                key={session.id}
                className={depth > 0 ? "session-row--child" : undefined}
                data-parent-session-id={session.parentSessionId}
              >
                <td>
                  <Link
                    className="session-tree-link"
                    style={{ paddingInlineStart: `${depth * 22}px` }}
                    to={`/sessions/${session.id}`}
                    aria-label={
                      depth > 0
                        ? `${session.title}, delegated child session${
                            session.delegateKey
                              ? ` as ${session.delegateKey}`
                              : ""
                          }`
                        : undefined
                    }
                    title={
                      depth > 0 && session.delegateKey
                        ? `Delegated as ${session.delegateKey}`
                        : undefined
                    }
                  >
                    {depth > 0 ? (
                      <span
                        className="session-tree-connector"
                        aria-hidden="true"
                      >
                        └─
                      </span>
                    ) : null}
                    <span className="entity-text">
                      <strong>{session.title}</strong>
                      <small>{shortId(session.id)}</small>
                    </span>
                  </Link>
                </td>
                <td>
                  <StatusChip value={session.status} />
                </td>
                <td className="numeric">
                  <SessionElapsed session={session} now={overviewNow} />
                </td>
                <td>{session.agentName}</td>
                <td className="numeric">{formatNumber(session.inputTokens)}</td>
                <td className="numeric">
                  {formatNumber(session.outputTokens)}
                </td>
                <td
                  className="numeric"
                  title={costLabel(session.costProvenance)}
                >
                  {formatCost(session.observedCostUsd)}{" "}
                  <small className="cell-sub">
                    {costSuffix(session.costProvenance)}
                  </small>
                </td>
                <td>{formatDate(session.createdAt)}</td>
                <td>{formatDate(session.lastActivityAt)}</td>
              </tr>
            ))}
          </tbody>
        </TableCard>
      ) : null}
      {creating ? (
        <CreateSessionDialog
          agents={agents.data?.data ?? []}
          pending={create.isPending}
          error={create.error}
          onClose={() => setCreating(false)}
          onSubmit={(input) => create.mutate(input)}
        />
      ) : null}
    </Page>
  );
}

function CreateSessionDialog({
  agents,
  pending,
  error,
  onClose,
  onSubmit,
}: {
  readonly agents: readonly {
    readonly id: string;
    readonly name: string;
    readonly status: string;
  }[];
  readonly pending: boolean;
  readonly error: Error | null;
  readonly onClose: () => void;
  readonly onSubmit: (input: {
    agentId: string;
    title: string;
    initialMessage: string;
    files?: readonly RunFileUpload[];
  }) => void;
}) {
  const published = agents.filter((agent) => agent.status === "published");
  const [encoding, setEncoding] = useState(false);
  const [fileError, setFileError] = useState("");
  const [attached, setAttached] = useState<readonly File[]>([]);
  return (
    <Dialog
      title="Create session"
      description="The session pins the latest published version of the agent you pick."
      onClose={onClose}
      onSubmit={(event: FormEvent<HTMLFormElement>) => {
        event.preventDefault();
        const form = event.currentTarget;
        const data = new FormData(form);
        const initialMessage = String(data.get("initialMessage") ?? "").trim();
        setEncoding(true);
        setFileError("");
        void encodeRunFiles(attached)
          .then((files) => {
            if (!initialMessage && files.length === 0)
              throw new Error("Enter a message or attach at least one file.");
            onSubmit({
              agentId: String(data.get("agentId") ?? ""),
              title: String(data.get("title") ?? ""),
              initialMessage,
              ...(files.length ? { files } : {}),
            });
          })
          .catch((caught: unknown) =>
            setFileError(
              caught instanceof Error
                ? caught.message
                : "Could not read files.",
            ),
          )
          .finally(() => setEncoding(false));
      }}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button
            variant="primary"
            type="submit"
            loading={pending || encoding}
            disabled={published.length === 0}
          >
            {pending || encoding ? "Creating…" : "Create session"}
          </Button>
        </>
      }
    >
      <Field label="Agent">
        <Select name="agentId" required autoFocus defaultValue="">
          <option value="" disabled>
            Select an agent
          </option>
          {published.map((agent) => (
            <option key={agent.id} value={agent.id}>
              {agent.name}
            </option>
          ))}
        </Select>
      </Field>
      <Field label="Title">
        <Input
          name="title"
          required
          minLength={2}
          placeholder="What is this session for?"
        />
      </Field>
      <Field label="First message">
        <Textarea
          name="initialMessage"
          minLength={1}
          rows={5}
          placeholder="What should the agent do?"
        />
      </Field>
      <Field
        label="Files"
        hint="Stored in the project's default object storage and copied unmodified into the agent sandbox. Requires sandbox read tools; binary formats require shell tooling. Up to 8 files, 10 MiB each and 20 MiB combined."
        hintIcon
      >
        <FileDropInput
          files={attached}
          onChange={setAttached}
          accept={RUN_FILE_ACCEPT}
        />
      </Field>
      {fileError ? <FormError>{fileError}</FormError> : null}
      {error ? <FormError>{error.message}</FormError> : null}
    </Dialog>
  );
}

/**
 * Session detail at `/sessions/:sessionId`. A link from outside the console
 * (Vectrix, an alert) adds `?project=<id>`: the console first opens that
 * project, so the session is read where it lives instead of in whichever
 * project the console last had open. When the user may not open that project
 * the page names it and says so, and "Session not found" is left for a
 * session that is missing from the project it was looked up in.
 */
export function SessionDetailPage() {
  const { sessionId = "" } = useParams();
  const [searchParams] = useSearchParams();
  const linkedProjectId = searchParams.get("project")?.trim() || null;
  const api = useApi();
  const queryClient = useQueryClient();
  const notify = useToast();
  const context = useQuery({
    queryKey: ["context"],
    queryFn: () => api.getContext(),
  });
  const currentProjectId = context.data?.project.id;
  const openLinkedProject = useMutation({
    mutationFn: (projectId: string) => api.openProject(projectId),
    // Everything cached so far was read in the previous project.
    onSuccess: () => queryClient.invalidateQueries(),
  });
  const inLinkedProject =
    linkedProjectId !== null &&
    currentProjectId !== undefined &&
    linkedProjectId.toLowerCase() === currentProjectId.toLowerCase();
  // The link keeps its project, so a copied or reloaded address opens the
  // same project again. Each link is handled once, whether its project was
  // already open or had to be opened: a later switch in the top bar is the
  // user's choice and is not undone; "Try again" retries a refusal.
  const [handledLink, setHandledLink] = useState<string | null>(null);
  const linkHandled =
    linkedProjectId !== null && handledLink === linkedProjectId;
  useEffect(() => {
    if (!linkedProjectId || !currentProjectId || linkHandled) return;
    setHandledLink(linkedProjectId);
    if (!inLinkedProject) openLinkedProject.mutate(linkedProjectId);
  }, [linkedProjectId, currentProjectId, inLinkedProject, linkHandled]);
  const switchingForLink =
    linkHandled && openLinkedProject.variables === linkedProjectId;
  const linkRefused = switchingForLink && openLinkedProject.isError;
  const projectReady =
    linkedProjectId === null ||
    inLinkedProject ||
    (linkHandled && !openLinkedProject.isPending && !linkRefused);
  const query = useQuery({
    queryKey: ["session", sessionId],
    queryFn: () => api.getSession(sessionId),
    // Until the linked project is open, a read would look in the wrong one.
    enabled: projectReady,
  });
  const action = useMutation({
    mutationFn: (value: "cancel" | "resume" | "branch-replay") =>
      api.runSessionAction(sessionId, value),
    onSuccess: async (_session, value) => {
      await queryClient.invalidateQueries({ queryKey: ["session", sessionId] });
      await queryClient.invalidateQueries({ queryKey: ["sessions"] });
      notify(
        value === "cancel"
          ? "Run cancelled."
          : value === "resume"
            ? "Run resumed."
            : "Replay branched.",
      );
    },
  });
  const submitMessage = useMutation({
    mutationFn: (input: {
      message: string;
      files?: readonly RunFileUpload[];
      mode?: RunSubmissionMode;
      cancelPendingApprovals?: boolean;
    }) => api.submitMessage(sessionId, input),
    onSuccess: async (session) => {
      queryClient.setQueryData(["session", sessionId], session);
      await queryClient.invalidateQueries({ queryKey: ["session", sessionId] });
      await queryClient.invalidateQueries({ queryKey: ["sessions"] });
    },
  });
  if (linkedProjectId !== null && context.isError)
    return (
      <Page wide>
        <ErrorState
          error={context.error}
          retry={() => void context.refetch()}
        />
      </Page>
    );
  if (linkedProjectId !== null && linkRefused)
    return (
      <Page wide>
        <ProjectAccessState
          title={projectAccessTitle(context.data, linkedProjectId)}
          message={projectOpenFailure(
            openLinkedProject.error,
            context.data,
            linkedProjectId,
          )}
          detail={`Session ${sessionId} belongs to that project, so it can’t be shown until you have access.`}
          retry={() => openLinkedProject.mutate(linkedProjectId)}
        />
      </Page>
    );
  if (!projectReady || query.isPending)
    return (
      <Page wide>
        <LoadingState
          label={
            !projectReady && linkedProjectId !== null && context.data
              ? `Opening ${projectLabel(context.data, linkedProjectId)}`
              : "Loading session"
          }
          rows={7}
        />
      </Page>
    );
  if (query.isError)
    return (
      <Page wide>
        {requestStatus(query.error) === 404 ? (
          <EmptyState
            icon="?"
            title="Session not found"
            description={`No session with ID ${sessionId} exists in the project “${
              context.data?.project.name ?? "this project"
            }”. A session belongs to one project: if it was started in another one, switch to that project in the top bar and open the session again.`}
            action={
              <Link className="btn btn--sm" to="/sessions">
                Back to sessions
              </Link>
            }
          />
        ) : (
          <ErrorState error={query.error} retry={() => void query.refetch()} />
        )}
      </Page>
    );
  return (
    <SessionDetailView
      session={query.data}
      actionPending={action.isPending}
      actionError={action.error}
      onAction={(value) => action.mutate(value)}
      messagePending={submitMessage.isPending}
      messageError={submitMessage.error}
      onSubmitMessage={(input) => submitMessage.mutate(input)}
    />
  );
}

/**
 * Session detail.
 *
 * The transcript is conversation-first: durable user and assistant messages
 * read as messages, the work behind them collapses into one-line activity rows
 * that expand in place, and platform telemetry clusters so it can never bury
 * the exchange. The debug tab keeps the flat waterfall plus side inspector for
 * when the ordering and the raw metadata are the point.
 */
function SessionDetailView({
  session,
  actionPending,
  actionError,
  onAction,
  messagePending,
  messageError,
  onSubmitMessage,
}: {
  readonly session: SessionDetail;
  readonly actionPending: boolean;
  readonly actionError: Error | null;
  readonly onAction: (action: "cancel" | "resume" | "branch-replay") => void;
  readonly messagePending: boolean;
  readonly messageError: Error | null;
  readonly onSubmitMessage: (input: {
    readonly message: string;
    readonly files?: readonly RunFileUpload[];
    readonly mode?: RunSubmissionMode;
    readonly cancelPendingApprovals?: boolean;
  }) => void;
}) {
  const [params, setParams] = useSearchParams();
  const tab = params.get("tab") === "debug" ? "debug" : "transcript";
  const [search, setSearch] = useState("");
  const [kind, setKind] = useState<"all" | TimelineKind>("all");
  const [confirmCancel, setConfirmCancel] = useState(false);
  const [selectedId, setSelectedId] = useState(
    session.events.find((event) => event.payload)?.id ??
      session.events[0]?.id ??
      "",
  );
  const selected =
    session.events.find((event) => event.id === selectedId) ?? null;
  const events = useMemo(
    () =>
      session.events.filter(
        (event) =>
          (kind === "all" || event.kind === kind) &&
          (!search ||
            `${event.title} ${event.summary}`
              .toLowerCase()
              .includes(search.toLowerCase())),
      ),
    [session.events, kind, search],
  );
  const transcript = useMemo(
    () => events.filter((event) => blockType(event) !== "runtime"),
    [events],
  );
  const [flashId, setFlashId] = useState("");
  const [hoverId, setHoverId] = useState<string | null>(null);
  const [showPanel, setShowPanel] = useState(true);
  const flashTimer = useRef<number>(0);
  const jumpTo = (id: string) => {
    setSelectedId(id);
    setFlashId(id);
    window.clearTimeout(flashTimer.current);
    flashTimer.current = window.setTimeout(() => setFlashId(""), 1600);
    // Instant, not smooth: some engines silently drop smooth scrolls started
    // inside click handlers, and the flash ring already marks the landing.
    document.getElementById(`event-${id}`)?.scrollIntoView({ block: "center" });
  };
  const hasActiveRun = (session.runs ?? []).some(
    (run) =>
      typeof run.state === "string" && !settledStates.includes(run.state),
  );
  const settled = settledStates.includes(session.status) && !hasActiveRun;
  const hasPendingApproval =
    session.status === "waiting_for_approval" ||
    (session.runs ?? []).some((run) => run.state === "waiting_for_approval") ||
    (session.pendingWork ?? []).some(
      (item) => item.kind === "approval" && item.status === "pending",
    );

  return (
    <Page wide fill>
      <PageHeader
        breadcrumbs={[
          { label: "Sessions", to: "/sessions" },
          { label: session.title },
        ]}
        eyebrow={shortId(session.id)}
        title={session.title}
        actions={
          <>
            <StatusChip value={session.status} />
            {session.capabilities.canResume ? (
              <Button
                icon={<Play size={14} />}
                disabled={actionPending}
                onClick={() => onAction("resume")}
              >
                Resume
              </Button>
            ) : null}
            {session.capabilities.canBranchReplay ? (
              <Button
                icon={<GitBranch size={14} />}
                disabled={actionPending}
                onClick={() => onAction("branch-replay")}
              >
                Branch replay
              </Button>
            ) : null}
            {session.capabilities.canCancel ? (
              <Button
                variant="danger"
                icon={<Ban size={14} />}
                disabled={actionPending}
                onClick={() => setConfirmCancel(true)}
              >
                Cancel run
              </Button>
            ) : null}
          </>
        }
      />
      <SessionFacts session={session} />
      {actionError ? <FormError>{actionError.message}</FormError> : null}
      <div className="session-controls">
        <Tabs
          label="Session views"
          variant="segmented"
          value={tab}
          onChange={(value) => setParams({ tab: value })}
          tabs={[
            {
              value: "transcript",
              label: "Transcript",
              icon: <MessagesSquare size={14} />,
            },
            { value: "debug", label: "Debug", icon: <Bug size={14} /> },
          ]}
        />
        <div className="session-filters">
          <SearchField
            value={search}
            onChange={setSearch}
            label="Filter events"
          />
          {tab === "debug" ? (
            <Field label="Event type" className="field--inline">
              <Select
                value={kind}
                onChange={(event) =>
                  setKind(event.target.value as "all" | TimelineKind)
                }
              >
                <option value="all">All events</option>
                <option value="user">User</option>
                <option value="assistant">Assistant</option>
                <option value="reasoning">Reasoning</option>
                <option value="tool">Tools</option>
                <option value="approval">Approvals</option>
                <option value="error">Errors</option>
                <option value="retry">Retries</option>
                <option value="recovery">Recovery</option>
              </Select>
            </Field>
          ) : null}
          <ThreadActions session={session} />
          {tab === "transcript" && !showPanel ? (
            <IconButton
              label="Show session details"
              onClick={() => setShowPanel(true)}
            >
              <PanelRight size={15} aria-hidden="true" />
            </IconButton>
          ) : null}
        </div>
      </div>
      {session.events.length > 0 ? (
        <SessionMinimap
          events={session.events}
          highlightId={hoverId}
          onJump={jumpTo}
        />
      ) : null}
      {tab === "transcript" ? (
        transcript.length === 0 ? (
          <EmptyState
            title={search ? "No matching messages" : "No conversation yet"}
            description={
              search
                ? "Clear the filter, or switch to Debug for the full event stream."
                : "Nothing has been said on this thread yet. Runtime events live in the Debug tab."
            }
          />
        ) : (
          <div
            className={`session-body${showPanel ? " session-body--with-panel" : ""}`}
          >
            <div className="conversation-scroll">
              <section className="conversation-pane" aria-label="Conversation">
                <Transcript
                  events={transcript}
                  agentName={session.agentName}
                  flashId={flashId}
                  onHoverEvent={setHoverId}
                />
                <Composer
                  settled={settled}
                  status={session.status}
                  hasPendingApproval={hasPendingApproval}
                  pending={messagePending}
                  error={messageError}
                  {...(session.steeringMessages?.length
                    ? { steeringMessages: session.steeringMessages }
                    : {})}
                  {...(session.suggestion
                    ? { suggestion: session.suggestion.text }
                    : {})}
                  onSubmit={onSubmitMessage}
                />
              </section>
            </div>
            {showPanel ? (
              <SessionSidebar
                session={session}
                onClose={() => setShowPanel(false)}
              />
            ) : null}
          </div>
        )
      ) : events.length === 0 ? (
        <EmptyState
          title="No matching events"
          description="Adjust the filter or the event type."
        />
      ) : (
        <section className="session-workspace">
          <div className="timeline-pane">
            <DebugTimeline
              events={events}
              selectedId={selectedId}
              onSelect={setSelectedId}
            />
          </div>
          <Inspector event={selected} />
        </section>
      )}
      {confirmCancel ? (
        <ConfirmDialog
          title={`Cancel the run on “${session.title}”?`}
          description="The current run stops at its next safe checkpoint. The transcript stays readable and you can start a new run afterwards."
          confirmLabel="Cancel run"
          cancelLabel="Keep running"
          pending={actionPending}
          onClose={() => setConfirmCancel(false)}
          onConfirm={() => {
            onAction("cancel");
            setConfirmCancel(false);
          }}
        />
      ) : null}
    </Page>
  );
}

/** One dense strip of session facts, so the transcript starts near the top. */
function SessionFacts({ session }: { readonly session: SessionDetail }) {
  const liveElapsed = runIsLive(session);
  const now = useLiveClock(liveElapsed);
  const formattedElapsed = sessionElapsed(session, now);
  return (
    <div className="session-facts">
      <span className="fact">
        <Bot size={13} aria-hidden="true" />
        {session.agentName}
        <span className="fact-sub">v{session.agentVersion}</span>
      </span>
      <span
        className="fact"
        title={
          session.skills.length
            ? session.skills
                .map((skill) => `${skill.name} v${skill.version}`)
                .join(", ")
            : "No Skills bound"
        }
      >
        <BookOpen size={13} aria-hidden="true" />
        {session.skills.length}{" "}
        {session.skills.length === 1 ? "Skill" : "Skills"}
      </span>
      {session.delegations.map((delegation) => (
        <Link
          className="fact"
          key={delegation.id}
          to={`/sessions/${
            delegation.direction === "outgoing"
              ? delegation.childSessionId
              : delegation.parentSessionId
          }`}
          title={
            delegation.direction === "outgoing"
              ? `Open persistent child session ${delegation.childSessionId}`
              : `Open coordinator session ${delegation.parentSessionId}`
          }
        >
          <GitBranch size={13} aria-hidden="true" />
          {delegation.direction === "outgoing"
            ? delegation.delegateKey
            : "Coordinator"}
          <span className="fact-sub">{delegation.latestChildRunState}</span>
        </Link>
      ))}
      <span className="fact" title="Latest run on this thread">
        <Hash size={13} aria-hidden="true" />
        <span className="mono">{shortId(session.runId)}</span>
        {session.attempt > 1 ? (
          <span className="fact-sub">attempt {session.attempt}</span>
        ) : null}
      </span>
      {formattedElapsed !== null ? (
        <span
          className={`fact${liveElapsed ? " session-elapsed-live" : ""}`}
          title="Elapsed time of the latest run"
          {...(liveElapsed
            ? {
                role: "timer",
                "aria-label": `Elapsed time ${formattedElapsed}`,
              }
            : {})}
        >
          <Timer size={13} aria-hidden="true" />
          <span className="mono">{formattedElapsed}</span>
          {liveElapsed ? <span className="fact-sub">live</span> : null}
        </span>
      ) : null}
      <span className="fact" title="Input / output tokens">
        <Layers size={13} aria-hidden="true" />
        <span className="mono">
          {formatCompactNumber(session.inputTokens)}/
          {formatCompactNumber(session.outputTokens)}
        </span>
      </span>
      <span className="fact" title={costLabel(session.costProvenance)}>
        <Coins size={13} aria-hidden="true" />
        <span className="mono">{formatCost(session.observedCostUsd)}</span>
        <span className="fact-sub">{costSuffix(session.costProvenance)}</span>
      </span>
      <span className="fact" title="Last activity">
        <Clock3 size={13} aria-hidden="true" />
        {formatDate(session.lastActivityAt)}
      </span>
    </div>
  );
}

interface CostPoint {
  readonly at: number;
  readonly total: number;
}

/** Cumulative observed cost over the session, one point per costed event. */
function costSeries(session: SessionDetail): readonly CostPoint[] {
  const costed = session.events
    .map((event) => ({
      at: Date.parse(event.createdAt),
      cost: event.costUsd ?? 0,
    }))
    .filter((point) => Number.isFinite(point.at) && point.cost > 0)
    .sort((a, b) => a.at - b.at);
  let runningTotal = 0;
  return costed.map((point) => ({
    at: point.at,
    total: (runningTotal += point.cost),
  }));
}

/** Smallest 1/2/5 × 10^k at or above the value, for a clean axis ceiling. */
function niceCeiling(value: number): number {
  const magnitude = 10 ** Math.floor(Math.log10(value));
  for (const step of [1, 2, 5, 10])
    if (step * magnitude >= value) return step * magnitude;
  return 10 * magnitude;
}

function clockLabel(at: number): string {
  return new Intl.DateTimeFormat("en-BE", { timeStyle: "short" }).format(
    new Date(at),
  );
}

/**
 * Cumulative cost as a step chart: a single accent series over an area wash,
 * with a crosshair tooltip on hover. Steps, not slopes — cost arrives in
 * discrete provider invoices, and a slope would invent spending between them.
 */
function CostChart({
  points,
  start,
  end,
}: {
  readonly points: readonly CostPoint[];
  readonly start: number;
  readonly end: number;
}) {
  const [hover, setHover] = useState<number | null>(null);
  const W = 320;
  const H = 132;
  const PAD = { top: 10, right: 10, bottom: 18, left: 40 };
  const span = Math.max(end - start, 1);
  const maxCost = niceCeiling(points.at(-1)?.total ?? 1);
  const x = (at: number) =>
    PAD.left + ((at - start) / span) * (W - PAD.left - PAD.right);
  const y = (cost: number) =>
    H - PAD.bottom - (cost / maxCost) * (H - PAD.top - PAD.bottom);
  // Step-after: hold each total until the next invoice, then jump.
  let path = `M ${x(start)} ${y(0)}`;
  let previous = 0;
  for (const point of points) {
    path += ` H ${x(point.at)} V ${y(point.total)}`;
    previous = point.total;
  }
  path += ` H ${x(end)}`;
  const area = `${path} V ${y(0)} Z`;
  const last = points.at(-1);
  const hovered = hover === null ? null : points[hover];
  const ticks = [0, maxCost / 2, maxCost];
  // Enough decimals that half-scale ticks stay distinct at micro-cost scales.
  const tickDecimals = Math.max(2, 1 - Math.floor(Math.log10(maxCost)));
  const pick = (clientX: number, rect: DOMRect) => {
    const at = start + ((clientX - rect.left) / rect.width) * span;
    let best = 0;
    points.forEach((point, index) => {
      if (Math.abs(point.at - at) < Math.abs(points[best]!.at - at))
        best = index;
    });
    return best;
  };
  return (
    <svg
      className="cost-chart"
      viewBox={`0 0 ${W} ${H}`}
      role="img"
      aria-label={`Cumulative cost over the session, ending at ${formatCost(previous)}`}
      onMouseMove={(event) =>
        points.length > 0
          ? setHover(
              pick(event.clientX, event.currentTarget.getBoundingClientRect()),
            )
          : null
      }
      onMouseLeave={() => setHover(null)}
    >
      {ticks.map((tick) => (
        <g key={tick}>
          <line
            x1={PAD.left}
            x2={W - PAD.right}
            y1={y(tick)}
            y2={y(tick)}
            className="chart-grid"
          />
          <text
            x={PAD.left - 5}
            y={y(tick) + 3}
            className="chart-tick chart-tick--y"
          >
            ${tick.toFixed(tickDecimals)}
          </text>
        </g>
      ))}
      <text x={PAD.left} y={H - 5} className="chart-tick">
        {clockLabel(start)}
      </text>
      <text x={W - PAD.right} y={H - 5} className="chart-tick chart-tick--end">
        {clockLabel(end)}
      </text>
      <path d={area} className="chart-area" />
      <path d={path} className="chart-line" />
      {last ? (
        <circle
          cx={x(last.at)}
          cy={y(last.total)}
          r={4}
          className="chart-dot"
        />
      ) : null}
      {hovered ? (
        <g>
          <line
            x1={x(hovered.at)}
            x2={x(hovered.at)}
            y1={PAD.top}
            y2={H - PAD.bottom}
            className="chart-crosshair"
          />
          <text
            x={x(hovered.at) > W / 2 ? x(hovered.at) - 6 : x(hovered.at) + 6}
            y={PAD.top + 8}
            className={`chart-tip${x(hovered.at) > W / 2 ? " chart-tip--left" : ""}`}
          >
            {clockLabel(hovered.at)} · {formatCost(hovered.total)}
          </text>
        </g>
      ) : null}
    </svg>
  );
}

/**
 * Which bound Skills the run actually activated.
 *
 * The runtime reports usage as redacted `skill.activated` and
 * `skill.resource_read` timeline events whose safe payload carries the Skill's
 * name (and possibly identifiers), so matching scans every rendered payload
 * value rather than assuming one argument key.
 */
function skillWasUsed(
  session: SessionDetail,
): (skill: SessionDetail["skills"][number]) => boolean {
  const haystack: string[] = [];
  for (const event of session.events) {
    if (!event.title.toLowerCase().startsWith("skill.")) continue;
    const rendered = JSON.stringify(event.payload?.rendered ?? {}) ?? "";
    // A failed activation attempt did not load the Skill, so it does not
    // count as used.
    if (event.status === "error" || rendered.includes('"success":false'))
      continue;
    haystack.push(event.summary, rendered);
  }
  return (skill) =>
    haystack.some(
      (value) =>
        value.includes(skill.name) || value.includes(skill.skillVersionId),
    );
}

/**
 * How many times the run called each tool the agent version makes available.
 *
 * The read model titles a tool event with the tool name, and `timelineKind`
 * renders underscores as spaces, so both sides are compared on a normalized
 * key. A failed call still counts as a call: the point is what the agent
 * reached for, and the row already carries its own error state.
 */
function toolCallCounts(session: SessionDetail): ReadonlyMap<string, number> {
  const normalize = (value: string) =>
    value.toLowerCase().replaceAll(/[\s_]+/gu, "_");
  const counts = new Map<string, number>();
  for (const event of session.events) {
    if (event.kind !== "tool") continue;
    const key = normalize(event.title);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return new Map(
    session.tools.map((tool) => [
      tool.name,
      counts.get(normalize(tool.name)) ?? 0,
    ]),
  );
}

function usageCost(usage: {
  readonly modelCalls: number;
  readonly inputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly outputTokens: number;
  readonly costMicrounits: number;
  readonly unpricedCalls: number;
}): string {
  if (usage.modelCalls === 0) return "—";
  if (usage.costMicrounits > 0)
    return formatCost(usage.costMicrounits / 1_000_000);
  if (usage.unpricedCalls > 0) return "no price";
  // A call whose usage never arrived records no tokens: unknown, not free.
  return usage.inputTokens +
    usage.cacheReadTokens +
    usage.cacheWriteTokens +
    usage.outputTokens ===
    0
    ? "—"
    : formatCost(0);
}

function callCount(count: number, noun = "call"): string {
  return `${formatNumber(count)} ${noun}${count === 1 ? "" : "s"}`;
}

/** Tokens, cost, and time of the whole run, with the delegates it started. */
function RunUsageSection({ usage }: { readonly usage: SessionUsage }) {
  const rows: readonly (readonly [string, string])[] = [
    ["Model calls", formatNumber(usage.modelCalls)],
    ["Not cached", formatNumber(usage.inputTokens)],
    ["Read from cache", formatNumber(usage.cacheReadTokens)],
    ["Written to cache", formatNumber(usage.cacheWriteTokens)],
    ["Output", formatNumber(usage.outputTokens)],
    ["Start to finish", formatElapsed(usage.time.wallMs)],
    ["Active", formatElapsed(usage.time.activeMs)],
    ["Waiting for the model", formatElapsed(usage.time.modelMs)],
    ["Running tools", formatElapsed(usage.time.toolMs)],
  ];
  return (
    <section>
      <header className="panel-row">
        <h3>Whole run</h3>
        <span className="panel-total" title={costLabel(usage.costProvenance)}>
          {usageCost(usage)}
        </span>
      </header>
      <p className="panel-note">
        {usage.sessionCount === 1
          ? "This session."
          : `This session and its delegates, ${usage.sessionCount} sessions.`}
      </p>
      {usage.unpricedCalls > 0 && usage.costMicrounits > 0 ? (
        <p className="panel-note">
          {formatNumber(usage.unpricedCalls)} of{" "}
          {callCount(usage.modelCalls, "model call")}{" "}
          {usage.unpricedCalls === 1 ? "has" : "have"} no price, so this cost
          leaves {usage.unpricedCalls === 1 ? "it" : "them"} out.
        </p>
      ) : null}
      <dl className="usage-rows">
        {rows.map(([label, value]) => (
          <div key={label}>
            <dt>{label}</dt>
            <dd className="mono">{value}</dd>
          </div>
        ))}
      </dl>
      {usage.byAgent.length > 1 ? (
        <>
          <p className="panel-note">Per agent</p>
          <dl className="usage-rows">
            {usage.byAgent.map((agent) => (
              <div key={agent.agentId}>
                <dt>{agent.agentName}</dt>
                <dd className="mono">
                  {callCount(agent.modelCalls)} · {usageCost(agent)}
                </dd>
              </div>
            ))}
          </dl>
        </>
      ) : null}
      {usage.byModel.length > 1 ? (
        <>
          <p className="panel-note">Per model</p>
          <dl className="usage-rows">
            {usage.byModel.map((model) => (
              <div key={`${model.modelPreset ?? ""}:${model.model}`}>
                <dt>{model.modelPreset ?? model.model}</dt>
                <dd className="mono">
                  {callCount(model.modelCalls)} · {usageCost(model)}
                </dd>
              </div>
            ))}
          </dl>
        </>
      ) : null}
    </section>
  );
}

/**
 * Right-hand session panel, in the spirit of hosted agent consoles: identity,
 * cumulative cost, and usage beside the conversation rather than above it.
 */
function SessionSidebar({
  session,
  onClose,
}: {
  readonly session: SessionDetail;
  readonly onClose: () => void;
}) {
  const api = useApi();
  // Under the session's key, so live events refresh it along with the session.
  const usage = useQuery({
    queryKey: ["session", session.id, "usage"],
    queryFn: () => api.getSessionUsage(session.id),
  });
  const notify = useToast();
  const downloadFile = useMutation({
    mutationFn: async (file: SessionDetail["workspaceFiles"][number]) => ({
      file,
      bytes: await api.getSessionFile(session.id, file.path),
    }),
    onSuccess: ({ file, bytes }) => {
      const buffer = new ArrayBuffer(bytes.byteLength);
      new Uint8Array(buffer).set(bytes);
      const blob = new Blob([buffer], { type: "application/octet-stream" });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = file.name;
      link.click();
      URL.revokeObjectURL(url);
      notify(`${file.name} downloaded.`);
    },
    onError: () => notify("The backed-up file could not be downloaded."),
  });
  const points = costSeries(session);
  const isUsed = skillWasUsed(session);
  const usedCount = session.skills.filter(isUsed).length;
  const toolCalls = toolCallCounts(session);
  const usedToolCount = session.tools.filter(
    (tool) => (toolCalls.get(tool.name) ?? 0) > 0,
  ).length;
  const start = Date.parse(session.startedAt ?? session.createdAt);
  const end = Math.max(
    Date.parse(session.lastActivityAt ?? session.createdAt),
    start + 1,
  );
  return (
    <aside className="session-panel" aria-label="Session details">
      <header className="panel-head">
        <h2>Session</h2>
        <IconButton label="Close session details" onClick={onClose}>
          <X size={15} aria-hidden="true" />
        </IconButton>
      </header>
      <dl className="panel-facts">
        <div>
          <dt>ID</dt>
          <dd className="mono">{session.id}</dd>
        </div>
        <div>
          <dt>Status</dt>
          <dd>
            <StatusChip value={session.status} />
          </dd>
        </div>
        <div>
          <dt>Created</dt>
          <dd>{formatDate(session.createdAt)}</dd>
        </div>
        <div>
          <dt>Updated</dt>
          <dd>{formatDate(session.lastActivityAt)}</dd>
        </div>
        <div>
          <dt>Agent</dt>
          <dd>
            <Link to={`/agents/${session.agentId}`}>{session.agentName}</Link>
          </dd>
        </div>
        <div>
          <dt>Agent version</dt>
          <dd>v{session.agentVersion}</dd>
        </div>
        {session.model ? (
          <div>
            <dt>Model</dt>
            <dd className="mono">{session.model}</dd>
          </div>
        ) : null}
      </dl>
      {session.tools.length > 0 ? (
        <section aria-label="Tools">
          <header className="panel-row">
            <h3>Tools</h3>
            <span className="panel-sub">
              {usedToolCount} of {session.tools.length} used
            </span>
          </header>
          <ul className="usage-list">
            {session.tools.map((tool) => {
              const calls = toolCalls.get(tool.name) ?? 0;
              return (
                <li
                  key={tool.name}
                  className={calls > 0 ? "usage--used" : undefined}
                >
                  <Wrench size={15} aria-hidden="true" />
                  <span className="usage-name">
                    <strong title={tool.description}>{tool.name}</strong>
                    <span>
                      {humanize(tool.owner)}
                      {tool.approval === "always" ? " · approval" : ""}
                    </span>
                  </span>
                  <span
                    className={`usage-state${calls > 0 ? " usage-state--used" : ""}`}
                    title={
                      calls > 0
                        ? `The agent called this tool ${calls} ${calls === 1 ? "time" : "times"} during the session.`
                        : "Available to the agent, but it was not called in this session."
                    }
                  >
                    {calls > 0 ? `${calls}×` : "Not used"}
                  </span>
                </li>
              );
            })}
          </ul>
        </section>
      ) : null}
      {session.skills.length > 0 ? (
        <section aria-label="Skills">
          <header className="panel-row">
            <h3>Skills</h3>
            <span className="panel-sub">
              {usedCount} of {session.skills.length} used
            </span>
          </header>
          <ul className="usage-list">
            {session.skills.map((skill) => {
              const used = isUsed(skill);
              return (
                <li
                  key={skill.skillVersionId}
                  className={used ? "usage--used" : undefined}
                >
                  <BookOpen size={15} aria-hidden="true" />
                  <span className="usage-name">
                    <strong>
                      <Link
                        to={`/skills/${skill.skillId}`}
                        title={skill.description}
                      >
                        {skill.name}
                      </Link>
                    </strong>
                    <span>
                      v{skill.version}
                      {skill.status === "active" ? "" : ` · ${skill.status}`}
                    </span>
                  </span>
                  <span
                    className={`usage-state${used ? " usage-state--used" : ""}`}
                    title={
                      used
                        ? "The agent activated this Skill during the session."
                        : "Available to the agent, but it was not activated in this session."
                    }
                  >
                    {used ? "Used" : "Not used"}
                  </span>
                </li>
              );
            })}
          </ul>
        </section>
      ) : null}
      <ResolvedVersions session={session} />
      {session.workspaceFiles.length > 0 ? (
        <section>
          <header className="panel-row">
            <h3>Files</h3>
            <span className="panel-sub">
              {session.workspaceFiles.length} in workspace
            </span>
          </header>
          <ul className="workspace-file-list">
            {session.workspaceFiles.map((file) => (
              <li key={file.path}>
                <FileText size={15} aria-hidden="true" />
                <span className="workspace-file-name">
                  {file.storageProviderId && file.objectKey ? (
                    <strong>
                      <Link
                        to={storageObjectHref(
                          file.storageProviderId,
                          file.objectKey,
                        )}
                        title={`${file.name} — open in storage provider`}
                      >
                        {file.name}
                      </Link>
                    </strong>
                  ) : (
                    <strong title={file.name}>{file.name}</strong>
                  )}
                  <span className="mono" title={file.path}>
                    {file.path}
                  </span>
                </span>
                <span
                  className={`workspace-file-state${file.backedUp ? " workspace-file-state--backed-up" : ""}`}
                  title={
                    file.uploaded && file.backedUpAt
                      ? `Original upload is stored in object storage. Workspace backed up ${formatDate(file.backedUpAt)}`
                      : file.uploaded
                        ? "Original upload is stored in project object storage"
                        : file.backedUpAt
                          ? `Backed up ${formatDate(file.backedUpAt)}`
                          : "Not present in a recorded workspace backup"
                  }
                >
                  {file.uploaded
                    ? file.backedUp
                      ? "Uploaded + backed up"
                      : "Uploaded"
                    : file.backedUp
                      ? "Backed up"
                      : "Sandbox only"}
                </span>
                {file.backedUp ? (
                  <IconButton
                    label={`Download ${file.name}`}
                    disabled={
                      downloadFile.isPending &&
                      downloadFile.variables?.path === file.path
                    }
                    onClick={() => downloadFile.mutate(file)}
                  >
                    <Download size={13} aria-hidden="true" />
                  </IconButton>
                ) : null}
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      <section>
        <header className="panel-row">
          <h3>Cost</h3>
          <span
            className="panel-total"
            title={costLabel(session.costProvenance)}
          >
            {formatCost(session.observedCostUsd)}
          </span>
        </header>
        {points.length > 0 ? (
          <CostChart points={points} start={start} end={end} />
        ) : (
          <p className="panel-note">
            No per-event cost was observed for this session yet.
          </p>
        )}
      </section>
      <section>
        <header className="panel-row">
          <h3>Usage</h3>
          <span className="panel-sub">Session total</span>
        </header>
        <dl className="usage-rows">
          <div>
            <dt>Input tokens</dt>
            <dd className="mono">{formatNumber(session.inputTokens)}</dd>
          </div>
          <div>
            <dt>Output tokens</dt>
            <dd className="mono">{formatNumber(session.outputTokens)}</dd>
          </div>
          <div>
            <dt>Cache read tokens</dt>
            <dd className="mono">{formatNumber(session.cacheReadTokens)}</dd>
          </div>
          <div>
            <dt>Cache write tokens</dt>
            <dd className="mono">{formatNumber(session.cacheWriteTokens)}</dd>
          </div>
          <div>
            <dt>Cost provenance</dt>
            <dd>{humanize(session.costProvenance)}</dd>
          </div>
        </dl>
      </section>
      {usage.data ? (
        <RunUsageSection usage={usage.data} />
      ) : usage.isError ? (
        <ErrorState error={usage.error} retry={() => void usage.refetch()} />
      ) : null}
    </aside>
  );
}

/** Whether a resolved link pinned its version or followed the latest one. */
function VersionMode({ followsLatest }: { readonly followsLatest: boolean }) {
  return (
    <span
      className={`usage-state${followsLatest ? " usage-state--latest" : ""}`}
      title={
        followsLatest
          ? "Follows the latest published version: this one was the latest when the session started."
          : "Pinned to this exact version."
      }
    >
      {followsLatest ? "Latest" : "Pinned"}
    </span>
  );
}

/**
 * What the session tree runs: its agent version and every delegate it can
 * reach, with the exact Skill and delegate versions fixed when it started.
 * Sessions from before OAO recorded this carry no resolution and show nothing.
 */
function ResolvedVersions({ session }: { readonly session: SessionDetail }) {
  const api = useApi();
  const resolution = session.resolvedVersions;
  const needsNames =
    resolution?.agentVersions.some(
      (entry) => entry.agentId !== session.agentId,
    ) ?? false;
  const agents = useQuery({
    queryKey: ["agents", "delegate-roster"],
    queryFn: () =>
      listAllPages((page) =>
        api.listAgents({ page, pageSize: Number.POSITIVE_INFINITY }),
      ),
    enabled: needsNames,
  });
  if (!resolution) return null;
  // A deleted agent leaves the roster; its delegate key still names it.
  const keys = new Map(
    resolution.agentVersions.flatMap((entry) =>
      entry.delegates.map((delegate) => [delegate.agentId, delegate.key]),
    ),
  );
  const agentName = (agentId: string): string =>
    agentId === session.agentId
      ? session.agentName
      : (agents.data?.find((agent) => agent.id === agentId)?.name ??
        keys.get(agentId) ??
        shortId(agentId));
  return (
    <section aria-label="Resolved versions">
      <header className="panel-row">
        <h3>Versions</h3>
        <span
          className="panel-sub"
          title={`Resolved ${formatDate(resolution.resolvedAt)}`}
        >
          Fixed at session start
        </span>
      </header>
      <div className="resolved-versions">
        {resolution.agentVersions.map((entry) => {
          const name = agentName(entry.agentId);
          return (
            <div className="resolved-agent" key={entry.agentVersionId}>
              <p className="resolved-agent-name">
                <Bot size={13} aria-hidden="true" />
                <Link to={`/agents/${entry.agentId}`}>{name}</Link>
                <span className="mono">v{entry.version}</span>
              </p>
              {entry.skills.length + entry.delegates.length === 0 ? (
                <p className="panel-note">No Skills or delegates.</p>
              ) : (
                <ul
                  className="usage-list"
                  aria-label={`${name} v${entry.version} Skills and delegates`}
                >
                  {entry.skills.map((skill) => (
                    <li key={`skill:${skill.skillVersionId}`}>
                      <BookOpen size={15} aria-hidden="true" />
                      <span className="usage-name">
                        <strong>
                          <Link to={`/skills/${skill.skillId}`}>
                            {skill.name}
                          </Link>
                        </strong>
                        <span>Skill · v{skill.version}</span>
                      </span>
                      <VersionMode followsLatest={skill.followsLatest} />
                    </li>
                  ))}
                  {entry.delegates.map((delegate) => (
                    <li key={`delegate:${delegate.key}`}>
                      <GitBranch size={15} aria-hidden="true" />
                      <span className="usage-name">
                        <strong>{delegate.key}</strong>
                        <span>
                          Delegate → {agentName(delegate.agentId)} · v
                          {delegate.version}
                        </span>
                      </span>
                      <VersionMode followsLatest={delegate.followsLatest} />
                    </li>
                  ))}
                </ul>
              )}
            </div>
          );
        })}
      </div>
    </section>
  );
}

/**
 * Renders the whole thread as Markdown.
 *
 * Exports the conversation the transcript shows — messages and the work behind
 * them — and not the platform telemetry, so a pasted thread reads the way the
 * screen does. It ignores the filter on purpose: this is the whole thread.
 */
function threadMarkdown(session: SessionDetail): string {
  const lines = [
    `# ${session.title}`,
    "",
    `- Session: \`${session.id}\``,
    `- Agent: ${session.agentName} (v${session.agentVersion})`,
    `- Status: ${humanize(session.status)}`,
    `- Created: ${formatDate(session.createdAt)}`,
    `- Last activity: ${formatDate(session.lastActivityAt)}`,
    `- Usage: ${formatNumber(session.inputTokens)} in / ${formatNumber(session.outputTokens)} out / ${formatNumber(session.cacheReadTokens)} cache read / ${formatNumber(session.cacheWriteTokens)} cache write`,
    `- Cost: ${formatCost(session.observedCostUsd)} (${humanize(session.costProvenance)})`,
    "",
  ];
  for (const event of session.events) {
    const type = blockType(event);
    if (type === "runtime") continue;
    if (type === "message") {
      const who = event.kind === "user" ? "You" : session.agentName;
      lines.push(
        `## ${who} — ${formatTimestamp(event.createdAt)}`,
        "",
        event.summary,
        "",
      );
      continue;
    }
    const duration =
      event.durationMs === null
        ? ""
        : ` (${formatCompactDuration(event.durationMs)})`;
    const failed = event.status === "error" ? " — FAILED" : "";
    lines.push(
      `> **${event.title}**${duration}${failed}`,
      `> ${event.summary}`,
    );
    for (const [key, value] of Object.entries(event.payload?.rendered ?? {}))
      lines.push(`> - ${payloadLabel(key)}: ${payloadValue(value)}`);
    lines.push("");
  }
  return lines.join("\n");
}

/** Copy or download the whole thread as Markdown. */
function ThreadActions({ session }: { readonly session: SessionDetail }) {
  const notify = useToast();
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(threadMarkdown(session));
      notify("Thread copied as Markdown.");
    } catch {
      // Clipboard access is refused on insecure origins and by some policies.
      notify("Could not reach the clipboard. Use Download instead.");
    }
  };
  const download = () => {
    const blob = new Blob([threadMarkdown(session)], {
      type: "text/markdown;charset=utf-8",
    });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `session-${session.id}.md`;
    link.click();
    URL.revokeObjectURL(url);
    notify("Thread downloaded.");
  };
  return (
    <div className="thread-actions">
      <IconButton label="Copy thread as Markdown" onClick={() => void copy()}>
        <Copy size={15} aria-hidden="true" />
      </IconButton>
      <IconButton label="Download thread as Markdown" onClick={download}>
        <Download size={15} aria-hidden="true" />
      </IconButton>
    </div>
  );
}

type MinimapActor =
  "user" | "agent" | "reasoning" | "tool" | "error" | "approval" | "retry";

interface MinimapSegment {
  readonly kind: "event" | "idle";
  readonly key: string;
  readonly id?: string;
  readonly actor?: MinimapActor;
  readonly chip: string;
  readonly snippet: string;
  readonly durationMs: number;
  readonly offsetMs: number;
  readonly weight: number;
  readonly parallel?: {
    readonly groupId: string;
    readonly count: number;
    readonly index: number;
  };
}

interface MinimapParallelStack {
  readonly kind: "parallel";
  readonly key: string;
  readonly weight: number;
  readonly segments: readonly MinimapSegment[];
}

type MinimapItem = MinimapSegment | MinimapParallelStack;

const IDLE_MIN_MS = 3000;

function minimapActor(event: TimelineEvent): {
  readonly actor: MinimapActor;
  readonly chip: string;
} {
  if (event.status === "error" || event.kind === "error")
    return { actor: "error", chip: "Error" };
  if (event.kind === "user") return { actor: "user", chip: "User" };
  if (event.kind === "reasoning")
    return { actor: "reasoning", chip: "Reasoning" };
  if (event.kind === "assistant") return { actor: "agent", chip: "Agent" };
  if (event.kind === "approval") return { actor: "approval", chip: "Approval" };
  if (event.kind === "retry" || event.kind === "recovery")
    return { actor: "retry", chip: "Retry" };
  return { actor: "tool", chip: "Tool" };
}

/** Elapsed offset from session start, `0:00:36` style. */
function offsetLabel(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const sec = seconds % 60;
  return `${h}:${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")}`;
}

function snippetOf(event: TimelineEvent): string {
  const text =
    event.kind === "user" || event.kind === "assistant"
      ? event.summary
      : event.title;
  return text.length > 44 ? `${text.slice(0, 42)}…` : text;
}

/**
 * Lays the thread out as a contiguous strip of states: user messages, agent
 * work, and tool runs, with waiting time as striped idle segments. Every
 * moment of the session belongs to a block — the bar has no dead track.
 *
 * An agent reply with no recorded duration is credited the whole gap since the
 * previous event: that gap IS how long the agent took to answer. Square-root
 * weights keep one long wait from crushing the working blocks into slivers.
 */
function minimapSegments(
  events: readonly TimelineEvent[],
): readonly MinimapSegment[] {
  const clamp = (value: number, min: number, max: number) =>
    Math.min(Math.max(value, min), max);
  const visible = events.filter((event) => blockType(event) !== "runtime");
  const segments: MinimapSegment[] = [];
  let sessionStart: number | null = null;
  let previousEnd: number | null = null;
  for (const event of visible) {
    const at = Date.parse(event.createdAt);
    if (!Number.isFinite(at)) continue;
    sessionStart ??= at;
    previousEnd ??= at;
    const gap = Math.max(0, at - previousEnd);
    const isAgentReply =
      blockType(event) === "message" && event.kind === "assistant";
    if (!isAgentReply && gap > IDLE_MIN_MS) {
      segments.push({
        kind: "idle",
        key: `idle-${event.id}`,
        chip: "Idle",
        snippet: "Waiting",
        durationMs: gap,
        offsetMs: previousEnd - sessionStart,
        weight: clamp(Math.sqrt(gap), 30, 90),
      });
      previousEnd = at;
    }
    const own = event.durationMs ?? 0;
    const duration = isAgentReply ? Math.max(own, gap) : own;
    const segmentStart = isAgentReply ? at - Math.max(gap - own, 0) : at;
    segments.push({
      kind: "event",
      key: event.id,
      id: event.id,
      ...minimapActor(event),
      snippet: snippetOf(event),
      durationMs: duration,
      offsetMs: segmentStart - sessionStart,
      weight: clamp(Math.sqrt(Math.max(duration, 500)), 26, 140),
      ...(event.harness?.parallel ? { parallel: event.harness.parallel } : {}),
    });
    previousEnd = Math.max(previousEnd, at + own, at);
  }
  return segments;
}

/**
 * Parallel Harness Operations occupy one elapsed-time slot. Their individual
 * buttons remain clickable, but stack vertically instead of implying that one
 * operation started after the other.
 */
function minimapItems(
  segments: readonly MinimapSegment[],
): readonly MinimapItem[] {
  const parallelGroups = new Map<string, MinimapSegment[]>();
  for (const segment of segments) {
    const groupId = segment.parallel?.groupId;
    if (!groupId) continue;
    const group = parallelGroups.get(groupId) ?? [];
    group.push(segment);
    parallelGroups.set(groupId, group);
  }

  const renderedGroups = new Set<string>();
  return segments.flatMap((segment): readonly MinimapItem[] => {
    const groupId = segment.parallel?.groupId;
    if (!groupId || renderedGroups.has(groupId))
      return groupId ? [] : [segment];
    renderedGroups.add(groupId);
    const group = [...(parallelGroups.get(groupId) ?? [])].sort(
      (left, right) =>
        (left.parallel?.index ?? 0) - (right.parallel?.index ?? 0),
    );
    if (group.length < 2) return [segment];
    return [
      {
        kind: "parallel",
        key: groupId,
        weight: Math.max(...group.map((item) => item.weight)),
        segments: group,
      },
    ];
  });
}

function parallelSegmentWidth(
  segment: MinimapSegment,
  group: readonly MinimapSegment[],
): string {
  const longestDuration = Math.max(0, ...group.map((item) => item.durationMs));
  if (longestDuration === 0) return "100%";
  return `${Math.max(16, (segment.durationMs / longestDuration) * 100)}%`;
}

/**
 * Clickable overview of the thread. Hovering a block names the state and how
 * long it lasted; clicking an event block jumps the transcript to it.
 */
function SessionMinimap({
  events,
  highlightId,
  onJump,
}: {
  readonly events: readonly TimelineEvent[];
  readonly highlightId?: string | null;
  readonly onJump: (id: string) => void;
}) {
  const segments = useMemo(() => minimapSegments(events), [events]);
  const items = useMemo(() => minimapItems(segments), [segments]);
  const totalDurationMs = useMemo(
    () =>
      segments.reduce(
        (total, segment) =>
          Math.max(total, segment.offsetMs + segment.durationMs),
        0,
      ),
    [segments],
  );
  const elapsedTicks = useMemo(() => {
    const ratios = totalDurationMs > 0 ? [0, 0.25, 0.5, 0.75, 1] : [0];
    return ratios.map((ratio) => ({
      ratio,
      label: `${Math.round((totalDurationMs * ratio) / 100) / 10}s`,
    }));
  }, [totalDurationMs]);
  const wrap = useRef<HTMLDivElement>(null);
  const [tip, setTip] = useState<{
    readonly segment: MinimapSegment;
    readonly left: number;
    /** Direct minimap hover outranks the echo of a transcript hover. */
    readonly source: "minimap" | "transcript";
  } | null>(null);
  const tipFor = (
    segment: MinimapSegment,
    target: HTMLElement,
    source: "minimap" | "transcript",
  ) => {
    const width = wrap.current?.clientWidth ?? 0;
    const wrapBounds = wrap.current?.getBoundingClientRect();
    const targetBounds = target.getBoundingClientRect();
    const center = wrapBounds
      ? targetBounds.left - wrapBounds.left + targetBounds.width / 2
      : target.offsetLeft + target.offsetWidth / 2;
    return { segment, left: clampTip(center, width), source };
  };
  const showTip = (segment: MinimapSegment, target: HTMLElement) =>
    setTip(tipFor(segment, target, "minimap"));
  // Hovering a message in the transcript names its block on the timeline too,
  // so the eye does not have to travel up and hunt for the highlighted cell.
  useEffect(() => {
    if (!highlightId) {
      setTip((current) => (current?.source === "transcript" ? null : current));
      return;
    }
    const segment = segments.find((entry) => entry.id === highlightId);
    const target = Array.from(
      wrap.current?.querySelectorAll<HTMLElement>("[data-event-id]") ?? [],
    ).find((element) => element.dataset.eventId === highlightId);
    if (!segment || !target) return;
    setTip((current) =>
      current?.source === "minimap"
        ? current
        : tipFor(segment, target, "transcript"),
    );
  }, [highlightId, segments]);
  const tipMeta = (segment: MinimapSegment) =>
    [
      segment.durationMs >= 100
        ? formatCompactDuration(segment.durationMs)
        : null,
      offsetLabel(segment.offsetMs),
    ]
      .filter(Boolean)
      .join(" · ");
  return (
    <div className="minimap-wrap" ref={wrap} onMouseLeave={() => setTip(null)}>
      {tip ? (
        <div
          className="minimap-tip"
          style={{ left: `${tip.left}px` }}
          aria-hidden="true"
        >
          <span
            className={`minimap-chip minimap-chip--${tip.segment.actor ?? "idle"}`}
          >
            {tip.segment.chip}
          </span>
          <span className="minimap-tip-text">{tip.segment.snippet}</span>
          <span className="minimap-tip-meta">{tipMeta(tip.segment)}</span>
        </div>
      ) : null}
      <div
        className="minimap-axis"
        role="group"
        aria-label={`Elapsed timeline from 0 seconds to ${Math.round(totalDurationMs / 100) / 10} seconds`}
      >
        {elapsedTicks.map((tick, index) => (
          <span
            key={tick.ratio}
            className={`minimap-axis-tick${index === 0 ? " minimap-axis-tick--start" : index === elapsedTicks.length - 1 ? " minimap-axis-tick--end" : ""}`}
            style={{ left: `${tick.ratio * 100}%` }}
          >
            <span className="minimap-axis-label">{tick.label}</span>
          </span>
        ))}
      </div>
      <div
        className="session-minimap"
        role="group"
        aria-label="Session timeline"
      >
        {items.map((item) =>
          item.kind === "parallel" ? (
            <div
              key={item.key}
              className="minimap-stack minimap-stack--parallel"
              role="group"
              aria-label={`${item.segments.length} parallel Harness Operations`}
              style={{
                flexGrow: item.weight,
                gridTemplateRows: `repeat(${item.segments.length}, minmax(3px, 1fr))`,
              }}
            >
              {item.segments.map((segment) => (
                <button
                  key={segment.key}
                  type="button"
                  className={`minimap-seg minimap-seg--${segment.actor} minimap-seg--parallel-harness${segment.id === highlightId ? " minimap-seg--hot" : ""}`}
                  data-event-id={segment.id}
                  style={{
                    width: parallelSegmentWidth(segment, item.segments),
                  }}
                  aria-label={`Jump to ${segment.chip}: ${segment.snippet}`}
                  onMouseEnter={(event) =>
                    showTip(segment, event.currentTarget)
                  }
                  onFocus={(event) => showTip(segment, event.currentTarget)}
                  onBlur={() => setTip(null)}
                  onClick={() => onJump(segment.id!)}
                />
              ))}
            </div>
          ) : item.kind === "idle" ? (
            <span
              key={item.key}
              role="img"
              className="minimap-seg minimap-seg--idle"
              style={{ flexGrow: item.weight }}
              aria-label={`Idle for ${formatCompactDuration(item.durationMs)}`}
              onMouseEnter={(event) => showTip(item, event.currentTarget)}
            />
          ) : (
            <button
              key={item.key}
              type="button"
              className={`minimap-seg minimap-seg--${item.actor}${item.id === highlightId ? " minimap-seg--hot" : ""}`}
              data-event-id={item.id}
              style={{ flexGrow: item.weight }}
              aria-label={`Jump to ${item.chip}: ${item.snippet}`}
              onMouseEnter={(event) => showTip(item, event.currentTarget)}
              onFocus={(event) => showTip(item, event.currentTarget)}
              onBlur={() => setTip(null)}
              onClick={() => onJump(item.id!)}
            />
          ),
        )}
      </div>
    </div>
  );
}

/** Keeps the floating tooltip's center inside the strip. */
function clampTip(center: number, width: number): number {
  const margin = 110;
  if (width <= margin * 2) return width / 2;
  return Math.min(Math.max(center, margin), width - margin);
}

function EventIcon({ kind }: { readonly kind: TimelineKind }) {
  if (kind === "tool") return <Wrench size={13} />;
  if (kind === "reasoning") return <Sparkles size={13} />;
  if (kind === "error") return <Ban size={13} />;
  if (kind === "retry" || kind === "recovery") return <RotateCcw size={13} />;
  if (kind === "approval") return <ShieldQuestion size={13} />;
  if (kind === "assistant") return <TerminalSquare size={13} />;
  if (kind === "user") return <User size={13} />;
  return <Clock3 size={13} />;
}

const MESSAGE_KINDS = new Set<TimelineKind>(["user", "assistant"]);

type BlockType = "message" | "activity" | "runtime";

/**
 * Where an event belongs in the transcript.
 *
 * Fixtures and older read models omit `source`, so plain conversation kinds
 * still read as messages. A failed runtime event is promoted to activity: a
 * failure must never be filtered out of the story of the turn.
 */
function blockType(event: TimelineEvent): BlockType {
  const source =
    event.source ?? (MESSAGE_KINDS.has(event.kind) ? "message" : "activity");
  if (source === "message")
    return MESSAGE_KINDS.has(event.kind) ? "message" : "activity";
  if (source === "runtime" && event.status === "error") return "activity";
  return source;
}

interface TranscriptBlock {
  readonly key: string;
  readonly type: BlockType;
  readonly event: TimelineEvent;
}

interface Turn {
  readonly key: string;
  readonly prompt: TimelineEvent | null;
  readonly blocks: readonly TranscriptBlock[];
}

/** Splits the flat event stream into one turn per durable user message. */
function buildTurns(events: readonly TimelineEvent[]): readonly Turn[] {
  const turns: {
    key: string;
    prompt: TimelineEvent | null;
    events: TimelineEvent[];
  }[] = [];
  for (const event of events) {
    if (blockType(event) === "message" && event.kind === "user") {
      turns.push({ key: event.id, prompt: event, events: [] });
      continue;
    }
    const current = turns.at(-1);
    if (current) current.events.push(event);
    else turns.push({ key: `turn:${event.id}`, prompt: null, events: [event] });
  }
  return turns.map((turn) => ({
    key: turn.key,
    prompt: turn.prompt,
    blocks: groupBlocks(turn.events),
  }));
}

/** Telemetry is dropped before the transcript, so a turn is a flat block list. */
function groupBlocks(events: readonly TimelineEvent[]): TranscriptBlock[] {
  return events
    .filter((event) => blockType(event) !== "runtime")
    .map((event) => ({ key: event.id, type: blockType(event), event }));
}

function Transcript({
  events,
  agentName,
  flashId,
  onHoverEvent,
}: {
  readonly events: readonly TimelineEvent[];
  readonly agentName: string;
  readonly flashId: string;
  readonly onHoverEvent: (id: string | null) => void;
}) {
  const turns = useMemo(() => buildTurns(events), [events]);
  return (
    <ol
      className="conversation"
      onMouseOver={(event) => {
        const block = (event.target as HTMLElement).closest('[id^="event-"]');
        onHoverEvent(block ? block.id.slice("event-".length) : null);
      }}
      onMouseLeave={() => onHoverEvent(null)}
    >
      {turns.map((turn) => (
        <li key={turn.key} className="turn">
          {turn.prompt ? (
            <UserMessage
              event={turn.prompt}
              flashed={turn.prompt.id === flashId}
            />
          ) : null}
          {turn.blocks.length > 0 ? (
            <div className="turn-response">
              {turn.blocks.map((block) =>
                block.type === "message" ? (
                  <AssistantMessage
                    key={block.key}
                    event={block.event}
                    agentName={agentName}
                    flashed={block.event.id === flashId}
                  />
                ) : (
                  <ActivityRow
                    key={block.key}
                    event={block.event}
                    flashed={block.event.id === flashId}
                  />
                ),
              )}
            </div>
          ) : null}
        </li>
      ))}
    </ol>
  );
}

function EventTimestamp({
  value,
  className = "activity-time",
}: {
  readonly value: string;
  readonly className?: string;
}) {
  return (
    <time
      className={className}
      dateTime={value}
      title={`${formatTimestamp(value)} · ${new Date(value).toISOString()} (UTC)`}
    >
      {formatTime(value)}
    </time>
  );
}

function UserMessage({
  event,
  flashed,
}: {
  readonly event: TimelineEvent;
  readonly flashed: boolean;
}) {
  return (
    <article
      id={`event-${event.id}`}
      className={`msg msg--user${flashed ? " is-flashed" : ""}`}
    >
      <header className="msg-head">
        <span className="msg-avatar msg-avatar--user" aria-hidden="true">
          <User size={13} />
        </span>
        <span className="msg-author">You</span>
        <EventTimestamp value={event.createdAt} className="msg-time" />
      </header>
      <MarkdownContent>{event.summary}</MarkdownContent>
      {event.files?.length ? (
        <ul className="message-files" aria-label="Attached files">
          {event.files.map((file) => (
            <li key={file.id}>
              <FileText size={14} aria-hidden="true" />
              <span>{file.name}</span>
              <small>
                {file.contentType} · {formatFileSize(file.sizeBytes)}
              </small>
            </li>
          ))}
        </ul>
      ) : null}
    </article>
  );
}

function AssistantMessage({
  event,
  agentName,
  flashed,
}: {
  readonly event: TimelineEvent;
  readonly agentName: string;
  readonly flashed: boolean;
}) {
  const meta = [
    event.durationMs === null ? null : formatCompactDuration(event.durationMs),
    event.tokens
      ? `${formatNumber(event.tokens.input)} in / ${formatNumber(event.tokens.output)} out`
      : null,
    event.costUsd ? formatCost(event.costUsd) : null,
  ].filter(Boolean);
  return (
    <article
      id={`event-${event.id}`}
      className={`msg msg--assistant${flashed ? " is-flashed" : ""}`}
    >
      <header className="msg-head">
        <span className="msg-avatar msg-avatar--assistant" aria-hidden="true">
          <Sparkles size={13} />
        </span>
        <span className="msg-author">{agentName}</span>
        <EventTimestamp value={event.createdAt} className="msg-time" />
      </header>
      <MarkdownContent>{event.summary}</MarkdownContent>
      {meta.length > 0 ? (
        <footer className="msg-meta">{meta.join(" · ")}</footer>
      ) : null}
    </article>
  );
}

/** One-line record of work the agent did, expanding in place to its metadata. */
function ActivityRow({
  event,
  flashed = false,
}: {
  readonly event: TimelineEvent;
  readonly flashed?: boolean;
}) {
  const [open, setOpen] = useState(false);
  if (event.harness)
    return (
      <HarnessActivity
        event={event}
        flashed={flashed}
        open={open}
        onOpen={() => setOpen(true)}
        onClose={() => setOpen(false)}
      />
    );
  if (event.kind === "reasoning")
    return (
      <ReasoningActivity
        event={event}
        flashed={flashed}
        open={open}
        onToggle={() => setOpen(!open)}
      />
    );
  if (event.kind === "tool")
    return (
      <ToolActivity
        event={event}
        flashed={flashed}
        open={open}
        onToggle={() => setOpen(!open)}
      />
    );
  const compactSandboxCommand =
    event.id.startsWith("debug:sandboxCommands:") && !event.payload;
  if (compactSandboxCommand)
    return (
      <div
        id={`event-${event.id}`}
        className={`activity activity--${event.status}${flashed ? " is-flashed" : ""}`}
      >
        <div className="activity-row activity-row--compact">
          <span className="activity-icon" aria-hidden="true">
            <EventIcon kind={event.kind} />
          </span>
          <span className="activity-name">{event.title}</span>
          <span className="activity-summary">
            {event.summary === event.title ? "" : event.summary}
          </span>
          {event.status === "error" ? (
            <span className="activity-flag activity-flag--error">Error</span>
          ) : event.status === "pending" ? (
            <span className="activity-flag activity-flag--pending">
              Pending
            </span>
          ) : null}
          <EventTimestamp value={event.createdAt} />
          <span className="activity-duration">
            {formatCompactDuration(event.durationMs)}
          </span>
        </div>
      </div>
    );
  const detailId = `detail-${event.id}`;
  return (
    <div
      id={`event-${event.id}`}
      className={`activity activity--${event.status}${flashed ? " is-flashed" : ""}`}
    >
      <button
        type="button"
        className="activity-row"
        aria-expanded={open}
        aria-controls={detailId}
        onClick={() => setOpen(!open)}
      >
        <ChevronRight className="caret" size={13} aria-hidden="true" />
        <span className="activity-icon" aria-hidden="true">
          <EventIcon kind={event.kind} />
        </span>
        <span className="activity-name">{event.title}</span>
        <span className="activity-summary" />
        {event.status === "error" ? (
          <span className="activity-flag activity-flag--error">Error</span>
        ) : event.status === "pending" ? (
          <span className="activity-flag activity-flag--pending">Pending</span>
        ) : null}
        <EventTimestamp value={event.createdAt} />
        <span className="activity-duration">
          {formatCompactDuration(event.durationMs)}
        </span>
      </button>
      <div id={detailId} hidden={!open} className="activity-detail">
        {open ? <EventDetail event={event} /> : null}
      </div>
    </div>
  );
}

/** One invocation stays one row; its bounded scratch-loop detail opens in a modal. */
function HarnessActivity({
  event,
  flashed,
  open,
  onOpen,
  onClose,
}: {
  readonly event: TimelineEvent;
  readonly flashed: boolean;
  readonly open: boolean;
  readonly onOpen: () => void;
  readonly onClose: () => void;
}) {
  const harness = event.harness!;
  const statusLabel =
    event.status === "success"
      ? "Completed"
      : event.status === "error"
        ? "Failed"
        : event.status === "pending"
          ? "Running"
          : humanize(harness.phase);
  const parallelPosition = harness.parallel
    ? harness.parallel.index === 0
      ? "first"
      : harness.parallel.index === harness.parallel.count - 1
        ? "last"
        : "middle"
    : null;
  return (
    <article
      id={`event-${event.id}`}
      className={`activity activity--harness activity--${event.status}${parallelPosition ? ` activity--harness-parallel activity--harness-parallel-${parallelPosition}` : ""}${flashed ? " is-flashed" : ""}`}
    >
      <button
        type="button"
        className="activity-row activity-row--harness"
        aria-haspopup="dialog"
        onClick={onOpen}
      >
        <ChevronRight className="caret" size={13} aria-hidden="true" />
        <span className="activity-icon" aria-hidden="true">
          <Layers size={13} />
        </span>
        <span className="activity-name">{event.title}</span>
        <span className="activity-summary">{event.summary}</span>
        {harness.parallel ? (
          <span className="activity-parallel-badge">
            {formatNumber(harness.parallel.count)} parallel
          </span>
        ) : null}
        {event.status === "error" ? (
          <span className="activity-flag activity-flag--error">Failed</span>
        ) : event.status === "pending" ? (
          <span className="activity-flag activity-flag--pending">Running</span>
        ) : null}
        <EventTimestamp value={event.createdAt} />
        <span className="activity-duration">
          {formatCompactDuration(event.durationMs)}
        </span>
      </button>
      {open ? (
        <Dialog
          title={event.title}
          description="Temporary scratch conversation using the parent Agent's model, tools, Skills, and live sandbox."
          wide
          onClose={onClose}
          footer={<Button onClick={onClose}>Close</Button>}
        >
          <dl className="detail-facts harness-facts">
            <div>
              <dt>Status</dt>
              <dd>{statusLabel}</dd>
            </div>
            <div>
              <dt>Duration</dt>
              <dd className="mono">{formatDuration(event.durationMs)}</dd>
            </div>
            <div>
              <dt>Model turns</dt>
              <dd className="mono">{formatNumber(harness.modelTurns)}</dd>
            </div>
            <div>
              <dt>Tool steps</dt>
              <dd className="mono">{formatNumber(harness.toolSteps)}</dd>
            </div>
            {harness.parallel ? (
              <div>
                <dt>Parallel batch</dt>
                <dd className="mono">
                  {formatNumber(harness.parallel.index + 1)} of{" "}
                  {formatNumber(harness.parallel.count)}
                </dd>
              </div>
            ) : null}
            <div>
              <dt>Started</dt>
              <dd>{formatTimestamp(harness.startedAt)}</dd>
            </div>
            <div>
              <dt>Completed</dt>
              <dd>
                {harness.completedAt
                  ? formatTimestamp(harness.completedAt)
                  : "Still running"}
              </dd>
            </div>
            {harness.taskCharacters !== undefined ? (
              <div>
                <dt>Task size</dt>
                <dd className="mono">
                  {formatNumber(harness.taskCharacters)} characters
                </dd>
              </div>
            ) : null}
            {harness.timeoutMs !== undefined ? (
              <div>
                <dt>Timeout</dt>
                <dd className="mono">{formatDuration(harness.timeoutMs)}</dd>
              </div>
            ) : null}
            {harness.resultValidated !== undefined ? (
              <div>
                <dt>Result validated</dt>
                <dd>{harness.resultValidated ? "Yes" : "No"}</dd>
              </div>
            ) : null}
            {harness.toolCallId ? (
              <div>
                <dt>Tool call</dt>
                <dd className="mono">{shortId(harness.toolCallId)}</dd>
              </div>
            ) : null}
          </dl>

          <section
            className="harness-steps"
            aria-labelledby={`steps-${event.id}`}
          >
            <header>
              <div>
                <h3 id={`steps-${event.id}`}>Internal activity</h3>
                <p>
                  Sequential model and tool turns attributed to this invocation.
                </p>
              </div>
              <span className="mono">
                {formatNumber(harness.steps.length)} steps
              </span>
            </header>
            {harness.steps.length > 0 ? (
              <ol aria-label={`Internal activity for ${harness.operationKey}`}>
                {harness.steps.map((step) => (
                  <li
                    key={step.id}
                    className={`harness-step harness-step--${step.status}`}
                  >
                    <span className="activity-icon" aria-hidden="true">
                      <EventIcon kind={step.kind} />
                    </span>
                    <div>
                      <strong>{step.title}</strong>
                      <p>{step.summary}</p>
                    </div>
                    <small>
                      <EventTimestamp
                        value={step.createdAt}
                        className="step-time"
                      />
                      {" · "}
                      {step.tokens
                        ? `${formatNumber(step.tokens.input)} in / ${formatNumber(step.tokens.output)} out · `
                        : ""}
                      {formatCompactDuration(step.durationMs)}
                    </small>
                  </li>
                ))}
              </ol>
            ) : (
              <p className="harness-empty">
                No attributable internal steps were recorded.
              </p>
            )}
          </section>

          {harness.attribution === "partial" ? (
            <p className="harness-notice harness-notice--warning">
              Some activity overlapped another parallel Harness Operation and
              remains in the parent timeline instead of being assigned
              speculatively.
            </p>
          ) : null}
          <p className="harness-notice">
            Detailed prompts, scratch messages, structured results, Skill
            contents, and document contents are not shown here.
          </p>
        </Dialog>
      ) : null}
    </article>
  );
}

/** Reasoning reads as transcript prose with only the facts useful to a user. */
function ReasoningActivity({
  event,
  flashed,
  open,
  onToggle,
}: {
  readonly event: TimelineEvent;
  readonly flashed: boolean;
  readonly open: boolean;
  readonly onToggle: () => void;
}) {
  const detailId = `detail-${event.id}`;
  return (
    <article
      id={`event-${event.id}`}
      className={`activity activity--reasoning activity--${event.status}${flashed ? " is-flashed" : ""}`}
    >
      <button
        type="button"
        className="activity-row"
        aria-expanded={open}
        aria-controls={detailId}
        onClick={onToggle}
      >
        <ChevronRight className="caret" size={13} aria-hidden="true" />
        <span className="activity-icon" aria-hidden="true">
          <EventIcon kind={event.kind} />
        </span>
        <span className="activity-name">{event.title}</span>
        <span className="activity-summary" />
        <EventTimestamp value={event.createdAt} />
        <span className="activity-duration">
          {formatCompactDuration(event.durationMs)}
        </span>
      </button>
      <div id={detailId} hidden={!open} className="reasoning-detail">
        {open ? (
          <>
            <p className="reasoning-copy">{event.summary}</p>
            <dl className="detail-facts reasoning-facts">
              <div>
                <dt>Type</dt>
                <dd>reasoning</dd>
              </div>
              <div>
                <dt>Timestamp</dt>
                <dd>{formatDate(event.createdAt)}</dd>
              </div>
              <div>
                <dt>Duration</dt>
                <dd className="mono">{formatDuration(event.durationMs)}</dd>
              </div>
              {event.tokens ? (
                <div>
                  <dt>Tokens</dt>
                  <dd className="mono">
                    {formatNumber(event.tokens.input)} in /{" "}
                    {formatNumber(event.tokens.output)} out
                  </dd>
                </div>
              ) : null}
            </dl>
          </>
        ) : null}
      </div>
    </article>
  );
}

/** Payload keys already rendered as dedicated blocks in the tool detail. */
const TOOL_DETAIL_KEYS = new Set(["arguments", "result", "exitCode"]);

/** Parse only JSON containers; JSON-looking primitives remain ordinary text. */
function parseJsonContainer(value: string): unknown | undefined {
  const trimmed = value.trim();
  const isContainer =
    (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
    (trimmed.startsWith("[") && trimmed.endsWith("]"));
  if (!isContainer) return undefined;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return parsed !== null && typeof parsed === "object" ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Decode JSON strings nested inside a public response without changing storage. */
function decodeToolResponse(value: unknown, depth = 0): unknown {
  if (depth >= 8) return value;
  if (typeof value === "string") {
    const parsed = parseJsonContainer(value);
    return parsed === undefined ? value : decodeToolResponse(parsed, depth + 1);
  }
  if (Array.isArray(value))
    return value.map((item) => decodeToolResponse(item, depth + 1));
  if (value !== null && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        key,
        decodeToolResponse(item, depth + 1),
      ]),
    );
  return value;
}

/** Connector adapters often wrap one JSON-string response in `{ result }`. */
function readableToolResponse(value: unknown): unknown {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    const entries = Object.entries(value);
    if (
      entries.length === 1 &&
      entries[0]?.[0] === "result" &&
      typeof entries[0][1] === "string"
    ) {
      const parsed = parseJsonContainer(entries[0][1]);
      if (parsed !== undefined) return decodeToolResponse(parsed);
    }
  }
  return decodeToolResponse(value);
}

/**
 * Tool use shows its input and outcome directly, without inspector tabs.
 *
 * Any tool event with a safe payload can be opened: caller tool calls show
 * their arguments and response as formatted JSON, and events that only carry
 * other metadata (Skill activations, sandbox reads) list that instead.
 */
function ToolActivity({
  event,
  flashed,
  open,
  onToggle,
}: {
  readonly event: TimelineEvent;
  readonly flashed: boolean;
  readonly open: boolean;
  readonly onToggle: () => void;
}) {
  const rendered = event.payload?.rendered;
  const facts = Object.entries(rendered ?? {}).filter(
    ([key]) => !TOOL_DETAIL_KEYS.has(key),
  );
  const hasTranscriptPayload =
    Boolean(rendered) &&
    (facts.length > 0 ||
      Object.keys(rendered ?? {}).some((key) => TOOL_DETAIL_KEYS.has(key)));
  return (
    <article
      id={`event-${event.id}`}
      className={`activity activity--tool activity--${event.status}${flashed ? " is-flashed" : ""}`}
    >
      {hasTranscriptPayload ? (
        <button
          type="button"
          className="activity-row"
          aria-expanded={open}
          aria-controls={`detail-${event.id}`}
          onClick={onToggle}
        >
          <ChevronRight className="caret" size={13} aria-hidden="true" />
          <span className="activity-icon" aria-hidden="true">
            <EventIcon kind={event.kind} />
          </span>
          <span className="activity-name">{event.title}</span>
          <span className="activity-summary" />
          {event.status === "error" ? (
            <span className="activity-flag activity-flag--error">Error</span>
          ) : event.status === "pending" ? (
            <span className="activity-flag activity-flag--pending">
              Pending
            </span>
          ) : null}
          <EventTimestamp value={event.createdAt} />
          <span className="activity-duration">
            {formatCompactDuration(event.durationMs)}
          </span>
        </button>
      ) : (
        <div className="activity-row activity-row--compact activity-row--static">
          <span className="activity-icon" aria-hidden="true">
            <EventIcon kind={event.kind} />
          </span>
          <span className="activity-name">{event.title}</span>
          <span className="activity-summary">
            {event.summary === event.title ? "" : event.summary}
          </span>
          {event.status === "error" ? (
            <span className="activity-flag activity-flag--error">Error</span>
          ) : event.status === "pending" ? (
            <span className="activity-flag activity-flag--pending">
              Pending
            </span>
          ) : null}
          <EventTimestamp value={event.createdAt} />
          <span className="activity-duration">
            {formatCompactDuration(event.durationMs)}
          </span>
        </div>
      )}
      {rendered && hasTranscriptPayload ? (
        <dl
          id={`detail-${event.id}`}
          hidden={!open}
          className="tool-transcript-detail"
        >
          {open ? (
            <>
              {"arguments" in rendered ? (
                <div>
                  <dt>Arguments</dt>
                  <dd>
                    <JsonBlock
                      value={rendered.arguments}
                      label={`Arguments for ${event.title}`}
                    />
                  </dd>
                </div>
              ) : null}
              {"result" in rendered ? (
                <div>
                  <dt>Response</dt>
                  <dd>
                    <JsonBlock
                      value={readableToolResponse(rendered.result)}
                      label={`Response from ${event.title}`}
                    />
                  </dd>
                </div>
              ) : null}
              {"exitCode" in rendered ? (
                <div>
                  <dt>Exit code</dt>
                  <dd>
                    <code>{payloadValue(rendered.exitCode)}</code>
                  </dd>
                </div>
              ) : null}
              {facts.map(([key, value]) => (
                <div key={key}>
                  <dt>{payloadLabel(key)}</dt>
                  <dd>
                    {value !== null && typeof value === "object" ? (
                      <JsonBlock value={value} />
                    ) : (
                      <code>{payloadValue(value)}</code>
                    )}
                  </dd>
                </div>
              ))}
            </>
          ) : null}
        </dl>
      ) : null}
    </article>
  );
}

/**
 * `timelineKind` falls back to `assistant` for anything it cannot classify, so
 * a runtime entry would otherwise claim to be a message. Report what the event
 * actually is in the transcript.
 */
function detailType(event: TimelineEvent): string {
  if (
    event.source &&
    event.source !== "message" &&
    MESSAGE_KINDS.has(event.kind)
  )
    return event.source;
  return humanize(event.kind);
}

/** Read-model payload keys are camelCase, which `humanize` alone leaves shouting. */
function payloadLabel(key: string): string {
  if (key === "finishReason") return "Finish reason";
  if (key === "providerFinishReason") return "Provider finish reason";
  if (key === "errorExplanation") return "Why this is an error";
  return humanize(key.replaceAll(/([a-z0-9])([A-Z])/gu, "$1 $2"));
}

/** Nested payload values are objects; `String(value)` would print [object Object]. */
function payloadValue(value: unknown): string {
  if (value === null || value === undefined) return "—";
  return typeof value === "object" ? JSON.stringify(value) : String(value);
}

/** Safe metadata for one event, shared by the transcript and the inspector. */
function EventDetail({ event }: { readonly event: TimelineEvent }) {
  const [view, setView] = useState<"rendered" | "raw">("rendered");
  const [reveal, setReveal] = useState(false);
  return (
    <>
      <p className="detail-summary">{event.summary}</p>
      <dl className="detail-facts">
        <div>
          <dt>Type</dt>
          <dd>{detailType(event)}</dd>
        </div>
        <div>
          <dt>Timestamp</dt>
          <dd>{formatDate(event.createdAt)}</dd>
        </div>
        <div>
          <dt>Duration</dt>
          <dd className="mono">{formatDuration(event.durationMs)}</dd>
        </div>
        {event.tokens ? (
          <div>
            <dt>Tokens</dt>
            <dd className="mono">
              {formatNumber(event.tokens.input)} in /{" "}
              {formatNumber(event.tokens.output)} out
            </dd>
          </div>
        ) : null}
        {event.costUsd ? (
          <div>
            <dt>Observed cost</dt>
            <dd className="mono">{formatCost(event.costUsd)}</dd>
          </div>
        ) : null}
      </dl>
      {event.payload ? (
        <>
          <div className="detail-tabs">
            <h4>Payload</h4>
            <Tabs
              label={`Payload view for ${event.title}`}
              variant="inline"
              value={view}
              onChange={setView}
              tabs={[
                { value: "rendered", label: "Rendered" },
                { value: "raw", label: "Raw" },
              ]}
            />
          </div>
          {view === "rendered" ? (
            <dl className="payload-list">
              {Object.entries(event.payload.rendered).map(([key, value]) => (
                <div key={key}>
                  <dt>{payloadLabel(key)}</dt>
                  <dd>
                    {value !== null && typeof value === "object" ? (
                      <JsonBlock value={value} />
                    ) : (
                      <code>{payloadValue(value)}</code>
                    )}
                  </dd>
                </div>
              ))}
            </dl>
          ) : event.payload.raw ? (
            <JsonBlock value={event.payload.raw} label="Raw payload" />
          ) : (
            <div className="redacted-panel">
              <SearchCode size={18} aria-hidden="true" />
              <strong>Raw payload redacted</strong>
              <p>
                {reveal
                  ? event.payload.redactionReason
                  : "Raw secrets and sensitive tool payloads are not present in this public read model."}
              </p>
              {event.payload.redactionReason ? (
                <Button size="sm" onClick={() => setReveal(!reveal)}>
                  {reveal ? "Hide policy detail" : "Reveal redaction detail"}
                </Button>
              ) : null}
            </div>
          )}
        </>
      ) : (
        <p className="detail-note">
          No additional payload is associated with this event.
        </p>
      )}
    </>
  );
}

/** Chat-style composer pinned under the conversation. */
function Composer({
  settled,
  status,
  hasPendingApproval,
  pending,
  error,
  steeringMessages,
  suggestion,
  onSubmit,
}: {
  readonly settled: boolean;
  readonly status: string;
  readonly hasPendingApproval: boolean;
  readonly pending: boolean;
  readonly error: Error | null;
  readonly steeringMessages?: readonly RunSteeringMessage[];
  /** The predicted next message, offered while the message box is empty. */
  readonly suggestion?: string;
  readonly onSubmit: (input: {
    readonly message: string;
    readonly files?: readonly RunFileUpload[];
    readonly mode?: RunSubmissionMode;
    readonly cancelPendingApprovals?: boolean;
  }) => void;
}) {
  const [encoding, setEncoding] = useState(false);
  const [fileError, setFileError] = useState("");
  const [attached, setAttached] = useState<readonly File[]>([]);
  const [deliveryMode, setDeliveryMode] = useState<
    "steer" | "queue" | "interrupt"
  >("steer");
  const [cancelPendingApprovals, setCancelPendingApprovals] = useState(false);
  // Narrow viewports scroll the document, so a pinned full composer would sit
  // on top of the transcript; start it minimized there and let people open it.
  const compact = useCompactViewport();
  const [collapsed, setCollapsed] = useState(compact);
  useEffect(() => setCollapsed(compact), [compact]);
  useEffect(() => {
    if (!hasPendingApproval) setCancelPendingApprovals(false);
  }, [hasPendingApproval]);
  const bodyId = useId();
  const pendingSteers = (steeringMessages ?? []).filter(
    (entry) => entry.state === "queued" || entry.state === "dispatched",
  );
  const activeHint =
    deliveryMode === "steer"
      ? "Steer injects this message into the running agent at its next turn boundary."
      : deliveryMode === "queue"
        ? "Queue appends a follow-up run that starts automatically once earlier runs settle."
        : "Interrupt cancels the active run and queues a high-priority replacement run.";
  const submitLabel = settled
    ? "Send"
    : deliveryMode === "steer"
      ? "Steer"
      : deliveryMode === "queue"
        ? "Queue"
        : "Interrupt";
  const placeholderText = settled
    ? (suggestion ?? "Send a message to the agent")
    : deliveryMode === "steer"
      ? "Steer the active run at its next turn boundary…"
      : deliveryMode === "queue"
        ? "Queue a follow-up message for after this run…"
        : "Interrupt the active run with a new instruction…";
  return (
    <form
      className={`composer${collapsed ? " composer--collapsed" : ""}`}
      onSubmit={(event: FormEvent<HTMLFormElement>) => {
        event.preventDefault();
        const form = event.currentTarget;
        const message = String(new FormData(form).get("message") ?? "").trim();
        setEncoding(true);
        setFileError("");
        void encodeRunFiles(attached)
          .then((files) => {
            if (!message && files.length === 0)
              throw new Error("Enter a message or attach at least one file.");
            onSubmit({
              message,
              ...(files.length ? { files } : {}),
              ...(!settled
                ? {
                    mode: deliveryMode,
                    ...(deliveryMode === "steer" &&
                    hasPendingApproval &&
                    cancelPendingApprovals
                      ? { cancelPendingApprovals: true }
                      : {}),
                  }
                : {}),
            });
            form.reset();
            setAttached([]);
            setCancelPendingApprovals(false);
          })
          .catch((caught: unknown) =>
            setFileError(
              caught instanceof Error
                ? caught.message
                : "Could not read files.",
            ),
          )
          .finally(() => setEncoding(false));
      }}
    >
      {collapsed ? (
        <button
          type="button"
          className="composer-expand"
          aria-expanded={false}
          aria-controls={bodyId}
          onClick={() => setCollapsed(false)}
        >
          <MessagesSquare size={14} aria-hidden="true" />
          <span>
            {settled
              ? "Send a message to the agent"
              : `Run is ${humanize(status)} — steer, queue, or interrupt`}
          </span>
          {attached.length > 0 ? (
            <span className="composer-expand-count">
              <Paperclip size={12} aria-hidden="true" />
              {attached.length}
            </span>
          ) : null}
          <ChevronUp size={14} aria-hidden="true" />
        </button>
      ) : null}
      <div id={bodyId} className="composer-body" hidden={collapsed}>
        {!settled ? (
          <div className="composer-live">
            <span className="composer-live-status">
              <Clock3 size={14} aria-hidden="true" />
              <span>Run is {humanize(status)}.</span>
            </span>
            <label className="composer-mode">
              <span>Delivery</span>
              <Select
                aria-label="Delivery mode"
                value={deliveryMode}
                onChange={(event) =>
                  setDeliveryMode(
                    event.target.value as "steer" | "queue" | "interrupt",
                  )
                }
              >
                <option value="steer">Steer active run</option>
                <option value="queue">Queue follow-up run</option>
                <option value="interrupt">Interrupt &amp; replace</option>
              </Select>
            </label>
          </div>
        ) : null}
        {!settled && deliveryMode === "steer" && hasPendingApproval ? (
          <label className="composer-approval-toggle">
            <input
              type="checkbox"
              checked={cancelPendingApprovals}
              onChange={(event) =>
                setCancelPendingApprovals(event.currentTarget.checked)
              }
            />
            <span>
              Deny pending approvals so this steering message runs immediately
            </span>
          </label>
        ) : null}
        {pendingSteers.length > 0 ? (
          <div
            className="composer-pending-steers"
            aria-label="Pending steering messages"
          >
            {pendingSteers.map((entry) => {
              const preview =
                entry.redactedContent.trim().length > 0
                  ? entry.redactedContent
                  : "Attached file(s)";
              return (
                <div key={entry.id} className="composer-pending-steer">
                  <Chip>{entry.state}</Chip>
                  <span className="composer-pending-steer-text">{preview}</span>
                  {entry.waitingOn ? (
                    <span className="composer-pending-steer-wait">
                      waiting on {humanize(entry.waitingOn)}
                    </span>
                  ) : null}
                </div>
              );
            })}
          </div>
        ) : null}
        <Field label="Message" labelHidden>
          <Textarea
            name="message"
            rows={3}
            placeholder={placeholderText}
            onKeyDown={(event: KeyboardEvent<HTMLTextAreaElement>) => {
              // Tab takes the suggestion into the empty box, where it can
              // still be edited; it is never sent on its own.
              if (
                settled &&
                event.key === "Tab" &&
                !event.shiftKey &&
                suggestion &&
                event.currentTarget.value === ""
              ) {
                event.preventDefault();
                event.currentTarget.value = suggestion;
                return;
              }
              if (
                event.key !== "Enter" ||
                !event.metaKey ||
                event.nativeEvent.isComposing ||
                pending ||
                encoding
              )
                return;
              event.preventDefault();
              event.currentTarget.form?.requestSubmit();
            }}
          />
        </Field>
        <Field
          label="Attach files"
          hint="Stored in the project's default object storage and copied unmodified into the session sandbox. The agent must inspect them with read or shell tools."
          hintIcon
        >
          <FileDropInput
            files={attached}
            onChange={setAttached}
            accept={RUN_FILE_ACCEPT}
          />
        </Field>
        {fileError ? <FormError>{fileError}</FormError> : null}
        {error ? <FormError>{error.message}</FormError> : null}
        <div className="composer-actions">
          <span className="composer-hint">
            <InfoHint
              text={
                settled
                  ? "A new message starts another durable run on this same thread."
                  : activeHint
              }
            />
            {settled && suggestion
              ? "Press Tab to use the suggestion, ⌘+Enter to send."
              : "Press ⌘+Enter to send."}
          </span>
          <span className="composer-buttons">
            <IconButton
              label="Minimize composer"
              title="Minimize composer"
              aria-expanded
              aria-controls={bodyId}
              onClick={() => setCollapsed(true)}
            >
              <ChevronDown size={15} aria-hidden="true" />
            </IconButton>
            <Button
              variant="primary"
              type="submit"
              loading={pending || encoding}
              icon={encoding ? <Paperclip size={14} /> : <Send size={14} />}
            >
              {pending || encoding ? "Sending…" : submitLabel}
            </Button>
          </span>
        </div>
      </div>
    </form>
  );
}

// Keep in sync with the `.page--fill` compact rules in app.css. Short
// viewports matter as much as narrow ones: a 1400×750 laptop window loses the
// transcript to the header and composer just like a tablet does.
const compactViewportQuery = "(max-width: 1024px), (max-height: 820px)";

/** True while the viewport is too narrow or too short for the full session chrome. */
function useCompactViewport(): boolean {
  const [compact, setCompact] = useState(
    () =>
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia(compactViewportQuery).matches,
  );
  useEffect(() => {
    if (typeof window.matchMedia !== "function") return;
    const query = window.matchMedia(compactViewportQuery);
    const update = () => setCompact(query.matches);
    update();
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  }, []);
  return compact;
}

function DebugTimeline({
  events,
  selectedId,
  onSelect,
}: {
  readonly events: readonly TimelineEvent[];
  readonly selectedId: string;
  readonly onSelect: (id: string) => void;
}) {
  const maxDuration = Math.max(
    ...events.map((event) => event.durationMs ?? 0),
    1,
  );
  return (
    <div className="debug-view">
      <div className="debug-legend">
        <span>
          <i className="legend-swatch bar--success" aria-hidden="true" />
          Success
        </span>
        <span>
          <i className="legend-swatch bar--pending" aria-hidden="true" />
          Pending
        </span>
        <span>
          <i className="legend-swatch bar--error" aria-hidden="true" />
          Error
        </span>
      </div>
      <ol className="waterfall">
        {events.map((event) => {
          const width =
            event.durationMs === null
              ? 8
              : Math.max(3, (event.durationMs / maxDuration) * 100);
          return (
            <li key={event.id}>
              <button
                type="button"
                id={`event-${event.id}`}
                className={selectedId === event.id ? "selected" : ""}
                onClick={() => onSelect(event.id)}
                aria-label={`Inspect ${event.title}`}
              >
                <span className="wf-name">
                  <EventIcon kind={event.kind} />
                  <strong>{event.title}</strong>
                </span>
                <span className="wf-track" aria-hidden="true">
                  <i
                    className={`bar bar--${event.status}`}
                    style={{ width: `${width}%` }}
                  />
                </span>
                <EventTimestamp value={event.createdAt} className="wf-time" />
                <span className="wf-ms">
                  {event.durationMs === null
                    ? "waiting"
                    : formatDuration(event.durationMs)}
                </span>
              </button>
            </li>
          );
        })}
      </ol>
    </div>
  );
}

function Inspector({ event }: { readonly event: TimelineEvent | null }) {
  if (!event)
    return (
      <aside className="inspector" aria-label="Event inspector">
        <EmptyState
          title="Nothing selected"
          description="Select an event to inspect its safe metadata."
        />
      </aside>
    );
  return (
    <aside className="inspector" aria-label="Event inspector">
      <header>
        <div>
          <span className="eyebrow">Event inspector</span>
          <h2>{event.title}</h2>
        </div>
        <StatusChip value={event.status} />
      </header>
      <EventDetail key={event.id} event={event} />
    </aside>
  );
}
