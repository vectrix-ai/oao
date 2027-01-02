import type {
  CompletionSummary,
  CompletionDetail,
  CompletionListOptions,
  Page,
  SentryStatus,
  SentryInput,
  SentryAuthorization,
  SentryExchange,
  SentryChoices,
  SentryTestResult,
} from "@oao/contracts";
import type {
  CostProvenance,
  ManagedAgentOaoTools,
  ModelCatalogEntry,
  ModelGenerationSettings,
  ModelPreset,
  ModelPresetLimits,
  ModelPresetPrice,
  ModelPriceRates,
  ModelRoutingPolicy,
  OpenRouterApiFormat,
  OpenRouterModelGenerationSettings,
  ProjectModelProvider,
  ProjectUsageBucket,
  ProjectUsageDashboard,
  ProjectUsageDashboardAgentRow,
  ProjectUsageDashboardCacheTtlRow,
  ProjectUsageDashboardModelRow,
  ProjectUsageDashboardSeriesPoint,
  PromptCacheTtl,
  PromptCacheTtlBucket,
  ProjectSandboxProvider,
  ProjectStorageProvider,
  SandboxSnapshotEntry,
  EventStreamFrom,
  ProductEvent,
  RunState,
  RunSteeringMessage,
  RunSubmissionMode,
  SessionUsage,
  ToolOwner,
  ToolStage,
  McpServer,
  McpCredential,
  McpCredentialPolicy,
  McpToolset,
  ManagedHarnessOperation,
  CreateMcpServerInput,
  DiscoverMcpServerInput,
  McpServerUsage,
  RemoveMcpServerResult,
  DiscoverMcpAuthorizationInput,
  McpAuthorizationDiscovery,
  McpCredentialTestResult,
  CreateMcpCredentialInput,
  RotateMcpCredentialInput,
  CreateMcpCredentialPolicyInput,
  CreateMcpToolsetInput,
  CreateProjectInput,
  EventWebhook,
  EventWebhookStatus,
  ConfigurationBackup,
  ConfigurationRestoreCredentialKind,
  ConfigurationRestoreCredentialsInput,
  ConfigurationRestorePlan,
  ConfigurationRestoreResult,
  SessionVersionResolution,
  SessionDetailSection,
} from "@oao/contracts";

export type {
  CostProvenance,
  SessionUsage,
  ModelCatalogEntry,
  ModelGenerationSettings,
  ModelPreset,
  ModelPresetLimits,
  ModelPresetPrice,
  ModelPriceRates,
  ModelRoutingPolicy,
  OpenRouterApiFormat,
  OpenRouterModelGenerationSettings,
  ProjectModelProvider,
  ProjectUsageBucket,
  ProjectUsageDashboard,
  ProjectUsageDashboardAgentRow,
  ProjectUsageDashboardCacheTtlRow,
  ProjectUsageDashboardModelRow,
  ProjectUsageDashboardSeriesPoint,
  PromptCacheTtl,
  PromptCacheTtlBucket,
  ProjectSandboxProvider,
  ProjectStorageProvider,
  SandboxSnapshotEntry,
  McpServer,
  McpCredential,
  McpCredentialPolicy,
  McpToolset,
  ManagedHarnessOperation,
  CreateMcpServerInput,
  DiscoverMcpServerInput,
  McpServerUsage,
  RemoveMcpServerResult,
  DiscoverMcpAuthorizationInput,
  McpAuthorizationDiscovery,
  McpCredentialTestResult,
  CreateMcpCredentialInput,
  RotateMcpCredentialInput,
  CreateMcpCredentialPolicyInput,
  CreateMcpToolsetInput,
  EventWebhook,
  EventWebhookStatus,
  ConfigurationBackup,
  ConfigurationRestoreCredentialKind,
  ConfigurationRestoreCredentialsInput,
  ConfigurationRestorePlan,
  ConfigurationRestoreResult,
  RunSteeringMessage,
  RunSubmissionMode,
  SessionVersionResolution,
};

export interface ProjectUsageDashboardQuery {
  readonly projectId?: string;
  readonly from?: string;
  readonly to?: string;
  readonly bucket?: ProjectUsageBucket;
  readonly agentId?: string;
  readonly model?: string;
}

export interface McpServerList {
  readonly data: readonly McpServer[];
  readonly credentialEncryptionConfigured: boolean;
}

export interface McpCredentialList {
  readonly data: readonly McpCredential[];
  readonly credentialEncryptionConfigured: boolean;
}

export interface McpCredentialPolicyList {
  readonly data: readonly McpCredentialPolicy[];
}

