export type {
  BoxdRegion,
  CompletionSummary,
  CompletionDetail,
  CompletionListOptions,
} from "@oao/contracts";
import type {
  AgentDefinition,
  AgentVersion,
  AgentDelegation,
  ApiError,
  Approval,
  Message,
  ModelCatalogEntry,
  ModelGenerationSettings,
  ModelPreset,
  ModelPresetLimits,
  ModelPresetPrice,
  ModelPriceRates,
  OpenRouterApiFormat,
  OpenRouterModelGenerationSettings,
  ProjectModelProvider,
  PromptCacheTtl,
  ModelRoutingPolicy,
  Organization,
  Page,
  EventStreamFrom,
  ProductEvent,
  Project,
  ProjectMember,
  ProjectMemberRole,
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
  CreateProjectInput,
  CreateProjectMemberInput,
  UpdateProjectMemberInput,
  ProjectSandboxProvider,
  ProjectStorageProvider,
  EventWebhook,
  EventWebhookStatus,
  RunFile,
  RunMessageMode,
  RunMessageOnSettled,
  RunSteeringMessage,
  RunSteeringState,
  RunSteeringWaitingOn,
  RunSubmissionMode,
  MessageDeliveryKind,
  SessionWorkspaceFile,
  SessionWorkspaceFileList,
  SandboxSnapshotEntry,
  SandboxProviderType,
  Run,
  Session,
  SessionResolvedAgentVersion,
  SessionResolvedDelegate,
  SessionResolvedSkill,
  SessionVersionResolution,
  Thread,
  ToolCall,
  ToolResultEnvelope,
  McpServer,
  McpCredential,
  McpCredentialPolicy,
  McpToolset,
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
  PublicPrincipal,
  AuthLogoutResult,
  ConfigurationBackup,
  ConfigurationRestoreCredentials,
  ConfigurationRestoreCredentialsInput,
  ConfigurationRestorePlan,
  ConfigurationRestoreResult,
  SessionDetailSection,
} from "@oao/contracts";

export type {
  AgentDefinition,
  AgentVersion,
  AgentDelegation,
  ApiError,
  Approval,
  Message,
  ModelCatalogEntry,
  ModelGenerationSettings,
  ModelPreset,
  ModelPresetLimits,
  ModelPresetPrice,
  ModelPriceRates,
  OpenRouterApiFormat,
  OpenRouterModelGenerationSettings,
  ProjectModelProvider,
  PromptCacheTtl,
  ModelRoutingPolicy,
  Organization,
  Page,
  EventStreamFrom,
  ProductEvent,
  Project,
  ProjectMember,
  ProjectMemberRole,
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
  CreateProjectInput,
  CreateProjectMemberInput,
  UpdateProjectMemberInput,
  ProjectSandboxProvider,
  ProjectStorageProvider,
  EventWebhook,
  EventWebhookStatus,
  RunFile,
  RunMessageMode,
  RunMessageOnSettled,
  RunSteeringMessage,
  RunSteeringState,
  RunSteeringWaitingOn,
  RunSubmissionMode,
  MessageDeliveryKind,
  SessionWorkspaceFile,
  SessionWorkspaceFileList,
  SandboxSnapshotEntry,
  SandboxProviderType,
  Run,
  Session,
  SessionResolvedAgentVersion,
  SessionResolvedDelegate,
  SessionResolvedSkill,
  SessionVersionResolution,
  Thread,
  ToolCall,
  ToolResultEnvelope,
  McpServer,
  McpCredential,
  McpCredentialPolicy,
  McpToolset,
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
  PublicPrincipal,
  AuthLogoutResult,
  ConfigurationBackup,
  ConfigurationRestoreCredentials,
  ConfigurationRestoreCredentialsInput,
  ConfigurationRestorePlan,
  ConfigurationRestoreResult,
  SessionDetailSection,
};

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

export interface HealthStatus {
  readonly status: "ok";
  readonly service?: string;
  readonly version?: string;
}