export interface McpToolsetList {
  readonly data: readonly McpToolset[];
}

export interface ModelPresetList {
  readonly data: readonly ModelPreset[];
  readonly credentialEncryptionConfigured: boolean;
}

/** Entries may be visible before runtime support is verified. */
export interface ModelCatalogList {
  readonly data: readonly ModelCatalogEntry[];
  readonly providerId: string;
  readonly providerType:
    "openrouter" | "openrouter-eu" | "openai" | "anthropic" | "xai" | "bedrock";
}

export interface CreateModelPresetInput {
  readonly key: string;
  readonly displayName: string;
  readonly providerId: string;
  readonly model: string;
  readonly routing: ModelRoutingPolicy;
  readonly settings?: ModelGenerationSettings | null;
  /** The preset's first price, per one million tokens in USD. */
  readonly price?: ModelPriceRates | null;
  /** The preset's first limits. */
  readonly limits?: SetModelPresetLimitsInput | null;
}

/**
 * A preset's context window and output limit (in tokens), cached prompt prefix
 * limit (in characters), and extended prompt cache lifetime. A null value uses
 * the model's catalog value or provider default.
 */
export interface SetModelPresetLimitsInput {
  readonly contextWindow: number | null;
  readonly maxOutputTokens: number | null;
  readonly maxPromptCachePrefixChars?: number | null;
  readonly promptCacheTtl?: PromptCacheTtl | null;
}

export interface SetModelPresetPriceInput extends ModelPriceRates {
  /** When the price starts. Defaults to now. */
  readonly validFrom?: string;
}

export interface CreateModelProviderInput {
  readonly key: string;
  readonly displayName: string;
  readonly providerType:
    "openrouter" | "openrouter-eu" | "openai" | "anthropic" | "xai" | "bedrock";
  readonly apiKey: string;
}

export interface CreateSandboxProviderInput {
  readonly key: string;
  readonly displayName: string;
  readonly providerType: ProjectSandboxProvider["providerType"];
  readonly apiKey: string;
  /** boxd accepts "fra" (default) or "nyc". Daytona accepts its own target names. */
  readonly target: string | null;
  readonly restrictedEgress: {
    readonly allowedDomains: readonly string[];
    readonly allowedCidrs: readonly string[];
  };
}

export interface UpdateSandboxProviderConfigurationInput {
  /** boxd accepts "fra" (default) or "nyc". Daytona accepts its own target names. */
  readonly target: string | null;
  readonly restrictedEgress: {
    readonly allowedDomains: readonly string[];
    readonly allowedCidrs: readonly string[];
  };
}

export interface SandboxProviderList {
  readonly data: readonly ProjectSandboxProvider[];
  readonly credentialEncryptionConfigured: boolean;
}

export interface SandboxSnapshotList {
  readonly data: readonly SandboxSnapshotEntry[];
  readonly providerId: string;
  readonly providerType: ProjectSandboxProvider["providerType"];
}

export interface EventWebhookList {
  readonly data: readonly EventWebhook[];
  readonly credentialEncryptionConfigured: boolean;
  /** True only on development servers that accept `http://` and private-network endpoints. */
  readonly privateNetworkEndpointsAllowed: boolean;
}

export interface CreateEventWebhookInput {
  readonly displayName: string;
  readonly endpointUrl: string;
  /** Write-only `whsec_` Standard Webhooks secret; OAO never returns it. */
  readonly signingSecret: string;
  /** Exact kinds or family wildcards such as `run.*`; null delivers every event. */
  readonly eventKinds?: readonly string[] | null;
  readonly includeMessageContent?: boolean;
  /** `now` skips existing events; `beginning` replays the project's history. */
  readonly deliverFrom?: "now" | "beginning";
  readonly enabled?: boolean;
}

export interface UpdateEventWebhookInput {
  readonly displayName?: string;
  readonly endpointUrl?: string;
  readonly eventKinds?: readonly string[] | null;
  readonly includeMessageContent?: boolean;
  readonly enabled?: boolean;
}

export interface RotateEventWebhookCredentialInput {
  readonly signingSecret: string;
  /** Seconds the previous secret keeps signing too; 0 revokes it at once. */
  readonly previousCredentialTtlSeconds?: number;
}

export interface CreateStorageProviderInput {
  readonly key: string;
  readonly displayName: string;
  readonly providerType: "s3";
  readonly endpoint: string | null;
  readonly region: string;
  readonly bucket: string;
  readonly prefix: string | null;
  readonly forcePathStyle: boolean;
  readonly setDefault: boolean;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly sessionToken?: string;
}

export interface StorageProviderList {
  readonly data: readonly ProjectStorageProvider[];
  readonly credentialEncryptionConfigured: boolean;
}

export interface StorageObjectEntry {
  readonly key: string;
  readonly sizeBytes: number;
  readonly lastModifiedAt?: string;
}

export interface StorageObjectList {
  readonly providerId: string;
  readonly prefix: string;
  readonly folders: readonly string[];
  readonly objects: readonly StorageObjectEntry[];
  readonly truncated: boolean;
  readonly cursor?: string;
}

export type AgentStatus = "published" | "draft" | "archived";

export interface AgentSummary {
  readonly id: string;
  readonly name: string;
  readonly key: string;
  readonly description: string;
  readonly model: string | null;
  readonly status: AgentStatus;
  /** Draft Agent definitions have no immutable version until first publish. */
  readonly version: number | null;
  readonly latestVersionId: string | null;
  /** Draft and legacy Agent rows can legitimately have no published policy. */
  readonly sandbox: AgentVersionConfig["sandbox"] | null;
  /** The latest version's grant of OAO's own MCP server, if any. */
  readonly oaoTools?: ManagedAgentOaoTools | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface ToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly owner: ToolOwner;
  readonly approval: "never" | "always";
  readonly inputSchema: Readonly<Record<string, unknown>>;
  readonly outputSchema: Readonly<Record<string, unknown>>;
}

export type HarnessOperationDefinition = ManagedHarnessOperation;

/**
 * A child agent a coordinator may hand work to. It pins one exact version
 * with `agentVersionId`, or follows the agent with `agentId`: each new
 * session then runs the agent's latest published version, fixed when the
 * session starts.
 */
export type AgentDelegate =
  | {
      readonly key: string;
      readonly description: string;
      readonly agentVersionId: string;
      readonly agentId?: never;
      readonly maxParallel: number;
    }
  | {
      readonly key: string;
      readonly description: string;
      readonly agentId: string;
      readonly agentVersionId?: never;
      readonly maxParallel: number;
    };

export interface AgentVersionConfig {
  readonly systemPrompt: string;
  readonly modelPreset: string;
  readonly tools: readonly ToolDefinition[];
  readonly harnessOperations?: readonly HarnessOperationDefinition[];
  /** Skill versions pinned exactly. */
  readonly skillVersionIds?: readonly string[];
  /**
   * Skills that follow their latest published version, resolved when a
   * session starts. A Skill is pinned or followed, never both.
   */
  readonly skillIds?: readonly string[];
  readonly mcpBindings?: readonly {
    readonly toolsetVersionId: string;
    readonly credentialPolicyVersionId: string;
    readonly namespace: string;
  }[];
  readonly delegates?: readonly AgentDelegate[];
  /** Lets the agent use the OAO MCP tools in its runs. */
  readonly oaoTools?: ManagedAgentOaoTools;
  /**
   * Publishes each turn's text as its own assistant message before the
   * turn's tool calls run. Off when omitted.
   */
  readonly publishTextBeforeToolCalls?: boolean;
  /**
   * Has the agent predict the user's next message with each final reply. Off
   * when omitted.
   */
  readonly promptSuggestions?: boolean;
  readonly sandbox: {
    readonly enabled: boolean;
    readonly provider: string;
    readonly snapshotId?: string;
    /** Omit for provider defaults. Zero deletes after settlement and verified backup. */
    readonly retentionMinutes?: number;
    readonly network: "none" | "restricted";
    readonly capabilities: readonly (
      "filesystem_read" | "filesystem_write" | "shell" | "browser"
    )[];
  };
  readonly limits: {
    /** Maximum model turns per run, an integer from 1 through 256. Default: 32. */
    readonly maxTurns: number;
    readonly timeoutMs: number;
  };
}

export interface SkillFileInput {
  readonly path: string;
  readonly contentType: string;
  readonly dataBase64: string;
}

export interface SkillDraftEntry {
  readonly path: string;
  readonly kind: "directory" | "file";
  readonly contentType: string | null;
  readonly sizeBytes: number | null;
  readonly sha256: string | null;
  readonly dataBase64?: string;
}