export interface ReadinessStatus {
  readonly status: "ready" | "not_ready";
  readonly checks?: Readonly<Record<string, "ready" | "not_ready">>;
}

export interface AuthSession {
  readonly expiresAt: string;
  readonly principal: PublicPrincipal;
}

export interface ProjectContext {
  /** Persisted organizationRole/projectRole are included when membership exists. */
  readonly principal: PublicPrincipal;
  readonly organization: Organization;
  readonly project: Project;
  readonly organizations: readonly Organization[];
  readonly projects: readonly Project[];
  readonly activeModelPresets: readonly string[];
  readonly authProvider: "development" | "iap" | "workos";
  readonly isIapDefaultProject?: boolean;
}

export interface WaitForRunOptions extends RequestOptions {
  readonly timeoutMs?: number;
  readonly pollIntervalMs?: number;
}

/** @deprecated Use ProjectMember. */
export type Member = ProjectMember;

export interface PlatformApiKey {
  readonly id: string;
  readonly organizationId: string;
  readonly name: string;
  readonly prefix: string;
  readonly scopes: readonly string[];
  /** `project` keys work only inside `projectId`; `organization` keys in every project. */
  readonly access: ApiKeyAccess;
  readonly projectId: string | null;
  readonly createdAt: string;
  readonly lastUsedAt?: string | null;
  readonly revokedAt?: string | null;
  readonly expiresAt?: string;
  readonly shown?: boolean;
}

export type ApiKeyAccess = "organization" | "project";

export interface CreateApiKeyInput {
  readonly name: string;
  readonly scopes: readonly string[];
  /** Defaults to `organization`, or to `project` for a project-restricted caller. */
  readonly access?: ApiKeyAccess;
  readonly expiresAt?: string;
}

/** The secret is present only on the first successful create response. */
export type CreatedPlatformApiKey = PlatformApiKey &
  (
    | { readonly shown: true; readonly secret: string }
    | { readonly shown: false; readonly secret?: never }
  );

export type ToolSchemaType =
  "string" | "number" | "integer" | "boolean" | "null" | "array" | "object";

export type ToolSchemaPrimitive = string | number | boolean | null;

export interface ToolJsonSchema {
  readonly type?:
    | ToolSchemaType
    | readonly [Exclude<ToolSchemaType, "null">, "null"]
    | readonly ["null", Exclude<ToolSchemaType, "null">];
  readonly title?: string;
  readonly description?: string;
  readonly examples?: readonly unknown[];
  readonly enum?: readonly ToolSchemaPrimitive[];
  readonly const?: ToolSchemaPrimitive;
  readonly properties?: Readonly<Record<string, ToolJsonSchema>>;
  readonly required?: readonly string[];
  readonly additionalProperties?: boolean | ToolJsonSchema;
  readonly items?: ToolJsonSchema;
  readonly minLength?: number;
  readonly maxLength?: number;
  readonly format?: "date" | "date-time" | "email" | "time" | "uri" | "uuid";
  readonly minimum?: number;
  readonly maximum?: number;
  readonly exclusiveMinimum?: number;
  readonly exclusiveMaximum?: number;
  readonly multipleOf?: number;
  readonly minItems?: number;
  readonly maxItems?: number;
}

export interface ToolJsonObjectSchema extends ToolJsonSchema {
  readonly type: "object";
}

export interface AgentToolInput {
  readonly schemaVersion?: 1;
  readonly name: string;
  readonly description: string;
  readonly owner: "caller" | "platform";
  readonly inputSchema: Readonly<Record<string, unknown>>;
  readonly outputSchema: Readonly<Record<string, unknown>>;
  readonly approval: "never" | "always";
}

export interface SandboxPolicyInput {
  readonly enabled: boolean;
  readonly provider: string;
  readonly snapshotId?: string;
  /** Omit for provider defaults. Zero deletes after settlement and verified backup. */
  readonly retentionMinutes?: number;
  readonly network: "none" | "restricted";
  readonly capabilities?: readonly (
    "filesystem_read" | "filesystem_write" | "shell" | "browser"
  )[];
}