export interface SkillDraft {
  readonly id: string;
  readonly skillId: string | null;
  readonly sourceSkillVersionId: string | null;
  readonly key: string;
  readonly displayName: string;
  readonly name: string;
  readonly description: string;
  readonly instructions: string;
  readonly revision: number;
  readonly status: "editing" | "published" | "discarded";
  readonly publishedSkillVersionId: string | null;
  readonly entries: readonly SkillDraftEntry[];
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface SkillVersionView {
  readonly id: string;
  readonly skillId: string;
  readonly version: number;
  readonly name: string;
  readonly description: string;
  readonly instructions: string;
  readonly contentHash: string;
  readonly totalBytes: number;
  readonly status: "active" | "deprecated" | "revoked";
  readonly files: readonly {
    readonly path: string;
    readonly contentType: string;
    readonly sizeBytes: number;
    readonly sha256: string;
  }[];
  readonly createdAt: string;
}

export interface SkillSummary {
  readonly id: string;
  readonly key: string;
  readonly displayName: string;
  readonly latestVersionId: string;
  readonly version: number;
  readonly name: string;
  readonly description: string;
  readonly contentHash: string;
  readonly status: "active" | "deprecated" | "revoked";
  readonly fileCount: number;
  readonly versionIds: readonly string[];
  /** Set while the Skill is disabled; null when it is enabled. */
  readonly disabledAt: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface SkillDetail extends SkillSummary {
  readonly versions: readonly SkillVersionView[];
}

export interface CreateSkillInput {
  readonly key?: string;
  readonly displayName: string;
  readonly name: string;
  readonly description: string;
  readonly instructions: string;
  readonly files?: readonly SkillFileInput[];
}

export interface AgentVersionView {
  readonly id: string;
  readonly version: number;
  readonly contentHash: string;
  readonly createdAt: string;
  readonly createdBy: string;
  readonly config: AgentVersionConfig;
}

export interface AgentDetail extends AgentSummary {
  readonly versions: readonly AgentVersionView[];
}

export interface SessionSummary {
  readonly id: string;
  readonly title: string;
  /** Present when this persistent session was created by a delegation. */
  readonly parentSessionId?: string;
  readonly delegateKey?: string;
  readonly status: RunState;
  readonly agentId: string;
  readonly agentName: string;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly observedCostUsd: number | null;
  readonly costProvenance: CostProvenance;
  /** Latest run timestamps, used for settled and live elapsed time. */
  readonly startedAt: string | null;
  readonly completedAt: string | null;
  readonly createdAt: string;
  readonly lastActivityAt: string;
}

export type TimelineKind =
  | "user"
  | "assistant"
  | "reasoning"
  | "tool"
  | "approval"
  | "error"
  | "retry"
  | "recovery";

/**
 * Where an event belongs in the transcript.
 *
 * `message` is durable conversation, `activity` is work the agent did in
 * service of a message, and `runtime` is low-level platform telemetry that
 * stays collapsed so it cannot bury the conversation.
 */
export type TimelineSource = "message" | "activity" | "runtime";

export interface HarnessActivityStep {
  readonly id: string;
  readonly kind: TimelineKind;
  readonly title: string;
  readonly summary: string;
  readonly createdAt: string;
  readonly durationMs: number | null;
  readonly status: "success" | "pending" | "error" | "info";
  readonly tokens?: TimelineEvent["tokens"];
}

export interface HarnessActivityDetail {
  readonly operationKey: string;
  readonly toolCallId?: string;
  readonly phase: string;
  readonly startedAt: string;
  readonly completedAt: string | null;
  readonly taskCharacters?: number;
  readonly timeoutMs?: number;
  readonly resultValidated?: boolean;
  readonly modelTurns: number;
  readonly toolSteps: number;
  readonly attribution: "complete" | "partial";
  readonly parallel?: {
    readonly groupId: string;
    readonly count: number;
    readonly index: number;
  };
  readonly steps: readonly HarnessActivityStep[];
}

export interface TimelineEvent {
  readonly id: string;
  readonly kind: TimelineKind;
  readonly source?: TimelineSource;
  readonly title: string;
  readonly summary: string;
  readonly createdAt: string;
  readonly durationMs: number | null;
  readonly status: "success" | "pending" | "error" | "info";
  readonly files?: readonly {
    readonly id: string;
    readonly name: string;
    readonly contentType: string;
    readonly sizeBytes: number;
    readonly sha256: string;
  }[];
  readonly tokens?: {
    readonly input: number;
    readonly output: number;
    readonly cacheRead?: number;
    readonly cacheWrite?: number;
  };
  readonly costUsd?: number;
  readonly harness?: HarnessActivityDetail;
  readonly payload?: {
    readonly rendered: Readonly<Record<string, unknown>>;
    readonly raw: string | null;
    readonly redacted: boolean;
    readonly redactionReason?: string;
  };
}

export interface SessionDetail extends SessionSummary {
  readonly runId: string;
  readonly model?: string;
  readonly agentVersion: number;
  readonly startedAt: string;
  readonly attempt: number;
  readonly events: readonly TimelineEvent[];
  readonly workspaceFiles: readonly {
    readonly name: string;
    readonly path: string;
    readonly sizeBytes?: number;
    readonly uploaded?: boolean;
    readonly backedUp: boolean;
    readonly backedUpAt?: string;
    readonly storageProviderId?: string;
    readonly objectKey?: string;
  }[];
  readonly capabilities: {
    readonly canCancel: boolean;
    readonly canResume: boolean;
    readonly canBranchReplay: boolean;
  };
  readonly skills: readonly {
    readonly skillId: string;
    readonly skillVersionId: string;
    readonly version: number;
    readonly name: string;
    readonly description: string;
    readonly contentHash: string;
    readonly status: "active" | "deprecated" | "revoked";
  }[];
  /** Tools the pinned agent version makes available to the model. */
  readonly tools: readonly {
    readonly name: string;
    readonly description: string;
    readonly owner: ToolOwner;
    readonly approval: "never" | "always";
  }[];
  readonly delegations: readonly {
    readonly id: string;
    readonly delegateKey: string;
    readonly direction: "outgoing" | "parent";
    readonly parentSessionId: string;
    readonly childAgentVersionId: string;
    readonly childSessionId: string;
    readonly latestChildRunId: string;
    readonly latestChildRunState: RunState;
    readonly state: "active" | "cancelled";
  }[];
  /**
   * The agent, delegate, and Skill versions fixed when the session tree
   * started; null for sessions that started before OAO recorded them.
   */
  readonly resolvedVersions: SessionVersionResolution | null;
  /**
   * The message the agent predicts the user will send next, for the session's
   * latest run; null when that run has no suggestion.
   */
  readonly suggestion: { readonly runId: string; readonly text: string } | null;
  readonly runs?: readonly Readonly<Record<string, unknown>>[];
  readonly transcript?: readonly Readonly<Record<string, unknown>>[];
  readonly steeringMessages?: readonly RunSteeringMessage[];
  readonly pendingWork?: readonly Readonly<Record<string, unknown>>[];
  readonly debug?: Readonly<Record<string, unknown>>;
}

export type PendingWork =
  | {
      readonly kind: "tool";
      readonly id: string;
      readonly runId: string;
      readonly sessionId: string;
      readonly title: string;
      readonly toolName: string;
      readonly stage: ToolStage;
      readonly safeArguments: Readonly<Record<string, unknown>>;
      readonly claimedBy: string | null;
      readonly claimFence: string;
      readonly createdAt: string;
      readonly expiresAt: string;
    }
  | {
      readonly kind: "approval";
      readonly id: string;
      readonly runId: string;
      readonly sessionId: string;
      readonly title: string;
      readonly summary: string;
      readonly status: "pending" | "approved" | "denied" | "expired";
      readonly createdAt: string;
      readonly expiresAt: string;
    };

export interface PageResult<T> {
  readonly data: readonly T[];
  readonly page: number;
  readonly pageSize: number;
  readonly total: number;
  /** True when more items exist past `total`, which is then a lower bound. */
  readonly hasMore?: boolean;
}

export interface ListFilters {
  readonly projectId?: string;
  readonly search?: string;
  readonly status?: string;
  readonly date?: string;
  readonly page?: number;
  readonly pageSize?: number;
}

export interface ProjectContext {
  readonly organization: { readonly id: string; readonly name: string };
  readonly project: { readonly id: string; readonly name: string };
  readonly currentPrincipal?: {
    readonly id: string;
    readonly kind: "human" | "api_key" | "service";
    readonly subject: string;
    readonly displayName: string;
    readonly role: string;
    readonly organizationRole?: "owner" | "admin" | "member" | "viewer" | null;
    readonly projectRole?: "owner" | "admin" | "member" | "viewer" | null;
    readonly scopes: readonly string[];
  };
  readonly organizations: readonly {
    readonly id: string;
    readonly name: string;
  }[];
  readonly projects: readonly { readonly id: string; readonly name: string }[];
  readonly activeModelPresets?: readonly string[];
  readonly authProvider?: "development" | "iap" | "workos";
  readonly isIapDefaultProject?: boolean;
}

/** `project` keys work only in the current project; `organization` keys in every project. */
export type ApiKeyAccess = "organization" | "project";

export interface ApiKeySummary {
  readonly id: string;
  readonly name: string;
  readonly prefix: string;
  readonly scopes: readonly string[];
  readonly access: ApiKeyAccess;
  readonly lastUsedAt: string | null;
}

export interface CreateApiKeyInput {
  readonly name: string;
  readonly scopes: readonly string[];
  readonly access: ApiKeyAccess;
}

export type { CreateProjectInput };

export type CreatedApiKey = ApiKeySummary &
  (
    | { readonly shown: true; readonly secret: string }
    | { readonly shown: false; readonly secret?: never }
  );

export interface SettingsData {
  readonly authProvider?: "development" | "iap" | "workos";
  readonly canManageIapMembers?: boolean;
  readonly canGrantIapOwner?: boolean;
  /** Organization owners and admins can download and restore configuration backups. */
  readonly canManageConfiguration?: boolean;
  readonly isIapDefaultProject?: boolean;
  readonly organization: {
    readonly id: string;
    readonly name: string;
    readonly slug: string;
    readonly createdAt: string;
  };
  readonly projects: readonly {
    readonly id: string;
    readonly name: string;
    readonly slug: string;
    readonly createdAt: string;
    readonly current: boolean;
  }[];
  readonly members: readonly {
    readonly id: string;
    readonly name: string;
    readonly subject: string;
    readonly email?: string;
    readonly role: "owner" | "admin" | "member" | "viewer";
    readonly organizationRole?: "owner" | "admin" | "member" | "viewer" | null;
    readonly scopes: readonly string[];
    readonly current: boolean;
  }[];
  readonly apiKeys: readonly ApiKeySummary[];
  readonly hosting: readonly {
    readonly service: string;
    readonly status: "operational" | "degraded" | "offline";
    readonly region: string;
    readonly latencyMs: number | null;
    readonly checkedAt: string;
  }[];
}

export interface EventConnection {
  close(): void;
}

export interface RunFileUpload {
  readonly name: string;
  readonly contentType: string;
  readonly dataBase64: string;
}

export interface ConsoleApi {
  /**
   * Binds every project-scoped call to the project the console URL names.
   * Null reads the signed-in user's home project (the one they last opened).
   */
  setProjectId(projectId: string | null): void;
  /** Context of the project the console URL names, or the home project. */
  getContext(): Promise<ProjectContext>;
  /** Context of the home project, for links that do not name a project. */
  getHomeContext(): Promise<ProjectContext>;
  logout(): Promise<void>;
  listAgents(filters: ListFilters): Promise<PageResult<AgentSummary>>;
  getAgent(id: string): Promise<AgentDetail>;
  createAgent(input: {
    readonly name: string;
    readonly description: string;
    readonly initialConfig: AgentVersionConfig;
  }): Promise<AgentSummary>;
  publishAgentVersion(
    id: string,
    config: AgentVersionConfig,
  ): Promise<AgentDetail>;
  /** Deletes (archives) an agent; its sessions stay readable. */
  deleteAgent(id: string): Promise<void>;
  listSkills(filters: ListFilters): Promise<PageResult<SkillSummary>>;
  getSkill(id: string): Promise<SkillDetail>;
  createSkill(input: CreateSkillInput): Promise<SkillDetail>;
  publishSkillVersion(
    id: string,
    input: Omit<CreateSkillInput, "key" | "displayName">,
  ): Promise<SkillDetail>;
  exportSkillVersion(
    skillId: string,
    versionId: string,
  ): Promise<{ readonly files: readonly SkillFileInput[] }>;
  createSkillDraft(input?: {
    readonly skillId?: string;
    readonly sourceSkillVersionId?: string;
  }): Promise<SkillDraft>;
  updateSkillDraft(
    draftId: string,
    input: Pick<
      SkillDraft,
      "key" | "displayName" | "name" | "description" | "instructions"
    >,
  ): Promise<SkillDraft>;
  createSkillDraftDirectory(draftId: string, path: string): Promise<SkillDraft>;
  putSkillDraftFile(draftId: string, file: SkillFileInput): Promise<SkillDraft>;
  removeSkillDraftEntry(
    draftId: string,
    path: string,
    recursive: boolean,
  ): Promise<SkillDraft>;
  validateSkillDraft(draftId: string): Promise<{
    readonly valid: true;
    readonly contentHash: string;
    readonly totalBytes: number;
    readonly fileCount: number;
  }>;
  publishSkillDraft(
    draftId: string,
  ): Promise<{ readonly skillId: string; readonly versionId: string }>;
  discardSkillDraft(draftId: string): Promise<void>;
  /**
   * Disables or re-enables a Skill. Disabled Skills cannot be pinned by new
   * agent versions; published versions that pin them keep running.
   */
  setSkillEnabled(id: string, enabled: boolean): Promise<SkillDetail>;
  /** Removes (archives) a Skill; agent bindings stay immutable, the key is freed. */
  deleteSkill(id: string): Promise<void>;
  updateSkillVersionLifecycle(
    skillId: string,
    versionId: string,
    status: "deprecated" | "revoked",
  ): Promise<SkillDetail>;
  listMcpServers(): Promise<McpServerList>;
  createMcpServer(input: CreateMcpServerInput): Promise<McpServer>;
  discoverMcpServer(
    serverId: string,
    input: DiscoverMcpServerInput,
  ): Promise<McpServer>;
  /** What still uses a server and what removing it would revoke. */
  getMcpServerUsage(serverId: string): Promise<McpServerUsage>;
  /** Retires a server; refused while a live agent still uses it. */
  removeMcpServer(
    serverId: string,
    options?: { readonly keepCredentials?: boolean },
  ): Promise<RemoveMcpServerResult>;
  listMcpCredentials(): Promise<McpCredentialList>;
  createMcpCredential(input: CreateMcpCredentialInput): Promise<McpCredential>;
  rotateMcpCredential(
    credentialId: string,
    input: RotateMcpCredentialInput,
  ): Promise<McpCredential>;
  revokeMcpCredential(credentialId: string): Promise<McpCredential>;
  /** Credential-free OAuth authorization discovery for an MCP endpoint. */
  discoverMcpAuthorization(
    input: DiscoverMcpAuthorizationInput,
  ): Promise<McpAuthorizationDiscovery>;
  /** Requests a fresh token for an OAuth credential; never returns it. */
  testMcpCredential(credentialId: string): Promise<McpCredentialTestResult>;
  listMcpCredentialPolicies(): Promise<McpCredentialPolicyList>;
  createMcpCredentialPolicy(
    input: CreateMcpCredentialPolicyInput,
  ): Promise<McpCredentialPolicy>;
  listMcpToolsets(): Promise<McpToolsetList>;
  createMcpToolset(input: CreateMcpToolsetInput): Promise<McpToolset>;
  listCompletions(
    filters: CompletionListOptions,
  ): Promise<Page<CompletionSummary>>;
  getCompletion(id: string): Promise<CompletionDetail>;
  listSessions(filters: ListFilters): Promise<PageResult<SessionSummary>>;
  /**
   * Reads one session. `include` limits the response to those sections, so a
   * caller that needs only the latest run skips the transcript and debug.
   */
  getSession(
    id: string,
    options?: { readonly include?: readonly SessionDetailSection[] },
  ): Promise<SessionDetail>;
  getSessionUsage(id: string): Promise<SessionUsage>;
  getSessionFile(sessionId: string, path: string): Promise<Uint8Array>;
  createSession(input: {
    readonly agentId: string;
    readonly title: string;
    readonly initialMessage: string;
    readonly files?: readonly RunFileUpload[];
  }): Promise<SessionSummary>;
  submitMessage(
    id: string,
    input: {
      readonly message: string;
      readonly files?: readonly RunFileUpload[];
      readonly mode?: RunSubmissionMode;
      readonly cancelPendingApprovals?: boolean;
    },
  ): Promise<SessionSummary>;
  runSessionAction(
    id: string,
    action: "cancel" | "resume" | "branch-replay",
  ): Promise<SessionSummary>;
  listPendingWork(): Promise<readonly PendingWork[]>;
  claimTool(id: string): Promise<void>;
  submitToolResult(
    id: string,
    fence: string,
    result: Readonly<Record<string, unknown>>,
  ): Promise<void>;
  decideApproval(id: string, decision: "approved" | "denied"): Promise<void>;
  listModelPresets(): Promise<ModelPresetList>;
  listModelProviders(): Promise<readonly ProjectModelProvider[]>;
  createModelProvider(
    input: CreateModelProviderInput,
  ): Promise<ProjectModelProvider>;
  rotateModelProviderCredential(
    providerId: string,
    apiKey: string,
  ): Promise<ProjectModelProvider>;
  /** Wipes the credential and releases the key; refused while live presets use it. */
  removeModelProvider(providerId: string): Promise<void>;
  /** Archives a project preset; published agent versions keep resolving it. */
  archiveModelPreset(presetId: string): Promise<void>;
  listSandboxProviders(): Promise<SandboxProviderList>;
  listSandboxSnapshots(providerId: string): Promise<SandboxSnapshotList>;
  createSandboxProvider(
    input: CreateSandboxProviderInput,
  ): Promise<ProjectSandboxProvider>;
  rotateSandboxProviderCredential(
    providerId: string,
    apiKey: string,
  ): Promise<ProjectSandboxProvider>;
  updateSandboxProviderConfiguration(
    providerId: string,
    input: UpdateSandboxProviderConfigurationInput,
  ): Promise<ProjectSandboxProvider>;
  getSentry(): Promise<SentryStatus>;
  saveSentry(input: SentryInput): Promise<SentryStatus>;
  testSentry(): Promise<SentryTestResult>;
  disconnectSentry(): Promise<void>;
  startSentryAuthorization(): Promise<SentryAuthorization>;
  exchangeSentryCode(input: SentryExchange): Promise<SentryChoices>;
  listSentryProjects(organization: string): Promise<SentryChoices>;
  listEventWebhooks(): Promise<EventWebhookList>;
  createEventWebhook(input: CreateEventWebhookInput): Promise<EventWebhook>;
  updateEventWebhook(
    webhookId: string,
    input: UpdateEventWebhookInput,
  ): Promise<EventWebhook>;
  /** Replaces the signing secret; the old one can keep signing for a while. */
  rotateEventWebhookCredential(
    webhookId: string,
    input: RotateEventWebhookCredentialInput,
  ): Promise<EventWebhook>;
  /** Stops delivery and erases the webhook's signing secrets. */
  deleteEventWebhook(webhookId: string): Promise<void>;
  listStorageProviders(): Promise<StorageProviderList>;
  createStorageProvider(
    input: CreateStorageProviderInput,
  ): Promise<ProjectStorageProvider>;
  rotateStorageProviderCredential(
    providerId: string,
    credential: Pick<
      CreateStorageProviderInput,
      "accessKeyId" | "secretAccessKey" | "sessionToken"
    >,
  ): Promise<ProjectStorageProvider>;
  setDefaultStorageProvider(
    providerId: string,
  ): Promise<ProjectStorageProvider>;
  listStorageObjects(
    providerId: string,
    query?: {
      readonly prefix?: string;
      readonly cursor?: string;
    },
  ): Promise<StorageObjectList>;
  listModelCatalog(
    providerId: string,
    search?: string,
  ): Promise<ModelCatalogList>;
  createModelPreset(input: CreateModelPresetInput): Promise<ModelPreset>;
  listModelPresetPrices(presetId: string): Promise<readonly ModelPresetPrice[]>;
  setModelPresetPrice(
    presetId: string,
    input: SetModelPresetPriceInput,
  ): Promise<ModelPresetPrice>;
  listModelPresetLimits(
    presetId: string,
  ): Promise<readonly ModelPresetLimits[]>;
  setModelPresetLimits(
    presetId: string,
    input: SetModelPresetLimitsInput,
  ): Promise<ModelPresetLimits>;
  getProjectUsageDashboard(
    query?: ProjectUsageDashboardQuery,
  ): Promise<ProjectUsageDashboard>;
  getSettings(): Promise<SettingsData>;
  addMember(
    input:
      | {
          readonly subject: string;
          readonly role: SettingsData["members"][number]["role"];
          readonly scopes: readonly string[];
        }
      | {
          readonly email: string;
        },
  ): Promise<void>;
  updateMemberRole(
    memberId: string,
    role: SettingsData["members"][number]["role"],
  ): Promise<void>;
  removeMember(memberId: string): Promise<void>;
  removeMemberFromProject(memberId: string): Promise<void>;
  createApiKey(input: CreateApiKeyInput): Promise<CreatedApiKey>;
  createProject(input: CreateProjectInput): Promise<void>;
  /** Permanently deletes a project and every run, agent, and event in it. */
  deleteProject(id: string): Promise<void>;
  /** Makes a project the one `/` opens next time (the home project). */
  openProject(id: string): Promise<void>;
  /** Exports the organization's configuration; it never contains credentials. */
  downloadConfigurationBackup(): Promise<ConfigurationBackup>;
  /** Checks a backup against the organization without changing anything. */
  previewConfigurationRestore(
    backup: ConfigurationBackup,
  ): Promise<ConfigurationRestorePlan>;
  /**
   * Restores a backup into new or empty projects in one transaction, with the
   * key of every connection the preview lists, keyed by its backup ID.
   */
  restoreConfiguration(input: {
    readonly backup: ConfigurationBackup;
    readonly credentials: ConfigurationRestoreCredentialsInput;
  }): Promise<ConfigurationRestoreResult>;
  connectEvents(input: {
    readonly projectId?: string;
    readonly after?: string;
    readonly from?: EventStreamFrom;
    readonly signal?: AbortSignal;
    readonly onOpen?: () => void;
    readonly onEvent: (event: ProductEvent) => void;
    readonly onCursor: (cursor: string) => void;
    readonly onError: (error: Error) => void;
  }): EventConnection;
}