export interface HarnessOperationInput {
  readonly key: string;
  readonly description: string;
  readonly instructions: string;
  readonly resultSchema: Readonly<Record<string, unknown>>;
  readonly timeoutMs: number;
}

/**
 * A delegate pins an exact agent version with `agentVersionId`, or follows
 * an agent with `agentId`: each new session then runs the agent's latest
 * published version, resolved when the session starts and fixed for it.
 */
export type DelegateInput =
  | {
      readonly key: string;
      readonly description: string;
      readonly agentVersionId: string;
      readonly agentId?: never;
      readonly maxParallel?: number;
    }
  | {
      readonly key: string;
      readonly description: string;
      readonly agentId: string;
      readonly agentVersionId?: never;
      readonly maxParallel?: number;
    };

export interface PublishAgentVersionInput {
  readonly systemPrompt: string;
  readonly modelPreset: string;
  readonly tools: readonly AgentToolInput[];
  /** Skill versions to pin exactly. */
  readonly skillVersionIds?: readonly string[];
  /**
   * Skills to follow: each new session binds the Skill's latest published
   * version, resolved when the session starts and fixed for it.
   */
  readonly skillIds?: readonly string[];
  readonly harnessOperations?: readonly HarnessOperationInput[];
  readonly mcpBindings?: readonly {
    readonly toolsetVersionId: string;
    readonly credentialPolicyVersionId: string;
    readonly namespace: string;
  }[];
  readonly delegates?: readonly DelegateInput[];
  /**
   * Lets the agent use the OAO MCP tools in its runs, acting as the run's
   * creator narrowed to these scopes. `approval` (default `always`) applies
   * to the tools that change OAO.
   */
  readonly oaoTools?: {
    readonly scopes: readonly string[];
    readonly approval?: "never" | "always";
  };
  /**
   * Publish the text the model writes in each turn as its own assistant
   * message, with a `message.created` event, before that turn's tool calls
   * run. Off when omitted: the text then reaches the transcript in the reply
   * when the run settles.
   */
  readonly publishTextBeforeToolCalls?: boolean;
  /**
   * Have the agent predict the message the user is most likely to send next
   * with each final reply. OAO instructs the model to end its reply with a
   * marked line, cuts that line out, stores it on the run when the run
   * completes (`Run.suggestion`, `SessionDetail.suggestion`), and announces
   * it with a `run.suggestion_created` event. Off when omitted.
   */
  readonly promptSuggestions?: boolean;
  readonly sandbox: SandboxPolicyInput;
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

export interface UpdateSkillDraftInput {
  readonly key?: string;
  readonly displayName?: string;
  readonly name?: string;
  readonly description?: string;
  readonly instructions?: string;
}

export interface SkillDraftValidation {
  readonly valid: true;
  readonly contentHash: string;
  readonly totalBytes: number;
  readonly fileCount: number;
}

export interface PublishSkillVersionInput {
  readonly name: string;
  readonly description: string;
  readonly instructions: string;
  readonly license?: string;
  readonly compatibility?: string;
  readonly metadata?: Readonly<Record<string, string>>;
  /** Informational only. OAO and Flue do not enforce this field. */
  readonly allowedTools?: string;
  readonly files?: readonly SkillFileInput[];
}

export interface CreateSkillInput extends PublishSkillVersionInput {
  readonly key?: string;
  readonly displayName?: string;
}

export interface SkillVersionView {
  readonly id: string;
  readonly skillId: string;
  readonly version: number;
  readonly name: string;
  readonly description: string;
  readonly instructions: string;
  readonly license: string | null;
  readonly compatibility: string | null;
  readonly metadata: Readonly<Record<string, string>>;
  readonly allowedTools: string | null;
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
  /** Set while the Skill is disabled: no new agent version can pin it; published versions keep running with it. */
  readonly disabledAt: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface SkillDetail extends SkillSummary {
  readonly versions: readonly SkillVersionView[];
}

export interface SkillExport {
  readonly schemaVersion: 1;
  readonly version: SkillVersionView;
  readonly files: readonly SkillFileInput[];
}

export interface CreateModelPresetInput {
  /** Stable, versioned key, for example `claude-sonnet-4-6-zdr-v1`. */
  readonly key: string;
  readonly displayName: string;
  readonly providerId: string;
  /** Approved catalog model, for example `openrouter/anthropic/claude-sonnet-4.6`. */
  readonly model: string;
  readonly routing?: ModelRoutingPolicy;
  readonly settings?: ModelGenerationSettings | null;
  /** The preset's first price, per one million tokens in USD. */
  readonly price?: ModelPriceRates | null;
  /** The preset's first limits. */
  readonly limits?: SetModelPresetLimitsInput | null;
}

/**
 * A preset's context window and output limit (in tokens), cached prompt prefix
 * limit (in characters), and extended prompt cache lifetime. A null or missing
 * value leaves the model's catalog value, or provider default, in place.
 */
export interface SetModelPresetLimitsInput {
  /** 1,024 to 10,000,000. Flue compacts past it minus an output reserve. */
  readonly contextWindow?: number | null;
  /** 1 to 1,000,000, and not above `contextWindow`. */
  readonly maxOutputTokens?: number | null;
  /**
   * 1 to 2,000,000 characters (JavaScript string length) allowed in
   * `promptCache.prefixChars` when starting a session. Null keeps the 400,000
   * default.
   */
  readonly maxPromptCachePrefixChars?: number | null;
  /**
   * Extended prompt cache lifetime requested from the provider (`"1h"`,
   * `"12h"`, or `"24h"` depending on the provider and model). Null keeps the
   * provider's default lifetime.
   */
  readonly promptCacheTtl?: PromptCacheTtl | null;
}

export interface SetModelPresetPriceInput extends ModelPriceRates {
  /** When the price starts. Defaults to now; it cannot be in the past. */
  readonly validFrom?: string;
}

export interface ProjectUsageOptions {
  /** Start of the period. Defaults to 30 days before `to`. */
  readonly from?: string;
  /** End of the period. Defaults to now. */
  readonly to?: string;
  readonly groupBy?: ProjectUsageGroup;
}

export interface ProjectUsageDashboardOptions {
  /** Start of the period. Defaults to 7 days before `to`. */
  readonly from?: string;
  /** End of the period. Defaults to now. */
  readonly to?: string;
  /** Bucket size: `"hour"` (up to 31 days) or `"day"` (up to 366 days). */
  readonly bucket?: ProjectUsageBucket;
  /** Optional agent definition ID to filter metrics to a single agent. */
  readonly agentId?: string;
  /** Optional model key to filter metrics to a single model. */
  readonly model?: string;
}

export interface ModelPresetPage extends Page<ModelPreset> {
  readonly credentialEncryptionConfigured: boolean;
}

/** Keep runtimeSupported when displaying entries; false means discovery only. */
export interface ModelCatalogPage extends Page<ModelCatalogEntry> {
  readonly providerId: string;
  readonly providerType:
    "openrouter" | "openrouter-eu" | "openai" | "anthropic" | "xai" | "bedrock";
}

export interface CreateProjectModelProviderInput {
  readonly key: string;
  readonly displayName: string;
  readonly providerType:
    "openrouter" | "openrouter-eu" | "openai" | "anthropic" | "xai" | "bedrock";
  readonly apiKey: string;
}

export interface RotateProjectModelProviderCredentialInput {
  readonly apiKey: string;
}

export interface CreateProjectSandboxProviderInput {
  readonly key: string;
  readonly displayName: string;
  readonly providerType: SandboxProviderType;
  readonly apiKey: string;
  /** boxd accepts "fra" (default) or "nyc". Daytona accepts its own target names. */
  readonly target?: string | null;
  readonly restrictedEgress?: {
    readonly allowedDomains: readonly string[];
    readonly allowedCidrs: readonly string[];
  };
}

export interface RotateProjectSandboxProviderCredentialInput {
  readonly apiKey: string;
}

export interface UpdateProjectSandboxProviderConfigurationInput {
  /** boxd accepts "fra" (default) or "nyc". Daytona accepts its own target names. */
  readonly target: string | null;
  readonly restrictedEgress: {
    readonly allowedDomains: readonly string[];
    readonly allowedCidrs: readonly string[];
  };
}

export interface CreateEventWebhookInput {
  readonly displayName: string;
  readonly endpointUrl: string;
  /** Standard Webhooks secret (`whsec_` + base64 of 24–64 random bytes). Write-only. */
  readonly signingSecret: string;
  /** Exact kinds or family wildcards such as `run.*`; null delivers every event. */
  readonly eventKinds?: readonly string[] | null;
  /** Adds message text to `message.created` events. Off by default. */
  readonly includeMessageContent?: boolean;
  /** `now` (default) skips existing events; `beginning` replays project history. */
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
  /** Seconds the previous secret keeps signing too (0–604800, default 86400). */
  readonly previousCredentialTtlSeconds?: number;
}

export interface EventWebhookPage extends Page<EventWebhook> {
  readonly credentialEncryptionConfigured: boolean;
  /** True only on development servers that accept `http://` and private-network endpoints. */
  readonly privateNetworkEndpointsAllowed: boolean;
}

/** Message text attached to `message.created` when the webhook opts in. */
export interface EventWebhookMessage {
  readonly id: string;
  readonly runId: string;
  readonly role: string;
  readonly content: string;
}

/**
 * Prompt suggestion text attached to `run.suggestion_created` when the
 * webhook opts in to message content and the run is still its session's
 * latest.
 */
export interface EventWebhookSuggestion {
  readonly runId: string;
  readonly text: string;
}

export interface EventWebhookEvent extends ProductEvent {
  readonly message?: EventWebhookMessage;
  readonly suggestion?: EventWebhookSuggestion;
}

/** The JSON body of every event webhook delivery. */
export interface EventWebhookBatch {
  readonly type: "oao.events";
  readonly timestamp: string;
  readonly data: {
    readonly webhookId: string;
    readonly organizationId: string;
    readonly projectId: string;
    /** Equals the `webhook-id` header and stays the same when a batch is retried. */
    readonly batchId: string;
    /** Project position before this batch (exclusive). */
    readonly fromPosition: string;
    readonly throughPosition: string;
    /** Opaque cursor for `throughPosition`, compatible with SSE `Last-Event-ID`. */
    readonly cursor: string;
    readonly events: readonly EventWebhookEvent[];
  };
}

export interface SandboxProviderPage extends Page<ProjectSandboxProvider> {
  readonly credentialEncryptionConfigured: boolean;
}

export interface SandboxSnapshotList {
  readonly data: readonly SandboxSnapshotEntry[];
  readonly providerId: string;
  readonly providerType: SandboxProviderType;
}

export interface CreateProjectStorageProviderInput {
  readonly key: string;
  readonly displayName: string;
  readonly providerType: "s3";
  readonly endpoint: string | null;
  readonly region: string;
  readonly bucket: string;
  readonly prefix: string | null;
  readonly forcePathStyle: boolean;
  readonly setDefault?: boolean;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly sessionToken?: string;
}

export interface RotateProjectStorageProviderCredentialInput {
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

export interface SessionWorkspaceFileDownload {
  readonly name: string;
  readonly path: string;
  readonly contentType: string;
  readonly sizeBytes: number;
  readonly bytes: Uint8Array;
}

export interface CreateAgentInput {
  readonly key?: string;
  readonly name: string;
  readonly description?: string;
  readonly initialConfig?: PublishAgentVersionInput;
}

export interface RunFileInput {
  readonly name: string;
  readonly contentType: string;
  readonly dataBase64: string;
}

type NonEmptyRunFiles = readonly [RunFileInput, ...RunFileInput[]];

type InitialSessionContent =
  | {
      readonly initialMessage: string;
      readonly files?: readonly RunFileInput[];
    }
  | { readonly initialMessage?: never; readonly files: NonEmptyRunFiles };

/**
 * Lets the model calls of a session share the provider's prompt cache with
 * other sessions that send the same key.
 */
export interface SessionPromptCacheInput {
  /** Cache and routing key: 1 to 64 printable ASCII characters without spaces. */
  readonly key: string;
  /**
   * How many characters (JavaScript string length) at the start of
   * `initialMessage` are the same for every session with this key: at most the
   * target model preset's `maxPromptCachePrefixChars` (default 400,000;
   * configurable up to 2,000,000). Above 0, `initialMessage` may hold this
   * many characters plus up to 100,000 after them; without it the limit is
   * 100,000 in all.
   */
  readonly prefixChars?: number;
}

export type CreateSessionInput = (
  | {
      readonly agentId: string;
      readonly agentVersionId?: string;
      readonly title?: string;
    }
  | {
      readonly agentId?: never;
      readonly agentVersionId: string;
      readonly title?: string;
    }
) &
  InitialSessionContent & {
    readonly promptCache?: SessionPromptCacheInput;
  };

export type RunContentInput =
  | {
      readonly message: string;
      readonly redactedInput?: never;
      readonly files?: readonly RunFileInput[];
    }
  | {
      readonly message?: never;
      readonly redactedInput: string;
      readonly files?: readonly RunFileInput[];
    }
  | {
      readonly message?: never;
      readonly redactedInput?: never;
      readonly files: NonEmptyRunFiles;
    };

export type RunInput = RunContentInput & {
  /**
   * Delivery policy when the session already has an active or queued run.
   * Defaults to `"reject"` (`409 conflict`). `"steer"` delivers into the active
   * run at its next turn boundary, `"queue"` appends a follow-up run, and
   * `"interrupt"` requests cancellation of the active run and queues a
   * high-priority replacement run.
   */
  readonly mode?: RunSubmissionMode;
  /**
   * When `mode` is `"steer"` and the active run is waiting on a tool approval,
   * setting this to `true` denies pending approvals after the steering message
   * is queued so the run resumes immediately with the new instruction.
   * Requires `approval:resolve`.
   */
  readonly cancelPendingApprovals?: boolean;
};

export type SubmitRunResult = Run & {
  /** Present when `mode: "steer"` attached the submission to an active run. */
  readonly steeringMessage?: RunSteeringMessage;
  /** Present when `mode: "interrupt"` requested cancellation of an active run. */
  readonly interruptedRunId?: string;
};

export type RunMessageInput = RunContentInput & {
  /** Delivery mode against the target run. Defaults to `"steer"`. */
  readonly mode?: RunMessageMode;
  /**
   * What to do if the target run is already settled or settles before the
   * steering message joins. Defaults to `"reject"`; `"create_run"` promotes
   * the message to a new queued run on the same session.
   */
  readonly onSettled?: RunMessageOnSettled;
  /**
   * When `mode` is `"steer"` and the target run is waiting on a tool approval,
   * setting this to `true` denies pending approvals after the steering message
   * is queued so the run resumes immediately. Requires `approval:resolve`.
   */
  readonly cancelPendingApprovals?: boolean;
};

export type SendRunMessageResult = RunSteeringMessage & {
  /** Present when the message was promoted to a new run (`interrupt` or `onSettled: "create_run"`). */
  readonly run?: Run;
};

/** Response from creating a session and its first queued run atomically. */
export interface CreatedSession {
  readonly id: string;
  readonly organizationId: string;
  readonly projectId: string;
  readonly threadId: string;
  readonly agentVersionId: string;
  readonly status: Run["state"];
  readonly createdAt: string;
  readonly lastActivityAt: string;
  readonly latestRunId: string;
  readonly run: Run;
  /**
   * The agent, delegate, and Skill versions this session tree runs. Absent
   * only when an idempotent retry replays a response from an OAO release
   * that did not record them.
   */
  readonly resolvedVersions?: SessionVersionResolution;
}

/**
 * A session as `getSession` returns it. The section fields (`runs`,
 * `transcript`, `timeline`, `pendingWork`, `delegations`, `skills`, `debug`)
 * are present only when requested, and always when `include` is omitted.
 */
export type SessionDetail = Session & {
  readonly runs?: readonly Run[];
  readonly transcript?: readonly Readonly<Record<string, unknown>>[];
  readonly steeringMessages?: readonly RunSteeringMessage[];
  readonly timeline?: readonly Readonly<Record<string, unknown>>[];
  readonly pendingWork?: readonly Readonly<Record<string, unknown>>[];
  readonly delegations?: readonly Readonly<Record<string, unknown>>[];
  readonly skills?: readonly Readonly<Record<string, unknown>>[];
  readonly debug?: Readonly<Record<string, unknown>>;
  /**
   * The agent, delegate, and Skill versions fixed when the session tree
   * started; null for sessions that started before OAO recorded them.
   */
  readonly resolvedVersions: SessionVersionResolution | null;
  /**
   * The predicted next user message of the session's latest run, for agent
   * versions with `promptSuggestions`. Null when that run has none: it did
   * not complete or the model wrote no suggestion.
   */
  readonly suggestion: SessionSuggestion | null;
};

/** A prompt suggestion and the run it follows. */
export interface SessionSuggestion {
  readonly runId: string;
  readonly text: string;
}

export interface DelegationMessageResult {
  readonly delegationId: string;
  readonly childSessionId: string;
  readonly childRunId: string;
  readonly status: "queued";
}

export interface RunTimelineEntry {
  readonly entrySequence: string;
  readonly entryType: string;
  readonly startedAt: string;
  readonly completedAt: string | null;
  readonly safeDetail: Readonly<Record<string, unknown>>;
}

export interface AuditEntry {
  readonly id: string;
  readonly organizationId: string;
  readonly projectId: string;
  readonly principalId: string | null;
  readonly action: string;
  readonly resourceType: string;
  readonly resourceId: string | null;
  readonly safeDetail: Readonly<Record<string, unknown>>;
  readonly occurredAt: string;
}

export interface AuditExport {
  readonly artifactRef: string;
  readonly contentType: string;
  readonly expiresAt?: string;
}

export interface ToolClaim {
  readonly fence: string;
}

export interface ToolResultSubmission {
  readonly outcome: "submitted" | "replayed";
  readonly normalizedFailure?: {
    readonly code: "invalid_tool_result";
    readonly path: string;
  };
}

export interface ProjectEventFrame {
  readonly id: string;
  readonly event: string;
  readonly data: ProductEvent;
}

export interface PaginationOptions {
  readonly cursor?: string;
  readonly limit?: number;
}

export interface RequestOptions {
  readonly signal?: AbortSignal;
}

export interface GetSessionOptions extends RequestOptions {
  /**
   * The sections to return; `"none"` returns only the session header.
   * Omitted, every section is returned. To follow a run until it settles,
   * use `getRun`, `waitForRun`, the event stream, or webhooks instead.
   */
  readonly include?: readonly SessionDetailSection[] | "none";
}

export interface WriteOptions extends RequestOptions {
  readonly idempotencyKey: string;
}

export interface ProjectEventStreamOptions extends RequestOptions {
  readonly lastEventId?: string;
  /**
   * Where to begin when `lastEventId` is not set: `"beginning"` (default)
   * replays from position 0, and `"now"` starts at the project's current head.
   */
  readonly from?: EventStreamFrom;
  readonly reconnect?: boolean;
  readonly reconnectDelayMs?: number;
}
export type {
  SentryStatus,
  SentryInput,
  SentryAuthorization,
  SentryExchange,
  SentryChoices,
  SentryTestResult,
  ObservabilityType,
  ObservabilityLevel,
} from "@oao/contracts";

export type { FileReference } from "@oao/contracts";
export interface FileDelivery {
  readonly apiOrigin: string;
  readonly fileId: string;
  readonly token: string;
  readonly signal?: AbortSignal;
}
