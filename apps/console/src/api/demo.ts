import {
  COMPLETIONS_AGENT_ID,
  type CompletionDetail,
  type CompletionListOptions,
  type CompletionSummary,
  BOXD_MACHINE_PRESETS,
  MAX_SANDBOX_RETENTION_MINUTES,
  DEFAULT_BOXD_REGION,
  boxdConfigurationError,
  CONFIGURATION_BACKUP_FORMAT,
  CONFIGURATION_BACKUP_FORMAT_VERSION,
  MODEL_PRESET_MAX_PROMPT_CACHE_PREFIX_CHARS_MAX,
  PROMPT_CACHE_TTLS,
  canonicalMcpOrigin,
  checkConfigurationBackupReferences,
  configurationBackupCounts,
  isOpenRouterProviderType,
  mcpDestinationContains,
  mcpResourceDestination,
  parseConfigurationBackup,
  parseConfigurationRestoreInput,
  parseSentryInput,
  type SentryStatus,
  type SentryInput,
  parseCreateEventWebhookInput,
  parseRotateEventWebhookCredentialInput,
  parseUpdateEventWebhookInput,
  type ConfigurationBackupProject,
  type ModelGenerationSettings,
  type ModelProviderType,
  type ProductEvent,
  type PromptCacheTtl,
  type SessionResolvedAgentVersion,
  type SessionResolvedDelegate,
  type SessionResolvedSkill,
} from "@oao/contracts";
import { configurationBackupProblem } from "../configuration-backup";
import type {
  AgentDelegate,
  AgentDetail,
  AgentSummary,
  AgentVersionConfig,
  AgentVersionView,
  ApiKeySummary,
  ConfigurationBackup,
  ConfigurationRestoreCredentialKind,
  ConfigurationRestorePlan,
  ConfigurationRestoreResult,
  ConsoleApi,
  CreateApiKeyInput,
  CreateEventWebhookInput,
  CreateModelProviderInput,
  CreateModelPresetInput,
  ModelPresetLimits,
  ModelPresetPrice,
  ProjectUsageDashboard,
  ProjectUsageDashboardQuery,
  SessionUsage,
  SetModelPresetLimitsInput,
  SetModelPresetPriceInput,
  CreateSandboxProviderInput,
  CreateSkillInput,
  CreateStorageProviderInput,
  CreatedApiKey,
  EventConnection,
  EventWebhook,
  EventWebhookList,
  ListFilters,
  ModelCatalogEntry,
  ModelPreset,
  PageResult,
  PendingWork,
  ProjectContext,
  ProjectModelProvider,
  ProjectSandboxProvider,
  ProjectStorageProvider,
  RotateEventWebhookCredentialInput,
  RunFileUpload,
  SessionDetail,
  SessionVersionResolution,
  SkillDetail,
  SkillDraft,
  SkillFileInput,
  SkillSummary,
  SettingsData,
  StorageObjectEntry,
  StorageObjectList,
  UpdateEventWebhookInput,
  UpdateSandboxProviderConfigurationInput,
  McpServer,
  McpServerUsage,
  RemoveMcpServerResult,
  McpCredential,
  McpCredentialPolicy,
  McpToolset,
} from "./types";
import { ConsoleRequestError } from "./errors";

const ORG_ID = "11111111-1111-4111-8111-111111111111";
const PROJECT_ID = "22222222-2222-4222-8222-222222222222";
const principalId = "33333333-3333-4333-8333-333333333333";
const OPENROUTER_PROVIDER_ID = "55555555-5555-4555-8555-555555555555";
const ANTHROPIC_PROVIDER_ID = "56565656-5656-4565-8565-565656565656";
const XAI_PROVIDER_ID = "57575757-5757-4575-8575-575757575757";
const BEDROCK_PROVIDER_ID = "58585858-5858-4585-8585-585858585858";
const DAYTONA_PROVIDER_ID = "66666666-6666-4666-8666-666666666666";
const DAYTONA_SNAPSHOT_ID = "77777777-7777-4777-8777-777777777777";
const DAYTONA_LARGE_SNAPSHOT_ID = "78787878-7878-4787-8787-787878787878";
const CONVEX_WEBHOOK_ID = "99999999-9999-4999-8999-999999999999";
const SONNET_PRESET_ID = "45454545-4545-4545-8545-454545454545";
/** Serialized project position the demo pretends has been committed. */
const DEMO_COMMITTED_POSITION = 1284;
const MAX_EVENT_WEBHOOKS_PER_PROJECT = 20;

function demoRunFiles(files: readonly RunFileUpload[], messageId: string) {
  return files.map((file, index) => ({
    id: `${messageId}-file-${index + 1}`,
    name: file.name,
    contentType: file.contentType,
    sizeBytes:
      Math.floor((file.dataBase64.length * 3) / 4) -
      (file.dataBase64.endsWith("==")
        ? 2
        : file.dataBase64.endsWith("=")
          ? 1
          : 0),
    sha256: "demo",
  }));
}

const supportConfig: AgentVersionConfig = {
  systemPrompt:
    "You are a careful support operations agent. Verify the customer and summarize only the information needed to resolve the request. Never disclose secrets or internal reasoning.",
  modelPreset: "claude-sonnet-4-6-zdr-v1",
  tools: [
    {
      name: "lookup_customer",
      description: "Find a customer record by a safe external identifier.",
      owner: "platform",
      approval: "never",
      inputSchema: {
        type: "object",
        properties: { customer_ref: { type: "string" } },
        required: ["customer_ref"],
      },
      outputSchema: {
        type: "object",
        properties: { found: { type: "boolean" } },
        required: ["found"],
      },
    },
    {
      name: "issue_refund",
      description:
        "Request a refund through the caller-owned billing workflow.",
      owner: "caller",
      approval: "always",
      inputSchema: {
        type: "object",
        properties: {
          amount: { type: "number" },
          currency: { type: "string" },
        },
        required: ["amount", "currency"],
      },
      outputSchema: {
        type: "object",
        properties: { accepted: { type: "boolean" } },
        required: ["accepted"],
      },
    },
  ],
  harnessOperations: [
    {
      key: "extract_shipment",
      description:
        "Inspect the available shipment documents when a structured shipment record is needed.",
      instructions:
        "Read the materialized shipment documents from the shared workspace. Activate any relevant Agent-level Skill, verify each extracted fact, and return only the structured result.",
      resultSchema: {
        type: "object",
        properties: {
          shipmentReference: { type: "string" },
          confidence: { type: "number" },
        },
        required: ["shipmentReference", "confidence"],
        additionalProperties: false,
      },
      timeoutMs: 120_000,
    },
  ],
  sandbox: {
    enabled: true,
    provider: "daytona-primary",
    snapshotId: DAYTONA_SNAPSHOT_ID,
    network: "restricted",
    capabilities: ["filesystem_read", "filesystem_write", "shell", "browser"],
  },
  limits: { maxTurns: 32, timeoutMs: 300_000 },
};

/** A session lists the pinned agent version's tools, without their schemas. */
function sessionTools(config: AgentVersionConfig): SessionDetail["tools"] {
  return config.tools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    owner: tool.owner,
    approval: tool.approval,
  }));
}

/** The sandbox fields a coordinator and its delegates must share. */
function demoSandboxPolicy(sandbox: AgentVersionConfig["sandbox"]): string {
  return JSON.stringify({
    enabled: sandbox.enabled,
    provider: sandbox.provider,
    snapshotId: sandbox.snapshotId ?? null,
    retentionMinutes: sandbox.retentionMinutes,
    network: sandbox.network,
  });
}

/** An agent's latest published version; drafts have none to follow. */
function demoPublishedVersion(
  agent: AgentDetail,
): AgentVersionView | undefined {
  if (agent.status !== "published" || agent.latestVersionId == null)
    return undefined;
  return agent.versions.find((version) => version.id === agent.latestVersionId);
}

const agentsSeed: AgentDetail[] = [
  {
    id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    name: "Support operator",
    key: "support-operator",
    description:
      "Resolves customer requests with approval-gated billing actions.",
    model: "claude-sonnet-4-6-zdr-v1",
    status: "published",
    version: 3,
    latestVersionId: "aaaaaaa3-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    sandbox: supportConfig.sandbox,
    createdAt: "2026-08-12T08:40:00.000Z",
    updatedAt: "2026-08-20T07:18:00.000Z",
    versions: [
      {
        id: "aaaaaaa3-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        version: 3,
        contentHash: "8fd2e5d2bfe74a12",
        createdAt: "2026-08-20T07:18:00.000Z",
        createdBy: "Demo Operator",
        // Its sessions show what the agent says before each tool call live.
        config: { ...supportConfig, publishTextBeforeToolCalls: true },
      },
      {
        id: "aaaaaaa2-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        version: 2,
        contentHash: "e2804314b2df993d",
        createdAt: "2026-08-17T16:04:00.000Z",
        createdBy: "Demo Operator",
        config: supportConfig,
      },
      {
        id: "aaaaaaa1-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        version: 1,
        contentHash: "f827b8f782e0396c",
        createdAt: "2026-08-12T08:40:00.000Z",
        createdBy: "Demo Operator",
        config: { ...supportConfig, tools: supportConfig.tools.slice(0, 1) },
      },
    ],
  },
  {
    id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
    name: "Document analyst",
    key: "document-analyst",
    description: "Extracts structured facts from uploaded documents.",
    model: "claude-sonnet-4-6-zdr-v1",
    status: "published",
    version: 5,
    latestVersionId: "bbbbbbb5-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
    sandbox: supportConfig.sandbox,
    createdAt: "2026-08-02T10:00:00.000Z",
    updatedAt: "2026-08-19T15:42:00.000Z",
    versions: [
      {
        id: "bbbbbbb5-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
        version: 5,
        contentHash: "9c9dd72a233c0b85",
        createdAt: "2026-08-19T15:42:00.000Z",
        createdBy: "Maya Chen",
        config: {
          ...supportConfig,
          systemPrompt:
            "Extract verifiable facts from provided documents. Cite the source page. Do not infer missing values.",
          modelPreset: "claude-sonnet-4-6-zdr-v1",
          tools: [],
          // Its completed session shows the suggested next message.
          promptSuggestions: true,
        },
      },
    ],
  },
  {
    id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
    name: "Order triage",
    key: "order-triage",
    description: "Classifies incoming orders and routes exceptions.",
    model: "claude-sonnet-4-6-zdr-v1",
    status: "draft",
    version: 1,
    latestVersionId: "ccccccc1-cccc-4ccc-8ccc-cccccccccccc",
    sandbox: supportConfig.sandbox,
    createdAt: "2026-08-19T09:12:00.000Z",
    updatedAt: "2026-08-19T09:12:00.000Z",
    versions: [
      {
        id: "ccccccc1-cccc-4ccc-8ccc-cccccccccccc",
        version: 1,
        contentHash: "15302b77e958df18",
        createdAt: "2026-08-19T09:12:00.000Z",
        createdBy: "Demo Operator",
        config: {
          ...supportConfig,
          systemPrompt:
            "Classify incoming orders into standard, exception, or needs review.",
          modelPreset: "claude-sonnet-4-6-zdr-v1",
        },
      },
    ],
  },
];

const skillsSeed: SkillDetail[] = [
  {
    id: "44444444-4444-4444-8444-444444444444",
    key: "shipment-intake",
    displayName: "Shipment Intake",
    latestVersionId: "44444444-4444-4444-8444-444444444445",
    version: 1,
    name: "shipment-intake",
    description:
      "Process shipment documents using the approved intake sequence.",
    contentHash: "4".repeat(64),
    status: "active",
    fileCount: 0,
    disabledAt: null,
    versionIds: ["44444444-4444-4444-8444-444444444445"],
    createdAt: "2026-08-18T09:00:00.000Z",
    updatedAt: "2026-08-18T09:00:00.000Z",
    versions: [
      {
        id: "44444444-4444-4444-8444-444444444445",
        skillId: "44444444-4444-4444-8444-444444444444",
        version: 1,
        name: "shipment-intake",
        description:
          "Process shipment documents using the approved intake sequence.",
        instructions:
          "Identify the customer, load their instructions, analyze the files, and request approval before creating records.",
        contentHash: "4".repeat(64),
        totalBytes: 112,
        status: "active",
        files: [],
        createdAt: "2026-08-18T09:00:00.000Z",
      },
    ],
  },
  {
    id: "44444444-4444-4444-8444-444444444446",
    key: "carrier-codes",
    displayName: "Carrier Codes",
    latestVersionId: "44444444-4444-4444-8444-444444444447",
    version: 1,
    name: "carrier-codes",
    description:
      "Look up canonical carrier and service-level codes for shipment records.",
    contentHash: "5".repeat(64),
    status: "active",
    fileCount: 0,
    disabledAt: null,
    versionIds: ["44444444-4444-4444-8444-444444444447"],
    createdAt: "2026-08-18T09:05:00.000Z",
    updatedAt: "2026-08-18T09:05:00.000Z",
    versions: [
      {
        id: "44444444-4444-4444-8444-444444444447",
        skillId: "44444444-4444-4444-8444-444444444446",
        version: 1,
        name: "carrier-codes",
        description:
          "Look up canonical carrier and service-level codes for shipment records.",
        instructions:
          "Match the carrier name to its canonical code before writing shipment records.",
        contentHash: "5".repeat(64),
        totalBytes: 82,
        status: "active",
        files: [],
        createdAt: "2026-08-18T09:05:00.000Z",
      },
    ],
  },
];

const sessionsSeed: SessionDetail[] = [
  {
    id: "session_01J5QTXE7W9M2R6C4A8K3N1P0V",
    title: "Refund request · Northwind #4831",
    status: "waiting_for_approval",
    agentId: agentsSeed[0]!.id,
    agentName: agentsSeed[0]!.name,
    inputTokens: 2841,
    outputTokens: 612,
    cacheReadTokens: 1536,
    cacheWriteTokens: 704,
    observedCostUsd: 0.0184,
    costProvenance: "provider_observed",
    createdAt: "2026-08-20T07:02:10.000Z",
    lastActivityAt: "2026-08-20T07:05:44.000Z",
    runId: "run_01J5QV1FPZ19TR2D7QXG8B0N6K",
    model: "hosted-sonnet",
    agentVersion: 3,
    startedAt: "2026-08-20T07:02:11.000Z",
    completedAt: null,
    attempt: 1,
    workspaceFiles: [],
    tools: sessionTools(supportConfig),
    skills: [
      {
        skillId: skillsSeed[0]!.id,
        skillVersionId: skillsSeed[0]!.latestVersionId,
        version: 1,
        name: "shipment-intake",
        description:
          "Process shipment documents using the approved intake sequence.",
        contentHash: "4".repeat(64),
        status: "active",
      },
      {
        skillId: skillsSeed[1]!.id,
        skillVersionId: skillsSeed[1]!.latestVersionId,
        version: 1,
        name: "carrier-codes",
        description:
          "Look up canonical carrier and service-level codes for shipment records.",
        contentHash: "5".repeat(64),
        status: "active",
      },
    ],
    delegations: [],
    resolvedVersions: null,
    suggestion: null,
    capabilities: { canCancel: true, canResume: false, canBranchReplay: false },
    events: [
      {
        id: "event-user-1",
        kind: "user",
        source: "message",
        title: "User",
        summary:
          "Customer Northwind #4831 says the expedited shipment was charged twice. Verify the account and prepare the appropriate refund.",
        createdAt: "2026-08-20T07:02:11.000Z",
        durationMs: null,
        status: "success",
      },
      {
        id: "event-runtime-1",
        kind: "assistant",
        source: "runtime",
        title: "run.created",
        summary: "Run queued on the durable thread.",
        createdAt: "2026-08-20T07:02:11.400Z",
        durationMs: null,
        status: "info",
      },
      {
        id: "event-runtime-2",
        kind: "assistant",
        source: "runtime",
        title: "runtime.dispatch admitted",
        summary: "Admitted to the dispatcher under the run admission key.",
        createdAt: "2026-08-20T07:02:11.800Z",
        durationMs: 41,
        status: "info",
        payload: {
          rendered: { admission_key: "run:01J5QV1FPZ19TR2D7QXG8B0N6K" },
          raw: null,
          redacted: true,
          redactionReason:
            "Dispatcher internals are reduced to a safe public key.",
        },
      },
      {
        id: "event-model-1",
        kind: "assistant",
        source: "message",
        title: "Assistant",
        summary:
          "I’ll verify the customer and the duplicate charge before preparing a refund request.",
        createdAt: "2026-08-20T07:02:13.000Z",
        durationMs: 1840,
        status: "success",
        tokens: { input: 1204, output: 91 },
        costUsd: 0.0061,
      },
      {
        id: "event-skill-1",
        kind: "tool",
        source: "activity",
        title: "skill.activated",
        summary:
          "Activated Skill shipment-intake to load its full instructions.",
        createdAt: "2026-08-20T07:02:14.200Z",
        durationMs: 96,
        status: "success",
        payload: {
          rendered: { skill: "shipment-intake", success: true },
          raw: null,
          redacted: true,
          redactionReason:
            "Skill instructions are never copied into public events.",
        },
      },
      {
        id: "event-harness-1",
        kind: "tool",
        source: "activity",
        title: "Harness · extract_shipment",
        summary: "3 model turns · 2 tool steps · validated result",
        createdAt: "2026-08-20T07:02:14.300Z",
        durationMs: 1_612,
        status: "success",
        harness: {
          operationKey: "extract_shipment",
          toolCallId: "tool-call-harness-demo",
          phase: "completed",
          startedAt: "2026-08-20T07:02:14.300Z",
          completedAt: "2026-08-20T07:02:15.912Z",
          taskCharacters: 126,
          timeoutMs: 120_000,
          resultValidated: true,
          modelTurns: 3,
          toolSteps: 2,
          attribution: "partial",
          parallel: {
            groupId: "parallel:tool-call-harness-demo:tool-call-verify-demo",
            count: 2,
            index: 0,
          },
          steps: [
            {
              id: "event-harness-model-1",
              kind: "reasoning",
              title: "Model turn 1",
              summary: "The model completed an internal turn.",
              createdAt: "2026-08-20T07:02:14.320Z",
              durationMs: 284,
              status: "success",
              tokens: { input: 312, output: 44 },
            },
            {
              id: "event-harness-skill",
              kind: "tool",
              title: "Skill activated",
              summary: "shipment-intake",
              createdAt: "2026-08-20T07:02:14.610Z",
              durationMs: 18,
              status: "success",
            },
            {
              id: "event-harness-model-2",
              kind: "reasoning",
              title: "Model turn 2",
              summary: "The model completed an internal turn.",
              createdAt: "2026-08-20T07:02:14.640Z",
              durationMs: 302,
              status: "success",
              tokens: { input: 428, output: 51 },
            },
            {
              id: "event-harness-read",
              kind: "tool",
              title: "read",
              summary: "/workspace/shipments/order-4831.pdf",
              createdAt: "2026-08-20T07:02:14.950Z",
              durationMs: 36,
              status: "success",
            },
            {
              id: "event-harness-model-3",
              kind: "reasoning",
              title: "Model turn 3",
              summary: "The model completed an internal turn.",
              createdAt: "2026-08-20T07:02:15.000Z",
              durationMs: 874,
              status: "success",
              tokens: { input: 516, output: 63 },
            },
          ],
        },
        payload: {
          rendered: {
            operationKey: "extract_shipment",
            phase: "completed",
            toolCallId: "tool-call-harness-demo",
            taskCharacters: 126,
            timeoutMs: 120_000,
            durationMs: 1_612,
            resultValidated: true,
            modelTurns: 3,
            toolSteps: 2,
            parallelGroupId:
              "parallel:tool-call-harness-demo:tool-call-verify-demo",
            parallelCount: 2,
            parallelIndex: 0,
          },
          raw: null,
          redacted: true,
          redactionReason:
            "Harness prompts, structured results, and document contents are not copied into the session read model.",
        },
      },
      {
        id: "event-harness-2",
        kind: "tool",
        source: "activity",
        title: "Harness · verify_shipment",
        summary: "2 model turns · 1 tool step · validated result",
        createdAt: "2026-08-20T07:02:14.350Z",
        durationMs: 1_350,
        status: "success",
        harness: {
          operationKey: "verify_shipment",
          toolCallId: "tool-call-verify-demo",
          phase: "completed",
          startedAt: "2026-08-20T07:02:14.350Z",
          completedAt: "2026-08-20T07:02:15.700Z",
          taskCharacters: 98,
          timeoutMs: 120_000,
          resultValidated: true,
          modelTurns: 2,
          toolSteps: 1,
          attribution: "partial",
          parallel: {
            groupId: "parallel:tool-call-harness-demo:tool-call-verify-demo",
            count: 2,
            index: 1,
          },
          steps: [
            {
              id: "event-verify-model-1",
              kind: "reasoning",
              title: "Model turn 1",
              summary: "The model completed an internal turn.",
              createdAt: "2026-08-20T07:02:14.370Z",
              durationMs: 390,
              status: "success",
              tokens: { input: 298, output: 37 },
            },
            {
              id: "event-verify-bash",
              kind: "tool",
              title: "bash",
              summary: "verify shipment reference",
              createdAt: "2026-08-20T07:02:14.770Z",
              durationMs: 42,
              status: "success",
            },
            {
              id: "event-verify-model-2",
              kind: "reasoning",
              title: "Model turn 2",
              summary: "The model completed an internal turn.",
              createdAt: "2026-08-20T07:02:14.820Z",
              durationMs: 842,
              status: "success",
              tokens: { input: 384, output: 48 },
            },
          ],
        },
        payload: {
          rendered: {
            operationKey: "verify_shipment",
            phase: "completed",
            toolCallId: "tool-call-verify-demo",
            taskCharacters: 98,
            timeoutMs: 120_000,
            durationMs: 1_350,
            resultValidated: true,
            modelTurns: 2,
            toolSteps: 1,
            parallelGroupId:
              "parallel:tool-call-harness-demo:tool-call-verify-demo",
            parallelCount: 2,
            parallelIndex: 1,
          },
          raw: null,
          redacted: true,
          redactionReason:
            "Harness prompts, structured results, and document contents are not copied into the session read model.",
        },
      },
      {
        id: "event-tool-1",
        kind: "tool",
        title: "lookup_customer",
        summary: "Customer record and two matching charges found.",
        createdAt: "2026-08-20T07:02:16.000Z",
        durationMs: 482,
        status: "success",
        payload: {
          rendered: {
            arguments: { customer_ref: "NW-4831" },
            result: {
              matches: 2,
              account_status: "active",
            },
          },
          raw: '{"arguments":{"customer_ref":"NW-4831"},"result":{"matches":2,"account_status":"active"}}',
          redacted: false,
        },
      },
      {
        id: "event-error-1",
        kind: "error",
        title: "Provider request failed",
        summary:
          "Transient upstream timeout. The run remained durable and was scheduled for recovery.",
        createdAt: "2026-08-20T07:02:21.000Z",
        durationMs: 10_004,
        status: "error",
        payload: {
          rendered: {
            code: "upstream_timeout",
            retryable: true,
            authorization: "[REDACTED]",
          },
          raw: null,
          redacted: true,
          redactionReason:
            "Authorization and provider payload are not retained in the public event stream.",
        },
      },
      {
        id: "event-retry-1",
        kind: "retry",
        title: "Attempt 2",
        summary: "Recovered from the durable checkpoint after 2.0 seconds.",
        createdAt: "2026-08-20T07:02:33.000Z",
        durationMs: 2010,
        status: "info",
      },
      {
        id: "event-approval-1",
        kind: "approval",
        title: "Refund approval requested",
        summary: "Approve a USD 84.50 refund to the original payment method.",
        createdAt: "2026-08-20T07:05:44.000Z",
        durationMs: null,
        status: "pending",
        payload: {
          rendered: {
            amount: 84.5,
            currency: "USD",
            destination: "original payment method",
          },
          raw: null,
          redacted: true,
          redactionReason:
            "Sensitive payment identifiers are available only to the authorized caller workflow.",
        },
      },
    ],
  },
  {
    id: "session_01J5PDRS7WZTP4H3F6M2A9B8CX",
    title: "Q3 contract extraction",
    status: "completed",
    agentId: agentsSeed[1]!.id,
    agentName: agentsSeed[1]!.name,
    inputTokens: 12941,
    outputTokens: 1833,
    cacheReadTokens: 8440,
    cacheWriteTokens: 2150,
    observedCostUsd: 0.1042,
    costProvenance: "provider_observed",
    createdAt: "2026-08-19T14:20:00.000Z",
    lastActivityAt: "2026-08-19T14:24:38.000Z",
    runId: "run_01J5PDS4BR20P60BMSAT00W8PV",
    model: "hosted-sonnet",
    agentVersion: 5,
    startedAt: "2026-08-19T14:20:01.000Z",
    completedAt: "2026-08-19T14:24:38.000Z",
    attempt: 1,
    workspaceFiles: [],
    tools: [],
    skills: [],
    delegations: [],
    resolvedVersions: null,
    // Its agent version has prompt suggestions on; the composer offers this.
    suggestion: {
      runId: "run_01J5PDS4BR20P60BMSAT00W8PV",
      text: "Show me the two agreements with ambiguous renewal dates",
    },
    capabilities: { canCancel: false, canResume: false, canBranchReplay: true },
    events: [
      {
        id: "event-user-2",
        kind: "user",
        source: "message",
        title: "User",
        summary:
          "Extract renewal dates, notice periods, and contracting entities from the uploaded Q3 agreements.",
        createdAt: "2026-08-19T14:20:01.000Z",
        durationMs: null,
        status: "success",
      },
      {
        id: "event-tool-2",
        kind: "tool",
        title: "sandbox.read_documents",
        summary: "Read 14 source documents in the isolated sandbox.",
        createdAt: "2026-08-19T14:20:05.000Z",
        durationMs: 137442,
        status: "success",
        payload: {
          rendered: { document_count: 14, pages: 186 },
          raw: null,
          redacted: true,
          redactionReason:
            "Document contents are retained inside the sandbox and artifact boundary.",
        },
      },
      {
        id: "event-assistant-2",
        kind: "assistant",
        source: "message",
        title: "Assistant",
        summary:
          "Extracted 14 agreements. Two renewal dates require human review because the source scans are ambiguous.",
        createdAt: "2026-08-19T14:24:38.000Z",
        durationMs: 8341,
        status: "success",
        tokens: { input: 12941, output: 1833 },
        costUsd: 0.1042,
      },
    ],
  },
  {
    id: "session_01J5NZ9MZW5F2XVZ6QAYXG1C7E",
    title: "Inbound order batch 1182",
    status: "failed",
    agentId: agentsSeed[2]!.id,
    agentName: agentsSeed[2]!.name,
    inputTokens: 920,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    observedCostUsd: null,
    costProvenance: "unavailable",
    createdAt: "2026-08-18T11:08:00.000Z",
    lastActivityAt: "2026-08-18T11:08:15.000Z",
    runId: "run_01J5NZAD4Z3HDBN4P8WCFJ7TQS",
    model: "claude-sonnet-4-6-zdr-v1",
    agentVersion: 1,
    startedAt: "2026-08-18T11:08:01.000Z",
    completedAt: "2026-08-18T11:08:15.000Z",
    attempt: 3,
    workspaceFiles: [],
    tools: sessionTools(supportConfig),
    skills: [],
    delegations: [],
    resolvedVersions: null,
    suggestion: null,
    capabilities: { canCancel: false, canResume: true, canBranchReplay: true },
    events: [
      {
        id: "event-error-3",
        kind: "error",
        title: "Sandbox unavailable",
        summary:
          "The configured sandbox adapter did not become ready before the deadline.",
        createdAt: "2026-08-18T11:08:15.000Z",
        durationMs: 14002,
        status: "error",
        payload: {
          rendered: { code: "sandbox_start_timeout", retryable: true },
          raw: null,
          redacted: true,
          redactionReason:
            "Provider diagnostics were reduced to a safe public error.",
        },
      },
    ],
  },
];

const pendingSeed: PendingWork[] = [
  {
    kind: "approval",
    id: "approval_01J5QV18P0K28X9BG74P5N6M3C",
    runId: sessionsSeed[0]!.runId,
    sessionId: sessionsSeed[0]!.id,
    title: sessionsSeed[0]!.title,
    summary: "Refund USD 84.50 to the original payment method",
    status: "pending",
    createdAt: "2026-08-20T07:05:44.000Z",
    expiresAt: "2026-08-21T07:05:44.000Z",
  },
  {
    kind: "tool",
    id: "toolcall_01J5QWX7K4X2Y0CVB8T9AN13HF",
    runId: "run_01J5QWVXBT7Q4K9D86T2CG1N5M",
    sessionId: "session_01J5QWVZ43W6R1T8P0B9CMX2NK",
    title: "Freight quote · Rotterdam → Ghent",
    toolName: "request_carrier_quote",
    stage: "caller_pending",
    safeArguments: {
      origin: "Rotterdam",
      destination: "Ghent",
      pallets: 6,
      temperature_controlled: false,
    },
    claimedBy: null,
    claimFence: "0",
    createdAt: "2026-08-20T06:44:20.000Z",
    expiresAt: "2026-08-20T08:44:20.000Z",
  },
];

const settingsSeed: SettingsData = {
  organization: {
    id: ORG_ID,
    name: "Example operations",
    slug: "example-operations",
    createdAt: "2026-07-14T09:00:00.000Z",
  },
  projects: [
    {
      id: PROJECT_ID,
      name: "Managed agents",
      slug: "managed-agents",
      createdAt: "2026-07-14T09:00:00.000Z",
      current: true,
    },
    {
      id: "23232323-2323-4232-8232-232323232323",
      name: "Evaluation lab",
      slug: "evaluation-lab",
      createdAt: "2026-08-01T09:00:00.000Z",
      current: false,
    },
  ],
  members: [
    {
      id: principalId,
      name: "Demo Operator",
      subject: "demo.operator@example.test",
      email: "demo.operator@example.test",
      role: "owner",
      scopes: ["*"],
      current: true,
    },
    {
      id: "34343434-3434-4343-8343-343434343434",
      name: "Review Operator",
      subject: "review.operator@example.test",
      email: "review.operator@example.test",
      role: "member",
      scopes: ["agent:read", "session:read", "run:read"],
      current: false,
    },
  ],
  apiKeys: [
    {
      id: "key_1",
      name: "Local integration",
      prefix: "oao_local_…c72f",
      scopes: ["agents:read", "sessions:write"],
      access: "organization",
      lastUsedAt: "2026-08-20T06:51:00.000Z",
    },
  ],
  hosting: [
    {
      service: "API",
      status: "operational",
      region: "local",
      latencyMs: 18,
      checkedAt: "2026-08-20T07:10:00.000Z",
    },
    {
      service: "Runtime worker",
      status: "operational",
      region: "local",
      latencyMs: 24,
      checkedAt: "2026-08-20T07:10:00.000Z",
    },
    {
      service: "PostgreSQL",
      status: "operational",
      region: "local",
      latencyMs: 4,
      checkedAt: "2026-08-20T07:10:00.000Z",
    },
    {
      service: "Sandbox adapter",
      status: "degraded",
      region: "local fake",
      latencyMs: null,
      checkedAt: "2026-08-20T07:10:00.000Z",
    },
  ],
};

/**
 * Deterministic stand-in for the provider catalog. It carries only public
 * metadata; the demo adapter never holds a provider credential.
 */
function demoPromptCacheTtls(
  providerType: ModelProviderType | null | undefined,
  model: string,
  settings?: ModelGenerationSettings | null,
): readonly PromptCacheTtl[] {
  if (!providerType) return [];
  const prefix = `${providerType}/`;
  const catalogId = model.startsWith(prefix)
    ? model.slice(prefix.length)
    : undefined;
  if (!catalogId) return [];
  if (providerType === "anthropic") return ["1h"];
  if (providerType === "bedrock")
    return /claude-(?:haiku|sonnet|opus|fable)-(?:4-(?:[5-9]|[1-9]\d)(?!\d)|[5-9](?:[-.]|$))/iu.test(
      catalogId,
    )
      ? ["1h"]
      : [];
  if (providerType === "openai") {
    if (/^(?:gpt-5\.6-|gpt-6(?:\.[12])?-(?!.*-healthcare))/u.test(catalogId))
      return ["12h"];
    if (
      [
        "gpt-4.1",
        "gpt-5",
        "gpt-5.1",
        "gpt-5.2",
        "gpt-5.4",
        "gpt-5.5",
        "gpt-5.5-pro",
      ].includes(catalogId)
    )
      return ["24h"];
    return [];
  }
  if (isOpenRouterProviderType(providerType)) {
    if (
      !catalogId.endsWith(":batch") &&
      (catalogId.startsWith("anthropic/claude-") ||
        catalogId.startsWith("~anthropic/claude-"))
    )
      return ["1h"];
    if (
      catalogId.startsWith("@preset/") &&
      settings != null &&
      "apiFormat" in settings &&
      settings.apiFormat === "anthropic-messages"
    )
      return ["1h"];
    if (
      !catalogId.endsWith(":batch") &&
      /^openai\/(?:gpt-5\.6-|gpt-6(?:\.[12])?-(?!.*-healthcare))/u.test(
        catalogId,
      )
    )
      return ["12h"];
    return [];
  }
  return [];
}

const modelCatalogSeed: readonly ModelCatalogEntry[] = [
  {
    providerType: "openrouter",
    model: "openrouter/anthropic/claude-sonnet-4.6",
    catalogId: "anthropic/claude-sonnet-4.6",
    name: "Claude Sonnet 4.6",
    contextWindow: 200_000,
    maxOutputTokens: 64_000,
    reasoning: true,
    promptCacheTtls: ["1h"],
    listPrice: {
      inputUsdPerMillion: 3,
      cachedInputUsdPerMillion: 0.3,
      cacheWriteUsdPerMillion: 3.75,
      outputUsdPerMillion: 15,
      longContext: null,
    },
  },
  {
    providerType: "openrouter",
    model: "openrouter/@preset/anthropic-byok",
    catalogId: "@preset/anthropic-byok",
    name: "Preset: Anthropic BYOK",
    contextWindow: null,
    maxOutputTokens: null,
    reasoning: false,
    promptCacheTtls: [],
    suggestedApiFormat: "anthropic-messages",
  },
  {
    providerType: "openrouter",
    model: "openrouter/openai/gpt-5.1",
    catalogId: "openai/gpt-5.1",
    name: "GPT-5.1",
    contextWindow: 400_000,
    maxOutputTokens: 128_000,
    reasoning: true,
    promptCacheTtls: [],
  },
  {
    providerType: "openrouter",
    model: "openrouter/meta-llama/llama-4-maverick",
    catalogId: "meta-llama/llama-4-maverick",
    name: "Llama 4 Maverick",
    contextWindow: 1_048_576,
    maxOutputTokens: 16_384,
    reasoning: false,
    promptCacheTtls: [],
  },
  {
    providerType: "openrouter-eu",
    model: "openrouter-eu/anthropic/claude-sonnet-4.6",
    catalogId: "anthropic/claude-sonnet-4.6",
    name: "Claude Sonnet 4.6",
    contextWindow: 200_000,
    maxOutputTokens: 64_000,
    reasoning: true,
    promptCacheTtls: ["1h"],
  },
  {
    providerType: "openrouter-eu",
    model: "openrouter-eu/mistralai/mistral-medium-3.1",
    catalogId: "mistralai/mistral-medium-3.1",
    name: "Mistral Medium 3.1",
    contextWindow: 131_072,
    maxOutputTokens: null,
    reasoning: false,
    promptCacheTtls: [],
  },
  {
    providerType: "openai",
    model: "openai/gpt-future-demo",
    catalogId: "gpt-future-demo",
    name: "Future model (demo)",
    contextWindow: null,
    maxOutputTokens: null,
    reasoning: false,
    runtimeSupported: false,
    promptCacheTtls: [],
  },
  {
    providerType: "openai",
    model: "openai/gpt-6-astra",
    catalogId: "gpt-6-astra",
    name: "GPT-6 Astra",
    contextWindow: 1_050_000,
    maxOutputTokens: 128_000,
    reasoning: true,
    adaptiveThinking: false,
    thinkingCanBeDisabled: false,
    effortLevels: ["low", "medium", "high", "xhigh", "max"],
    promptCacheTtls: ["12h"],
  },
  {
    providerType: "openai",
    model: "openai/gpt-5.6-terra",
    catalogId: "gpt-5.6-terra",
    name: "GPT-5.6 Terra",
    contextWindow: 1_050_000,
    maxOutputTokens: 128_000,
    reasoning: true,
    promptCacheTtls: ["12h"],
  },
  {
    providerType: "openai",
    model: "openai/gpt-5.1",
    catalogId: "gpt-5.1",
    name: "GPT-5.1",
    contextWindow: 400_000,
    maxOutputTokens: 128_000,
    reasoning: true,
    promptCacheTtls: ["24h"],
  },
  {
    providerType: "anthropic",
    model: "anthropic/claude-sonnet-5",
    catalogId: "claude-sonnet-5",
    name: "Claude Sonnet 5",
    contextWindow: 1_000_000,
    maxOutputTokens: 128_000,
    reasoning: true,
    adaptiveThinking: true,
    thinkingCanBeDisabled: true,
    effortLevels: ["low", "medium", "high", "xhigh", "max"],
    promptCacheTtls: ["1h"],
  },
  {
    providerType: "xai",
    model: "xai/grok-4.6",
    catalogId: "grok-4.6",
    name: "Grok 4.6",
    contextWindow: 500_000,
    maxOutputTokens: null,
    reasoning: true,
    adaptiveThinking: false,
    thinkingCanBeDisabled: false,
    effortLevels: ["low", "medium", "high", "xhigh"],
    promptCacheTtls: [],
  },
  {
    providerType: "bedrock",
    model: "bedrock/eu.anthropic.claude-sonnet-5",
    catalogId: "eu.anthropic.claude-sonnet-5",
    name: "Claude Sonnet 5 (EU)",
    contextWindow: 1_000_000,
    maxOutputTokens: 64_000,
    reasoning: true,
    promptCacheTtls: ["1h"],
  },
];

const modelProvidersSeed: readonly ProjectModelProvider[] = [
  {
    id: OPENROUTER_PROVIDER_ID,
    organizationId: ORG_ID,
    key: "openrouter-primary",
    displayName: "OpenRouter primary",
    providerType: "openrouter",
    credentialConfigured: true,
    credentialFingerprint: demoSecretFingerprint(OPENROUTER_PROVIDER_ID),
    credentialVersion: 1,
    createdByPrincipalId: principalId,
    createdAt: "2026-08-18T11:00:00.000Z",
    updatedAt: "2026-08-18T11:00:00.000Z",
  },
  {
    id: ANTHROPIC_PROVIDER_ID,
    organizationId: ORG_ID,
    key: "anthropic-primary",
    displayName: "Anthropic primary",
    providerType: "anthropic",
    credentialConfigured: true,
    credentialFingerprint: demoSecretFingerprint(ANTHROPIC_PROVIDER_ID),
    credentialVersion: 1,
    createdByPrincipalId: principalId,
    createdAt: "2026-08-18T11:05:00.000Z",
    updatedAt: "2026-08-18T11:05:00.000Z",
  },
  {
    id: XAI_PROVIDER_ID,
    organizationId: ORG_ID,
    key: "xai-primary",
    displayName: "xAI primary",
    providerType: "xai",
    credentialConfigured: true,
    credentialFingerprint: demoSecretFingerprint(XAI_PROVIDER_ID),
    credentialVersion: 1,
    createdByPrincipalId: principalId,
    createdAt: "2026-08-18T11:10:00.000Z",
    updatedAt: "2026-08-18T11:10:00.000Z",
  },
  {
    id: BEDROCK_PROVIDER_ID,
    organizationId: ORG_ID,
    key: "bedrock-primary",
    displayName: "Bedrock primary",
    providerType: "bedrock",
    credentialConfigured: true,
    credentialFingerprint: demoSecretFingerprint(BEDROCK_PROVIDER_ID),
    credentialVersion: 1,
    createdByPrincipalId: principalId,
    createdAt: "2026-08-18T11:15:00.000Z",
    updatedAt: "2026-08-18T11:15:00.000Z",
  },
];

const sandboxProvidersSeed: readonly ProjectSandboxProvider[] = [
  {
    id: DAYTONA_PROVIDER_ID,
    organizationId: ORG_ID,
    key: "daytona-primary",
    displayName: "Daytona primary",
    providerType: "daytona",
    credentialConfigured: true,
    credentialFingerprint: demoSecretFingerprint(DAYTONA_PROVIDER_ID),
    credentialVersion: 1,
    target: null,
    restrictedEgress: {
      allowedDomains: ["*.example.com"],
      allowedCidrs: [],
    },
    createdByPrincipalId: principalId,
    createdAt: "2026-08-18T11:10:00.000Z",
    updatedAt: "2026-08-18T11:10:00.000Z",
  },
];

/** Stored webhook state; the signing secret itself is never kept. */
type DemoEventWebhook = Omit<
  EventWebhook,
  "status" | "pendingEvents" | "cursor"
>;

const eventWebhooksSeed: readonly DemoEventWebhook[] = [
  {
    id: CONVEX_WEBHOOK_ID,
    organizationId: ORG_ID,
    projectId: PROJECT_ID,
    displayName: "Convex receiver",
    endpointUrl: "https://example.convex.site/oao/events",
    enabled: true,
    disabledReason: null,
    eventKinds: ["run.*", "message.created"],
    includeMessageContent: true,
    credentialConfigured: true,
    credentialFingerprint: demoSecretFingerprint(CONVEX_WEBHOOK_ID),
    credentialVersion: 1,
    previousCredentialExpiresAt: null,
    deliveredPosition: String(DEMO_COMMITTED_POSITION),
    consecutiveFailures: 0,
    nextAttemptAt: "2026-08-20T15:26:25.000Z",
    lastAttemptAt: "2026-08-20T15:26:24.000Z",
    lastSuccessAt: "2026-08-20T15:26:24.000Z",
    lastFailureAt: null,
    lastResponseStatus: 200,
    lastErrorCode: null,
    createdByPrincipalId: principalId,
    createdAt: "2026-08-18T11:30:00.000Z",
    updatedAt: "2026-08-18T11:30:00.000Z",
  },
];

/** Stands in for the API's sha256 fingerprint without keeping the secret. */
function demoSecretFingerprint(secret: string): string {
  let high = 0x811c9dc5;
  let low = 0x01000193;
  for (let index = 0; index < secret.length; index += 1) {
    const code = secret.charCodeAt(index);
    high = Math.imul(high ^ code, 0x01000193) >>> 0;
    low = Math.imul(low ^ code, 0x5bd1e995) >>> 0;
  }
  const hex = (value: number) => value.toString(16).padStart(8, "0");
  return `${hex(high)}${hex(low)}`.slice(0, 12);
}

function demoEventCursor(position: string): string {
  return btoa(`v1:${position}`)
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/u, "");
}

/** Mirrors the API's endpoint check, including its development-only escape hatch. */
function demoWebhookEndpointError(
  value: string,
  allowPrivateNetwork: boolean,
): string | undefined {
  const url = new URL(value);
  if (allowPrivateNetwork)
    return url.protocol === "https:" || url.protocol === "http:"
      ? undefined
      : "Webhook endpoint must use HTTPS";
  if (url.protocol !== "https:") return "Webhook endpoint must use HTTPS";
  const host = url.hostname.replace(/^\[|\]$/gu, "").toLowerCase();
  const privateIpv4 =
    /^\d{1,3}(\.\d{1,3}){3}$/u.test(host) &&
    /^(0|10|127)\.|^169\.254\.|^172\.(1[6-9]|2\d|3[01])\.|^192\.168\./u.test(
      host,
    );
  const privateIpv6 =
    host.includes(":") &&
    (host === "::" || host === "::1" || /^(f[cd]|fe[89ab])/u.test(host));
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    privateIpv4 ||
    privateIpv6
  )
    return "Webhook endpoint must not target a private network";
  return undefined;
}

/** Stands in for a server-computed SHA-256 content hash. */
function demoContentHash(seed: string): string {
  let hex = "";
  for (let lane = 0; hex.length < 64; lane += 1)
    hex += demoSecretFingerprint(`${lane}:${seed}`);
  return hex.slice(0, 64);
}

/** What a project already holds, phrased like the API's restore conflict. */
function demoProjectContents(project: ConfigurationBackupProject): string[] {
  return (
    [
      [project.agents.length, "agent"],
      [project.skills.length, "Skill"],
      [project.modelPresets.length, "model preset"],
      [project.mcpToolsets.length, "MCP toolset"],
      [project.eventWebhooks.length, "event webhook"],
    ] as const
  )
    .filter(([count]) => count > 0)
    .map(([count, noun]) => `${count} ${noun}${count === 1 ? "" : "s"}`);
}

/** Validates a backup request body and fails with the API's message. */
function demoParseBackup<T>(parse: () => T): T {
  try {
    return parse();
  } catch (error) {
    throw new Error(configurationBackupProblem(error), { cause: error });
  }
}

const modelPresetsSeed: readonly ModelPreset[] = [
  {
    // Distinct from every Skill ID: a configuration backup requires unique IDs.
    id: SONNET_PRESET_ID,
    organizationId: ORG_ID,
    projectId: PROJECT_ID,
    key: "claude-sonnet-4-6-zdr-v1",
    displayName: "Claude Sonnet 4.6 (zero retention)",
    origin: "project",
    providerId: OPENROUTER_PROVIDER_ID,
    providerType: "openrouter",
    model: "openrouter/anthropic/claude-sonnet-4.6",
    routing: {
      zeroDataRetention: true,
      dataCollection: "deny",
      allowFallbacks: false,
      providerAllowlist: ["anthropic"],
    },
    settings: null,
    hosted: true,
    available: true,
    createdByPrincipalId: principalId,
    createdAt: "2026-08-18T11:20:00.000Z",
  },
];

export interface DemoApiOptions {
  readonly scenario?: "default" | "empty" | "error";
  readonly eventDelayMs?: number;
  /** Mirrors a development server that accepts http:// and private endpoints. */
  readonly privateNetworkEndpointsAllowed?: boolean;
}

export class DemoConsoleApi implements ConsoleApi {
  #agents = structuredClone(agentsSeed);
  /**
   * Deleted agents leave every list, but their immutable versions stay
   * pinnable, as the API archives the definition and keeps its versions.
   */
  #deletedAgents: AgentDetail[] = [];
  #skills = structuredClone(skillsSeed);
  #mcpServers: McpServer[] = [];
  #mcpCredentials: McpCredential[] = [];
  #mcpPolicies: McpCredentialPolicy[] = [];
  #mcpToolsets: McpToolset[] = [];
  #skillDrafts: SkillDraft[] = [];
  #skillFiles = new Map<string, readonly SkillFileInput[]>();
  #apiKeys = structuredClone(settingsSeed.apiKeys) as ApiKeySummary[];
  #projects = structuredClone(
    settingsSeed.projects,
  ) as SettingsData["projects"][number][];
  #members = structuredClone(
    settingsSeed.members,
  ) as SettingsData["members"][number][];
  #modelPresets = structuredClone(modelPresetsSeed) as ModelPreset[];
  #modelPresetLimits: ModelPresetLimits[] = [];
  #modelPresetPrices: ModelPresetPrice[] = [
    {
      id: "44444444-4444-4444-8444-000000000901",
      presetId: SONNET_PRESET_ID,
      inputUsdPerMillion: 3,
      cachedInputUsdPerMillion: 0.3,
      cacheWriteUsdPerMillion: 3.75,
      outputUsdPerMillion: 15,
      longContext: null,
      validFrom: "2026-01-01T00:00:00.000Z",
      createdByPrincipalId: principalId,
      createdAt: "2026-01-01T00:00:00.000Z",
    },
  ];
  #modelProviders = structuredClone(
    modelProvidersSeed,
  ) as ProjectModelProvider[];
  #sandboxProviders = structuredClone(
    sandboxProvidersSeed,
  ) as ProjectSandboxProvider[];
  #storageProviders: ProjectStorageProvider[] = [];
  #eventWebhooks = structuredClone(eventWebhooksSeed) as DemoEventWebhook[];
  /**
   * Configuration restored into a project, by project ID. The demo keeps the
   * backup's IDs; the server gives every restored row a new one.
   */
  #restoredConfiguration = new Map<string, ConfigurationBackupProject>();
  /**
   * Every version of a restored MCP server or credential policy, by its ID.
   * The demo shows only the latest one, but restored toolsets and agents may
   * still use older versions, so a later backup must include them all.
   */
  #restoredMcpServerVersions = new Map<
    string,
    ConfigurationBackup["mcpServers"][number]["versions"]
  >();
  #restoredMcpPolicyVersions = new Map<
    string,
    ConfigurationBackup["mcpCredentialPolicies"][number]["versions"]
  >();
  /** Restored archived model providers: hidden, but restored presets keep them. */
  #archivedModelProviders: ConfigurationBackup["modelProviders"] = [];
  #completions = (
    ["completed", "failed", "cancelled", "interrupted", "completed"] as const
  ).map((status, index): CompletionDetail => {
    const stored = index !== 4;
    const start = Date.now() - (index + 1) * 600000;
    const completed = status === "completed";
    const json = index === 0;
    return {
      id: `chatcmpl-0000000${index}-0000-4000-8000-00000000000${index}`,
      status,
      startedAt: new Date(start).toISOString(),
      completedAt:
        status === "interrupted" ? null : new Date(start + 1900).toISOString(),
      streamed: index === 2,
      format: json ? "json_schema" : "text",
      contentStored: stored,
      preview: stored ? "The order arrives on 12 May." : null,
      modelPreset: "global-small-v1",
      providerModel: "openrouter/@preset/global-small",
      inputTokens: completed ? 412 : null,
      outputTokens: completed ? 188 : null,
      costMicrounits: completed ? 700 : null,
      createdByPrincipalId: "33333333-3333-4333-8333-333333333333",
      apiKeyName: "Backend",
      finishReason: completed ? "stop" : null,
      failureCode:
        status === "failed"
          ? "timeout"
          : status === "cancelled"
            ? "cancelled"
            : null,
      parsedJson: json ? true : null,
      messages: stored
        ? [
            { role: "system", content: "Extract the delivery date." },
            { role: "user", content: "The order arrives on 12 May." },
          ]
        : null,
      outputText:
        !stored || status === "interrupted" || status === "failed"
          ? null
          : json
            ? '{"date":"12 May"}'
            : "12",
      responseFormat: json
        ? {
            type: "json_schema",
            json_schema: {
              name: "delivery",
              strict: true,
              schema: {
                type: "object",
                properties: { date: { type: "string" } },
                required: ["date"],
                additionalProperties: false,
              },
            },
          }
        : null,
      settings: stored ? { max_tokens: 1024 } : null,
      metadata: stored ? { feature: "delivery" } : null,
      endUser: null,
    };
  });

  #sessions = structuredClone(sessionsSeed);
  #pending = structuredClone(pendingSeed);
  #counter = 0;
  readonly #options: DemoApiOptions;

  constructor(options: DemoApiOptions = {}) {
    this.#options = options;
  }

  #guard(): void {
    if (this.#options.scenario === "error")
      throw new Error("The demo service is temporarily unavailable.");
  }

  #page<T>(data: readonly T[], page = 1, pageSize = 10): PageResult<T> {
    return {
      data: data.slice((page - 1) * pageSize, page * pageSize),
      page,
      pageSize,
      total: data.length,
    };
  }

  #filter<T extends { readonly status: string; readonly createdAt: string }>(
    data: readonly T[],
    filters: ListFilters,
    searchable: (item: T) => string,
  ): T[] {
    const term = filters.search?.toLowerCase().trim();
    return data.filter(
      (item) =>
        (!term || searchable(item).toLowerCase().includes(term)) &&
        (!filters.status || item.status === filters.status) &&
        (!filters.date || item.createdAt.slice(0, 10) === filters.date),
    );
  }

  #urlProjectId: string | null = null;
  /** Listed projects the demo user is not a member of, for access tests. */
  readonly deniedProjectIds = new Set<string>();

  setProjectId(projectId: string | null): void {
    this.#urlProjectId = projectId?.toLowerCase() ?? null;
  }

  async getHomeContext(): Promise<ProjectContext> {
    return this.#context(null);
  }

  async getContext(): Promise<ProjectContext> {
    return this.#context(this.#urlProjectId);
  }

  async #context(projectId: string | null): Promise<ProjectContext> {
    if (
      projectId &&
      (this.deniedProjectIds.has(projectId) ||
        !this.#projects.some((project) => project.id === projectId))
    )
      throw new ConsoleRequestError(
        403,
        "The signed-in user is not a member of that project",
        "forbidden",
      );
    const current =
      (projectId
        ? this.#projects.find((project) => project.id === projectId)
        : undefined) ??
      this.#projects.find((project) => project.current) ??
      this.#projects[0];
    return {
      authProvider: "development",
      isIapDefaultProject: false,
      organization: { id: ORG_ID, name: "Example operations" },
      project: current
        ? { id: current.id, name: current.name }
        : { id: PROJECT_ID, name: "Managed agents" },
      currentPrincipal: {
        id: principalId,
        kind: "human" as const,
        subject: "demo.operator@example.test",
        displayName: "Demo Operator",
        role: "owner",
        organizationRole: "owner",
        projectRole: "owner",
        scopes: ["*"],
      },
      organizations: [{ id: ORG_ID, name: "Example operations" }],
      projects: this.#projects.map((project) => ({
        id: project.id,
        name: project.name,
      })),
    };
  }

  async logout(): Promise<void> {}

  async listAgents(filters: ListFilters) {
    this.#guard();
    const data =
      this.#options.scenario === "empty"
        ? []
        : this.#filter(
            this.#agents,
            filters,
            (item) =>
              `${item.name} ${item.key} ${item.description} ${item.model}`,
          );
    return this.#page(data, filters.page, filters.pageSize);
  }

  async getAgent(id: string) {
    this.#guard();
    const value = this.#agents.find((agent) => agent.id === id);
    if (!value) throw new Error("Agent not found");
    return structuredClone(value);
  }

  #assertApprovedPreset(key: string): void {
    if (!this.#modelPresets.some((preset) => preset.key === key))
      throw new Error(
        `${key} is not an approved model preset for this project.`,
      );
  }

  #assertSandboxPolicy(sandbox: AgentVersionConfig["sandbox"]) {
    const minutes = sandbox.retentionMinutes;
    if (
      minutes !== undefined &&
      (!Number.isInteger(minutes) ||
        minutes < 0 ||
        minutes > MAX_SANDBOX_RETENTION_MINUTES)
    )
      throw new Error("Invalid sandbox retention");
    if (!sandbox.enabled) return;
    if (
      sandbox.retentionMinutes !== undefined &&
      !this.#storageProviders.some((p) => p.default)
    )
      throw new Error(
        "Sandbox retention requires a default storage provider for workspace backups",
      );
    const provider = this.#sandboxProviders.find(
      (entry) => entry.key === sandbox.provider,
    );
    if (provider?.providerType !== "boxd") return;
    if (
      !BOXD_MACHINE_PRESETS.some((preset) => preset.id === sandbox.snapshotId)
    )
      throw new Error("Select an available boxd machine preset");
  }

  async createAgent(input: {
    readonly name: string;
    readonly description: string;
    readonly initialConfig: AgentVersionConfig;
  }): Promise<AgentSummary> {
    this.#assertApprovedPreset(input.initialConfig.modelPreset);
    this.#assertSandboxPolicy(input.initialConfig.sandbox);
    this.#counter += 1;
    const now = new Date().toISOString();
    const id = `dddddddd-dddd-4ddd-8ddd-${String(this.#counter).padStart(12, "0")}`;
    const versionId = `eeeeeeee-eeee-4eee-8eee-${String(this.#counter).padStart(12, "0")}`;
    const config = input.initialConfig;
    const detail: AgentDetail = {
      id,
      name: input.name,
      key: input.name
        .toLowerCase()
        .replace(/[^a-z0-9]+/gu, "-")
        .replace(/^-|-$/gu, ""),
      description: input.description,
      model: config.modelPreset,
      status: "draft",
      version: 1,
      latestVersionId: versionId,
      sandbox: config.sandbox,
      oaoTools: config.oaoTools ?? null,
      createdAt: now,
      updatedAt: now,
      versions: [
        {
          id: versionId,
          version: 1,
          contentHash: "draft00000000000",
          createdAt: now,
          createdBy: "Demo Operator",
          config,
        },
      ],
    };
    this.#agents.unshift(detail);
    return detail;
  }

  async deleteAgent(id: string): Promise<void> {
    this.#guard();
    const index = this.#agents.findIndex((agent) => agent.id === id);
    if (index === -1) throw new Error("Agent not found");
    this.#deletedAgents.push(...this.#agents.splice(index, 1));
  }

  async publishAgentVersion(id: string, config: AgentVersionConfig) {
    if (
      !Number.isInteger(config.limits.maxTurns) ||
      config.limits.maxTurns < 1 ||
      config.limits.maxTurns > 256
    )
      throw new Error(
        "Maximum model turns must be an integer between 1 and 256.",
      );
    const agent = this.#agents.find((item) => item.id === id);
    if (!agent) throw new Error("Agent not found");
    this.#assertApprovedPreset(config.modelPreset);
    this.#assertSandboxPolicy(config.sandbox);
    this.#assertDelegatesPublishable(agent, config);
    this.#assertFollowedSkillsAvailable(config);
    const version = (agent.version ?? 0) + 1;
    const now = new Date().toISOString();
    this.#counter += 1;
    const versionId = `eeeeeeee-eeee-4eee-8eee-${String(this.#counter).padStart(12, "0")}`;
    const updated: AgentDetail = {
      ...agent,
      status: "published",
      version,
      latestVersionId: versionId,
      updatedAt: now,
      model: config.modelPreset,
      sandbox: config.sandbox,
      oaoTools: config.oaoTools ?? null,
      versions: [
        {
          id: versionId,
          version,
          contentHash: `demo${String(version).padStart(12, "0")}`,
          createdAt: now,
          createdBy: "Demo Operator",
          config,
        },
        ...agent.versions,
      ],
    };
    this.#agents = this.#agents.map((item) =>
      item.id === id ? updated : item,
    );
    return structuredClone(updated);
  }

  /** The agent version a delegate runs now: its pin, or the latest version. */
  #delegateTarget(
    delegate: AgentDelegate,
  ):
    | { readonly agent: AgentDetail; readonly version: AgentVersionView }
    | undefined {
    if (delegate.agentId !== undefined) {
      const agent = this.#agents.find((item) => item.id === delegate.agentId);
      const version = agent ? demoPublishedVersion(agent) : undefined;
      return agent && version ? { agent, version } : undefined;
    }
    // A pinned version stays usable after its agent is deleted.
    for (const agent of [...this.#agents, ...this.#deletedAgents]) {
      const version = agent.versions.find(
        (item) => item.id === delegate.agentVersionId,
      );
      if (version) return { agent, version };
    }
    return undefined;
  }

  /** Mirrors the API's publish-time delegate checks for followed agents. */
  #assertDelegatesPublishable(
    coordinator: AgentDetail,
    config: AgentVersionConfig,
  ): void {
    const delegates = config.delegates ?? [];
    const keys = new Set(delegates.map((delegate) => delegate.key));
    const targets = new Set(
      delegates.map((delegate) =>
        delegate.agentId !== undefined
          ? `agent:${delegate.agentId}`
          : `version:${delegate.agentVersionId}`,
      ),
    );
    if (keys.size !== delegates.length || targets.size !== delegates.length)
      throw new Error(
        "delegate keys, agent versions, and followed agents must be unique",
      );
    for (const delegate of delegates) {
      if (delegate.agentId === undefined) continue;
      if (delegate.agentId === coordinator.id)
        throw new Error(
          `Delegate ${delegate.key} cannot follow the coordinator agent itself`,
        );
      const followed = this.#agents.find(
        (item) => item.id === delegate.agentId,
      );
      if (!followed)
        throw new Error(
          `Delegate ${delegate.key} follows an agent that is not available in this project`,
        );
      const latest = demoPublishedVersion(followed);
      if (!latest)
        throw new Error(
          `Delegate ${delegate.key} follows agent ${followed.name}, which has no published version`,
        );
      if (
        demoSandboxPolicy(latest.config.sandbox) !==
        demoSandboxPolicy(config.sandbox)
      )
        throw new Error(
          `Delegate ${followed.name} must use the same sandbox enabled state, provider, snapshot, network policy and retention as the coordinator; its latest version ${latest.version} does not, so publish a compatible child version first`,
        );
    }
    // A followed delegate whose own roster leads back to this agent would
    // make the coordinator's next session recurse into itself.
    const seen = new Set<string>();
    const pending = [...delegates];
    while (pending.length > 0) {
      const target = this.#delegateTarget(pending.pop()!);
      if (!target) continue;
      if (target.agent.id === coordinator.id)
        throw new Error("The delegate roster would create an agent cycle");
      if (seen.has(target.version.id)) continue;
      seen.add(target.version.id);
      pending.push(...(target.version.config.delegates ?? []));
    }
  }

  /** Mirrors the API's publish-time checks for followed Skills. */
  #assertFollowedSkillsAvailable(config: AgentVersionConfig): void {
    const skillIds = config.skillIds ?? [];
    if (new Set(skillIds).size !== skillIds.length)
      throw new Error("followed Skills must be unique");
    if ((config.skillVersionIds?.length ?? 0) + skillIds.length > 64)
      throw new Error("an agent version binds at most 64 Skills");
    const pinned = new Set<string>();
    const names = new Set<string>();
    for (const versionId of config.skillVersionIds ?? []) {
      const skill = this.#skills.find((item) =>
        item.versionIds.includes(versionId),
      );
      if (!skill) continue;
      pinned.add(skill.id);
      names.add(
        skill.versions.find((version) => version.id === versionId)?.name ??
          skill.name,
      );
    }
    for (const skillId of skillIds) {
      const skill = this.#skills.find((item) => item.id === skillId);
      if (!skill)
        throw new Error(
          "config.skillIds names a Skill that is not available in this project",
        );
      if (skill.disabledAt)
        throw new Error(
          `Skill ${skill.displayName} is disabled and cannot be followed`,
        );
      if (skill.status !== "active")
        throw new Error(
          `Skill ${skill.displayName} cannot be followed while its latest version ${skill.version} is ${skill.status}`,
        );
      if (pinned.has(skill.id))
        throw new Error(
          `Skill ${skill.displayName} is both pinned and followed; choose one`,
        );
      if (names.has(skill.name))
        throw new Error(`Two bound Skills are named ${skill.name}`);
      names.add(skill.name);
    }
  }

  /**
   * Resolves the versions a new session tree runs, like the API does when a
   * root session starts: followed delegates and Skills bind their latest
   * version now, and the record stays fixed for the session.
   */
  #resolveSessionVersions(
    rootAgent: AgentDetail,
    rootVersion: AgentVersionView,
    rootSessionId: string,
    resolvedAt: string,
  ): SessionVersionResolution {
    const resolved = new Map<string, SessionResolvedAgentVersion>();
    const visiting: string[] = [];
    const labels = new Map<string, string>();
    const visit = (agent: AgentDetail, version: AgentVersionView): void => {
      if (resolved.has(version.id)) return;
      const owner = `Agent ${JSON.stringify(agent.name)} version ${version.version}`;
      labels.set(version.id, owner.slice("Agent ".length));
      if (visiting.includes(version.id))
        throw new Error(
          `The delegates form a cycle: ${[
            ...visiting.slice(visiting.indexOf(version.id)),
            version.id,
          ]
            .map((id) => labels.get(id))
            .join(" → ")}. Pin a version to break it.`,
        );
      visiting.push(version.id);
      const config = version.config;
      const delegates: SessionResolvedDelegate[] = [];
      const children: { agent: AgentDetail; version: AgentVersionView }[] = [];
      for (const delegate of config.delegates ?? []) {
        const link = `${owner}: delegate ${delegate.key}`;
        if (delegate.agentId !== undefined) {
          const followed = this.#agents.find(
            (item) => item.id === delegate.agentId,
          );
          if (!followed)
            throw new Error(
              `${link} follows an agent that was deleted. Pin a version or publish a version of the coordinator without this delegate.`,
            );
          if (!demoPublishedVersion(followed))
            throw new Error(
              `${link} follows agent ${JSON.stringify(followed.name)}, which has no published version.`,
            );
        }
        const child = this.#delegateTarget(delegate);
        if (!child)
          throw new Error(
            `${link} refers to an agent version that is not available.`,
          );
        if (
          delegate.agentId !== undefined &&
          demoSandboxPolicy(child.version.config.sandbox) !==
            demoSandboxPolicy(config.sandbox)
        )
          throw new Error(
            `${link} follows agent ${JSON.stringify(child.agent.name)}, whose latest version ${child.version.version} uses a different sandbox enabled state, provider, snapshot, network policy or retention than the coordinator. Publish a compatible coordinator version, or pin a compatible version of the delegate.`,
          );
        delegates.push({
          key: delegate.key,
          agentId: child.agent.id,
          agentVersionId: child.version.id,
          version: child.version.version,
          followsLatest: delegate.agentId !== undefined,
        });
        children.push(child);
      }
      const skills: SessionResolvedSkill[] = [];
      for (const versionId of config.skillVersionIds ?? []) {
        const skill = this.#skills.find((item) =>
          item.versionIds.includes(versionId),
        );
        const pinned = skill?.versions.find((item) => item.id === versionId);
        if (!skill) continue;
        skills.push({
          skillId: skill.id,
          skillVersionId: versionId,
          version: pinned?.version ?? skill.version,
          name: pinned?.name ?? skill.name,
          followsLatest: false,
        });
      }
      for (const skillId of config.skillIds ?? []) {
        const skill = this.#skills.find((item) => item.id === skillId);
        const link = `${owner} follows Skill ${JSON.stringify(skill?.displayName ?? skillId)}`;
        if (!skill) throw new Error(`${link}, which was deleted.`);
        if (skill.disabledAt) throw new Error(`${link}, which is disabled.`);
        if (skill.status !== "active")
          throw new Error(
            `${link}, whose latest version ${skill.version} is ${skill.status}. Publish a new version of the Skill, or pin an active one.`,
          );
        skills.push({
          skillId: skill.id,
          skillVersionId: skill.latestVersionId,
          version: skill.version,
          name: skill.name,
          followsLatest: true,
        });
      }
      const names = new Set<string>();
      for (const skill of skills) {
        if (names.has(skill.name))
          throw new Error(
            `${owner} would bind two Skills named ${skill.name}. Publish a version that binds one of them, or pin a version with a different name.`,
          );
        names.add(skill.name);
      }
      skills.sort((left, right) => left.name.localeCompare(right.name));
      for (const child of children) visit(child.agent, child.version);
      visiting.pop();
      resolved.set(version.id, {
        agentId: agent.id,
        agentVersionId: version.id,
        version: version.version,
        skills,
        delegates,
      });
    };
    visit(rootAgent, rootVersion);
    // Root first, then the order delegates were reached in.
    const agentVersions: SessionResolvedAgentVersion[] = [];
    const queue = [rootVersion.id];
    const seen = new Set<string>();
    while (queue.length > 0) {
      const id = queue.shift()!;
      if (seen.has(id)) continue;
      seen.add(id);
      const entry = resolved.get(id)!;
      agentVersions.push(entry);
      queue.push(...entry.delegates.map((delegate) => delegate.agentVersionId));
    }
    return {
      schemaVersion: 1,
      rootSessionId,
      rootAgentVersionId: rootVersion.id,
      resolvedAt,
      agentVersions,
    };
  }

  async listSkills(filters: ListFilters) {
    this.#guard();
    const data =
      this.#options.scenario === "empty"
        ? []
        : this.#filter(
            this.#skills,
            filters,
            (item) => `${item.displayName} ${item.key} ${item.description}`,
          );
    return this.#page(data as SkillSummary[], filters.page);
  }

  async getSkill(id: string) {
    this.#guard();
    const skill = this.#skills.find((item) => item.id === id);
    if (!skill) throw new Error("Skill not found");
    return structuredClone(skill);
  }

  async createSkill(input: CreateSkillInput) {
    this.#counter += 1;
    const now = new Date().toISOString();
    const id = `44444444-4444-4444-8444-${String(this.#counter).padStart(12, "0")}`;
    const versionId = `55555555-5555-4555-8555-${String(this.#counter).padStart(12, "0")}`;
    const detail: SkillDetail = {
      id,
      key: input.key ?? input.name,
      displayName: input.displayName,
      latestVersionId: versionId,
      version: 1,
      name: input.name,
      description: input.description,
      contentHash: "5".repeat(64),
      status: "active",
      fileCount: input.files?.length ?? 0,
      disabledAt: null,
      versionIds: [versionId],
      createdAt: now,
      updatedAt: now,
      versions: [
        {
          id: versionId,
          skillId: id,
          version: 1,
          name: input.name,
          description: input.description,
          instructions: input.instructions,
          contentHash: "5".repeat(64),
          totalBytes: input.instructions.length,
          status: "active",
          files: (input.files ?? []).map((file) => ({
            path: file.path,
            contentType: file.contentType,
            sizeBytes: atob(file.dataBase64).length,
            sha256: "a".repeat(64),
          })),
          createdAt: now,
        },
      ],
    };
    this.#skillFiles.set(versionId, structuredClone(input.files ?? []));
    this.#skills.unshift(detail);
    return structuredClone(detail);
  }

  async publishSkillVersion(
    id: string,
    input: Omit<CreateSkillInput, "key" | "displayName">,
  ) {
    const skill = this.#skills.find((item) => item.id === id);
    if (!skill) throw new Error("Skill not found");
    const version = skill.version + 1;
    const now = new Date().toISOString();
    this.#counter += 1;
    const versionId = `55555555-5555-4555-8555-${String(this.#counter).padStart(12, "0")}`;
    const updated: SkillDetail = {
      ...skill,
      latestVersionId: versionId,
      version,
      name: input.name,
      description: input.description,
      contentHash: `${version}`.repeat(64).slice(0, 64),
      fileCount: input.files?.length ?? 0,
      versionIds: [...skill.versionIds, versionId],
      updatedAt: now,
      versions: [
        {
          id: versionId,
          skillId: id,
          version,
          name: input.name,
          description: input.description,
          instructions: input.instructions,
          contentHash: `${version}`.repeat(64).slice(0, 64),
          totalBytes: input.instructions.length,
          status: "active",
          files: (input.files ?? []).map((file) => ({
            path: file.path,
            contentType: file.contentType,
            sizeBytes: atob(file.dataBase64).length,
            sha256: "b".repeat(64),
          })),
          createdAt: now,
        },
        ...skill.versions,
      ],
    };
    this.#skills = this.#skills.map((item) =>
      item.id === id ? updated : item,
    );
    this.#skillFiles.set(versionId, structuredClone(input.files ?? []));
    return structuredClone(updated);
  }

  async exportSkillVersion(
    _skillId: string,
    versionId: string,
  ): Promise<{
    readonly files: readonly SkillFileInput[];
  }> {
    return {
      files: structuredClone(this.#skillFiles.get(versionId) ?? []),
    };
  }

  async createSkillDraft(
    input: {
      readonly skillId?: string;
      readonly sourceSkillVersionId?: string;
    } = {},
  ): Promise<SkillDraft> {
    this.#counter += 1;
    const now = new Date().toISOString();
    const skill = input.skillId
      ? this.#skills.find((entry) => entry.id === input.skillId)
      : undefined;
    if (input.skillId && !skill) throw new Error("Skill not found");
    const source = skill?.versions.find(
      (version) =>
        version.id === (input.sourceSkillVersionId ?? skill.latestVersionId),
    );
    if (skill && !source) throw new Error("Skill version not found");
    const sourceFiles = source
      ? (this.#skillFiles.get(source.id) ?? []).map((file) => ({
          path: file.path,
          kind: "file" as const,
          contentType: file.contentType,
          sizeBytes: atob(file.dataBase64).length,
          sha256: "c".repeat(64),
          dataBase64: file.dataBase64,
        }))
      : [];
    const directoryPaths = new Set<string>();
    for (const file of sourceFiles) {
      const segments = file.path.split("/");
      for (let index = 1; index < segments.length; index += 1)
        directoryPaths.add(segments.slice(0, index).join("/"));
    }
    const draft: SkillDraft = {
      id: `77777777-7777-4777-8777-${String(this.#counter).padStart(12, "0")}`,
      skillId: skill?.id ?? null,
      sourceSkillVersionId: source?.id ?? null,
      key: skill?.key ?? "",
      displayName: skill?.displayName ?? "",
      name: source?.name ?? "",
      description: source?.description ?? "",
      instructions: source?.instructions ?? "",
      revision: 1,
      status: "editing",
      publishedSkillVersionId: null,
      entries: [
        ...[...directoryPaths].map((path) => ({
          path,
          kind: "directory" as const,
          contentType: null,
          sizeBytes: null,
          sha256: null,
        })),
        ...sourceFiles,
      ].sort((left, right) => left.path.localeCompare(right.path)),
      createdAt: now,
      updatedAt: now,
    };
    this.#skillDrafts.unshift(draft);
    return structuredClone(draft);
  }

  async updateSkillDraft(
    draftId: string,
    input: Pick<
      SkillDraft,
      "key" | "displayName" | "name" | "description" | "instructions"
    >,
  ): Promise<SkillDraft> {
    const draft = this.#skillDrafts.find((entry) => entry.id === draftId);
    if (!draft || draft.status !== "editing")
      throw new Error("Skill draft is not editable");
    const updated: SkillDraft = {
      ...draft,
      ...input,
      revision: draft.revision + 1,
      updatedAt: new Date().toISOString(),
    };
    this.#skillDrafts = this.#skillDrafts.map((entry) =>
      entry.id === draftId ? updated : entry,
    );
    return structuredClone(updated);
  }

  async createSkillDraftDirectory(
    draftId: string,
    path: string,
  ): Promise<SkillDraft> {
    const draft = this.#skillDrafts.find((entry) => entry.id === draftId);
    if (!draft || draft.status !== "editing")
      throw new Error("Skill draft is not editable");
    const entries = [...draft.entries];
    const segments = path.split("/");
    for (let index = 1; index <= segments.length; index += 1) {
      const directory = segments.slice(0, index).join("/");
      const existing = entries.find(
        (entry) => entry.path.toLowerCase() === directory.toLowerCase(),
      );
      if (existing?.kind === "file")
        throw new Error(`A file already occupies ${directory}`);
      if (!existing)
        entries.push({
          path: directory,
          kind: "directory",
          contentType: null,
          sizeBytes: null,
          sha256: null,
        });
    }
    const updated: SkillDraft = {
      ...draft,
      entries: entries.sort((left, right) =>
        left.path.localeCompare(right.path),
      ),
      revision: draft.revision + 1,
      updatedAt: new Date().toISOString(),
    };
    this.#skillDrafts = this.#skillDrafts.map((entry) =>
      entry.id === draftId ? updated : entry,
    );
    return structuredClone(updated);
  }

  async putSkillDraftFile(
    draftId: string,
    file: SkillFileInput,
  ): Promise<SkillDraft> {
    const draft = await this.createSkillDraftDirectory(
      draftId,
      file.path.includes("/")
        ? file.path.slice(0, file.path.lastIndexOf("/"))
        : "resources",
    );
    const entries = draft.entries.filter(
      (entry) => entry.path.toLowerCase() !== file.path.toLowerCase(),
    );
    if (!file.path.includes("/")) {
      const resourcesIndex = entries.findIndex(
        (entry) => entry.path === "resources" && entry.kind === "directory",
      );
      if (resourcesIndex >= 0) entries.splice(resourcesIndex, 1);
    }
    entries.push({
      path: file.path,
      kind: "file",
      contentType: file.contentType,
      sizeBytes: atob(file.dataBase64).length,
      sha256: "d".repeat(64),
      dataBase64: file.dataBase64,
    });
    const updated: SkillDraft = {
      ...draft,
      entries: entries.sort((left, right) =>
        left.path.localeCompare(right.path),
      ),
      revision: draft.revision + 1,
      updatedAt: new Date().toISOString(),
    };
    this.#skillDrafts = this.#skillDrafts.map((entry) =>
      entry.id === draftId ? updated : entry,
    );
    return structuredClone(updated);
  }

  async removeSkillDraftEntry(
    draftId: string,
    path: string,
    recursive: boolean,
  ): Promise<SkillDraft> {
    const draft = this.#skillDrafts.find((entry) => entry.id === draftId);
    if (!draft || draft.status !== "editing")
      throw new Error("Skill draft is not editable");
    if (
      !recursive &&
      draft.entries.some((entry) => entry.path.startsWith(`${path}/`))
    )
      throw new Error("Directory is not empty");
    const entries = draft.entries.filter(
      (entry) => entry.path !== path && !entry.path.startsWith(`${path}/`),
    );
    if (entries.length === draft.entries.length)
      throw new Error("Draft entry not found");
    const updated: SkillDraft = {
      ...draft,
      entries,
      revision: draft.revision + 1,
      updatedAt: new Date().toISOString(),
    };
    this.#skillDrafts = this.#skillDrafts.map((entry) =>
      entry.id === draftId ? updated : entry,
    );
    return structuredClone(updated);
  }

  async validateSkillDraft(draftId: string) {
    const draft = this.#skillDrafts.find((entry) => entry.id === draftId);
    if (
      !draft ||
      !draft.key ||
      !draft.displayName ||
      !draft.name ||
      !draft.description ||
      !draft.instructions
    )
      throw new Error("Complete the Skill overview and instructions");
    const files = draft.entries.filter((entry) => entry.kind === "file");
    return {
      valid: true as const,
      contentHash: "e".repeat(64),
      totalBytes:
        draft.instructions.length +
        files.reduce((total, file) => total + (file.sizeBytes ?? 0), 0),
      fileCount: files.length,
    };
  }

  async publishSkillDraft(draftId: string) {
    const draft = this.#skillDrafts.find((entry) => entry.id === draftId);
    if (!draft) throw new Error("Skill draft not found");
    await this.validateSkillDraft(draftId);
    const files = draft.entries
      .filter(
        (entry): entry is typeof entry & { readonly dataBase64: string } =>
          entry.kind === "file" && Boolean(entry.dataBase64),
      )
      .map((entry) => ({
        path: entry.path,
        contentType: entry.contentType ?? "text/markdown",
        dataBase64: entry.dataBase64,
      }));
    const published = draft.skillId
      ? await this.publishSkillVersion(draft.skillId, {
          name: draft.name,
          description: draft.description,
          instructions: draft.instructions,
          files,
        })
      : await this.createSkill({
          key: draft.key,
          displayName: draft.displayName,
          name: draft.name,
          description: draft.description,
          instructions: draft.instructions,
          files,
        });
    const versionId = published.latestVersionId;
    this.#skillDrafts = this.#skillDrafts.map((entry) =>
      entry.id === draftId
        ? {
            ...entry,
            skillId: published.id,
            status: "published",
            publishedSkillVersionId: versionId,
            revision: entry.revision + 1,
          }
        : entry,
    );
    return { skillId: published.id, versionId };
  }

  async discardSkillDraft(draftId: string): Promise<void> {
    const draft = this.#skillDrafts.find((entry) => entry.id === draftId);
    if (!draft || draft.status !== "editing") return;
    this.#skillDrafts = this.#skillDrafts.map((entry) =>
      entry.id === draftId ? { ...entry, status: "discarded" } : entry,
    );
  }

  async setSkillEnabled(id: string, enabled: boolean) {
    this.#guard();
    const skill = this.#skills.find((item) => item.id === id);
    if (!skill) throw new Error("Skill not found");
    const updated: SkillDetail = {
      ...skill,
      disabledAt: enabled ? null : new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    this.#skills = this.#skills.map((item) =>
      item.id === id ? updated : item,
    );
    return structuredClone(updated);
  }

  async deleteSkill(id: string): Promise<void> {
    this.#guard();
    const index = this.#skills.findIndex((item) => item.id === id);
    if (index === -1) throw new Error("Skill not found");
    this.#skills.splice(index, 1);
  }

  async updateSkillVersionLifecycle(
    skillId: string,
    versionId: string,
    status: "deprecated" | "revoked",
  ) {
    const skill = this.#skills.find((item) => item.id === skillId);
    if (!skill) throw new Error("Skill not found");
    const current = skill.versions.find((version) => version.id === versionId);
    if (!current || current.status === "revoked")
      throw new Error("Skill version cannot make that lifecycle transition");
    if (status === "deprecated" && current.status !== "active")
      throw new Error("Skill version cannot make that lifecycle transition");
    const versions = skill.versions.map((version) =>
      version.id === versionId ? { ...version, status } : version,
    );
    const updated: SkillDetail = {
      ...skill,
      ...(skill.latestVersionId === versionId ? { status } : {}),
      versions,
      updatedAt: new Date().toISOString(),
    };
    this.#skills = this.#skills.map((item) =>
      item.id === skillId ? updated : item,
    );
    return structuredClone(updated);
  }

  async listMcpServers() {
    return {
      data: structuredClone(
        this.#mcpServers.filter((item) => item.status !== "revoked"),
      ),
      credentialEncryptionConfigured: true,
    };
  }

  async createMcpServer(input: Parameters<ConsoleApi["createMcpServer"]>[0]) {
    const now = new Date().toISOString();
    const id = crypto.randomUUID();
    const created: McpServer = {
      id,
      organizationId: ORG_ID,
      key: input.key,
      displayName: input.displayName,
      latestVersionId: crypto.randomUUID(),
      version: 1,
      endpointUrl: input.endpointUrl,
      transport: input.transport ?? "streamable_http",
      status: "active",
      tools: [],
      lastDiscoveredAt: null,
      createdByPrincipalId: principalId,
      createdAt: now,
      updatedAt: now,
    };
    this.#mcpServers.unshift(created);
    return structuredClone(created);
  }

  async discoverMcpServer(serverId: string) {
    const server = this.#mcpServers.find((item) => item.id === serverId);
    if (!server) throw new Error("MCP server not found");
    const discovered: McpServer = {
      ...server,
      tools: [
        {
          name: "lookup_trace",
          title: "Look up trace",
          description: "Find an observability trace by its immutable ID.",
          inputSchema: {
            type: "object",
            properties: { traceId: { type: "string" } },
            required: ["traceId"],
            additionalProperties: false,
          },
          outputSchema: null,
          schemaHash:
            "1111111111111111111111111111111111111111111111111111111111111111",
        },
        {
          name: "search_runs",
          title: "Search runs",
          description: "Search recent runs using a bounded text query.",
          inputSchema: {
            type: "object",
            properties: { query: { type: "string" } },
            required: ["query"],
            additionalProperties: false,
          },
          outputSchema: null,
          schemaHash:
            "2222222222222222222222222222222222222222222222222222222222222222",
        },
      ],
      lastDiscoveredAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    // Like the server, discovery of a restored server adds a version instead
    // of changing one that toolsets and agents may use.
    const history = this.#restoredMcpServerVersions.get(serverId);
    if (history) {
      const latest = history.at(-1)!;
      const version = {
        ...latest,
        id: crypto.randomUUID(),
        version: latest.version + 1,
        status: "active" as const,
        tools: discovered.tools.map((tool) => ({ ...tool })),
      };
      version.contentHash = demoContentHash(version.id);
      this.#restoredMcpServerVersions.set(serverId, [...history, version]);
      Object.assign(discovered, {
        latestVersionId: version.id,
        version: version.version,
        status: version.status,
      });
    }
    this.#mcpServers = this.#mcpServers.map((item) =>
      item.id === serverId ? discovered : item,
    );
    return structuredClone(discovered);
  }

  /** Every version ID a demo MCP server has had. */
  #mcpServerVersionIds(server: McpServer): Set<string> {
    return new Set([
      server.latestVersionId,
      ...(this.#restoredMcpServerVersions.get(server.id) ?? []).map(
        (version) => version.id,
      ),
    ]);
  }

  #mcpPolicyCovers(policy: McpCredentialPolicy, endpointUrl: string): boolean {
    const endpoint = new URL(endpointUrl);
    return (
      canonicalMcpOrigin(policy.exactOrigin) === endpoint.origin &&
      endpoint.pathname.startsWith(policy.pathPrefix)
    );
  }

  async getMcpServerUsage(serverId: string): Promise<McpServerUsage> {
    const server = this.#mcpServers.find((item) => item.id === serverId);
    if (!server || server.status === "revoked")
      throw new Error("Active MCP server not found");
    const versionIds = this.#mcpServerVersionIds(server);
    const toolsets = this.#mcpToolsets.filter(
      (toolset) =>
        toolset.status !== "revoked" && versionIds.has(toolset.serverVersionId),
    );
    const toolsetVersionIds = new Set(
      this.#mcpToolsets
        .filter((toolset) => versionIds.has(toolset.serverVersionId))
        .map((toolset) => toolset.latestVersionId),
    );
    const agents = this.#agents.filter((agent) =>
      (
        agent.versions.find((version) => version.id === agent.latestVersionId)
          ?.config.mcpBindings ?? []
      ).some((binding) => toolsetVersionIds.has(binding.toolsetVersionId)),
    );
    const otherEndpoints = this.#mcpServers
      .filter((item) => item.id !== serverId && item.status !== "revoked")
      .map((item) => item.endpointUrl);
    const policies = this.#mcpPolicies.filter(
      (policy) =>
        policy.status !== "revoked" &&
        this.#mcpPolicyCovers(policy, server.endpointUrl) &&
        !otherEndpoints.some((endpoint) =>
          this.#mcpPolicyCovers(policy, endpoint),
        ),
    );
    const policyIds = new Set(policies.map((policy) => policy.id));
    const credentials = this.#mcpCredentials.filter(
      (credential) =>
        credential.status === "active" &&
        policies.some((policy) => policy.credentialId === credential.id) &&
        !this.#mcpPolicies.some(
          (policy) =>
            policy.credentialId === credential.id &&
            policy.status !== "revoked" &&
            !policyIds.has(policy.id),
        ),
    );
    const summary = (item: {
      readonly id: string;
      readonly key: string;
      readonly displayName: string;
    }) => ({ id: item.id, key: item.key, displayName: item.displayName });
    return {
      agents: agents.map((agent) => ({
        id: agent.id,
        key: agent.key,
        name: agent.name,
      })),
      otherProjects: [],
      toolsets: toolsets.map(summary),
      credentialPolicies: policies.map(summary),
      credentials: credentials.map(summary),
    };
  }

  async removeMcpServer(
    serverId: string,
    options: { readonly keepCredentials?: boolean } = {},
  ): Promise<RemoveMcpServerResult> {
    const usage = await this.getMcpServerUsage(serverId);
    if (usage.agents.length > 0)
      throw new Error(
        `${usage.agents.length} ${usage.agents.length === 1 ? "agent still uses" : "agents still use"} this MCP server (${usage.agents.map((agent) => agent.name).join(", ")}). Publish agent versions without it, or archive those agents, first.`,
      );
    const now = new Date().toISOString();
    const toolsetIds = new Set(usage.toolsets.map((toolset) => toolset.id));
    const policies = options.keepCredentials ? [] : usage.credentialPolicies;
    const credentials = options.keepCredentials ? [] : usage.credentials;
    const policyIds = new Set(policies.map((policy) => policy.id));
    const credentialIds = new Set(
      credentials.map((credential) => credential.id),
    );
    this.#mcpServers = this.#mcpServers.map((item) =>
      item.id === serverId
        ? { ...item, status: "revoked" as const, updatedAt: now }
        : item,
    );
    this.#mcpToolsets = this.#mcpToolsets.map((item) =>
      toolsetIds.has(item.id)
        ? { ...item, status: "revoked" as const, updatedAt: now }
        : item,
    );
    this.#mcpPolicies = this.#mcpPolicies.map((item) =>
      policyIds.has(item.id)
        ? { ...item, status: "revoked" as const, updatedAt: now }
        : item,
    );
    this.#mcpCredentials = this.#mcpCredentials.map((item) =>
      credentialIds.has(item.id)
        ? { ...item, status: "revoked" as const, updatedAt: now }
        : item,
    );
    return {
      server: structuredClone(
        this.#mcpServers.find((item) => item.id === serverId)!,
      ),
      revokedToolsetIds: [...toolsetIds],
      revokedCredentialPolicyIds: [...policyIds],
      revokedCredentialIds: [...credentialIds],
    };
  }

  async listMcpCredentials() {
    return {
      data: structuredClone(
        this.#mcpCredentials.filter((item) => item.status !== "revoked"),
      ),
      credentialEncryptionConfigured: true,
    };
  }

  async createMcpCredential(
    input: Parameters<ConsoleApi["createMcpCredential"]>[0],
  ) {
    const now = new Date().toISOString();
    const created: McpCredential = {
      id: crypto.randomUUID(),
      organizationId: ORG_ID,
      key: input.key,
      displayName: input.displayName,
      kind: input.kind,
      headerName: input.kind === "api_key_header" ? input.headerName : null,
      destination:
        input.kind === "oauth_client_credentials"
          ? mcpResourceDestination(input.oauth.resource)
          : {
              origin: canonicalMcpOrigin(input.destination.origin),
              pathPrefix: input.destination.pathPrefix,
            },
      oauth:
        input.kind === "oauth_client_credentials"
          ? {
              ...input.oauth,
              tokenEndpointAuthMethod:
                input.oauth.tokenEndpointAuthMethod ?? "client_secret_post",
              sendResource: input.oauth.sendResource ?? true,
            }
          : null,
      credentialConfigured: true,
      credentialFingerprint: "000000000000",
      credentialVersion: 1,
      status: "active",
      createdByPrincipalId: principalId,
      createdAt: now,
      updatedAt: now,
    };
    this.#mcpCredentials.unshift(created);
    return structuredClone(created);
  }

  async rotateMcpCredential(
    credentialId: string,
    input: Parameters<ConsoleApi["rotateMcpCredential"]>[1],
  ) {
    const credential = this.#mcpCredentials.find(
      (item) => item.id === credentialId,
    );
    if (!credential) throw new Error("MCP credential not found");
    const requested = input.destination
      ? {
          origin: canonicalMcpOrigin(input.destination.origin),
          pathPrefix: input.destination.pathPrefix,
        }
      : undefined;
    if (
      credential.destination &&
      requested &&
      (requested.origin !== credential.destination.origin ||
        requested.pathPrefix !== credential.destination.pathPrefix)
    )
      throw new Error(
        "MCP credential destination is pinned; create a new credential for another destination",
      );
    if (!credential.oauth && input.oauth)
      throw new Error(
        "Only an OAuth client-credentials credential has an OAuth configuration",
      );
    const change = input.oauth ?? {};
    const rotated = {
      ...credential,
      destination: credential.destination ?? requested ?? null,
      oauth: credential.oauth
        ? {
            ...credential.oauth,
            ...Object.fromEntries(
              Object.entries(change).filter(([, value]) => value !== undefined),
            ),
          }
        : null,
      credentialVersion: credential.credentialVersion + 1,
      updatedAt: new Date().toISOString(),
    };
    this.#mcpCredentials = this.#mcpCredentials.map((item) =>
      item.id === credentialId ? rotated : item,
    );
    return structuredClone(rotated);
  }

  async revokeMcpCredential(credentialId: string) {
    const credential = this.#mcpCredentials.find(
      (item) => item.id === credentialId,
    );
    if (!credential) throw new Error("MCP credential not found");
    const revoked = {
      ...credential,
      status: "revoked" as const,
      updatedAt: new Date().toISOString(),
    };
    this.#mcpCredentials = this.#mcpCredentials.map((item) =>
      item.id === credentialId ? revoked : item,
    );
    return structuredClone(revoked);
  }

  async discoverMcpAuthorization(
    input: Parameters<ConsoleApi["discoverMcpAuthorization"]>[0],
  ) {
    const endpoint = new URL(input.endpointUrl);
    if (endpoint.protocol !== "https:")
      throw new Error("MCP endpoint must be an HTTPS URL");
    const path = endpoint.pathname === "/" ? "" : endpoint.pathname;
    return {
      endpointUrl: endpoint.href,
      resource: input.endpointUrl,
      resourceName: null,
      resourceMetadataUrl: `${endpoint.origin}/.well-known/oauth-protected-resource${path}`,
      resourceMetadataSource: "www_authenticate" as const,
      challengeScope: "mcp:tools",
      scopesSupported: ["mcp:tools"],
      authorizationServers: [
        {
          issuer: "https://auth.example.com",
          tokenEndpoint: "https://auth.example.com/oauth2/token",
          metadataSource: "oauth" as const,
          tokenEndpointAuthMethodsSupported: [
            "client_secret_post",
            "client_secret_basic",
          ],
          grantTypesSupported: ["authorization_code", "refresh_token"],
          scopesSupported: ["mcp:tools"],
          problem: null,
        },
      ],
    };
  }

  async testMcpCredential(credentialId: string) {
    const credential = this.#mcpCredentials.find(
      (item) => item.id === credentialId,
    );
    if (!credential || credential.status !== "active")
      throw new Error("Active MCP credential not found");
    if (!credential.oauth)
      throw new Error(
        "Only an OAuth client-credentials credential can be tested",
      );
    return {
      ok: true as const,
      expiresIn: 3600,
      grantedScope: credential.oauth.scope,
    };
  }

  async listMcpCredentialPolicies() {
    return {
      data: structuredClone(
        this.#mcpPolicies.filter((item) => item.status !== "revoked"),
      ),
    };
  }

  async createMcpCredentialPolicy(
    input: Parameters<ConsoleApi["createMcpCredentialPolicy"]>[0],
  ) {
    const credential = this.#mcpCredentials.find(
      (item) => item.id === input.credentialId && item.status === "active",
    );
    if (!credential) throw new Error("MCP credential is unavailable");
    if (!credential.destination)
      throw new Error(
        "MCP credential has no pinned destination; rotate it with a destination before creating a policy",
      );
    if (
      !mcpDestinationContains(credential.destination, {
        origin: input.exactOrigin,
        pathPrefix: input.pathPrefix,
      })
    )
      throw new Error(
        "MCP credential policy origin and path prefix must lie inside the credential's pinned destination",
      );
    const now = new Date().toISOString();
    const created: McpCredentialPolicy = {
      id: crypto.randomUUID(),
      organizationId: ORG_ID,
      key: input.key,
      displayName: input.displayName,
      latestVersionId: crypto.randomUUID(),
      version: 1,
      credentialId: input.credentialId,
      exactOrigin: input.exactOrigin,
      pathPrefix: input.pathPrefix,
      timeoutMs: input.timeoutMs ?? 30_000,
      maximumResponseBytes: input.maximumResponseBytes ?? 1_048_576,
      forwardCallContext: input.forwardCallContext ?? false,
      status: "active",
      createdByPrincipalId: principalId,
      createdAt: now,
      updatedAt: now,
    };
    this.#mcpPolicies.unshift(created);
    return structuredClone(created);
  }

  async listMcpToolsets() {
    return {
      data: structuredClone(
        this.#mcpToolsets.filter((item) => item.status !== "revoked"),
      ),
    };
  }

  async createMcpToolset(input: Parameters<ConsoleApi["createMcpToolset"]>[0]) {
    const server = this.#mcpServers.find(
      (item) => item.latestVersionId === input.serverVersionId,
    );
    if (!server) throw new Error("MCP server version not found");
    const now = new Date().toISOString();
    const created: McpToolset = {
      id: crypto.randomUUID(),
      organizationId: ORG_ID,
      projectId: PROJECT_ID,
      key: input.key,
      displayName: input.displayName,
      latestVersionId: crypto.randomUUID(),
      version: 1,
      serverId: server.id,
      serverVersionId: input.serverVersionId,
      status: "active",
      tools: input.tools.map((selected) => {
        const tool = server.tools.find(
          (item) => item.name === selected.remoteToolName,
        );
        return {
          remoteToolName: selected.remoteToolName,
          description: tool?.description ?? selected.remoteToolName,
          inputSchema: tool?.inputSchema ?? {
            type: "object",
            properties: {},
            required: [],
            additionalProperties: false,
          },
          outputSchema: tool?.outputSchema ?? null,
          approval: selected.approval ?? "always",
        };
      }),
      createdByPrincipalId: principalId,
      createdAt: now,
      updatedAt: now,
    };
    this.#mcpToolsets.unshift(created);
    return structuredClone(created);
  }

  async listCompletions(filters: CompletionListOptions) {
    this.#guard();
    const rows =
      this.#options.scenario === "empty"
        ? []
        : this.#completions.filter(
            (row) =>
              (!filters.status || row.status === filters.status) &&
              (!filters.modelPreset ||
                row.modelPreset === filters.modelPreset) &&
              (!filters.createdOn ||
                row.startedAt.startsWith(filters.createdOn)),
          );
    const start = Number(filters.cursor ?? 0);
    const end = start + (filters.limit ?? 50);
    const data = rows.slice(start, end).map((row): CompletionSummary => ({
      id: row.id,
      status: row.status,
      modelPreset: row.modelPreset,
      providerModel: row.providerModel,
      streamed: row.streamed,
      format: row.format,
      contentStored: row.contentStored,
      preview: row.preview,
      startedAt: row.startedAt,
      completedAt: row.completedAt,
      inputTokens: row.inputTokens,
      outputTokens: row.outputTokens,
      costMicrounits: row.costMicrounits,
    }));
    return {
      data,
      pageInfo: {
        hasMore: end < rows.length,
        nextCursor: end < rows.length ? String(end) : null,
      },
    };
  }

  async getCompletion(id: string) {
    this.#guard();
    const row = this.#completions.find(
      (item) => item.id === id || item.id === "chatcmpl-" + id,
    );
    if (!row || this.#options.scenario === "empty")
      throw new ConsoleRequestError(404, "Completion not found", "not_found");
    return structuredClone(row);
  }

  async listSessions(filters: ListFilters) {
    this.#guard();
    const data =
      this.#options.scenario === "empty"
        ? []
        : this.#filter(
            this.#sessions,
            filters,
            (item) => `${item.id} ${item.title} ${item.agentName}`,
          );
    return this.#page(data, filters.page, filters.pageSize);
  }

  async getSessionUsage(id: string): Promise<SessionUsage> {
    this.#guard();
    const session = await this.getSession(id);
    const costMicrounits = Math.round(
      (session.observedCostUsd ?? 0) * 1_000_000,
    );
    const totals = {
      modelCalls: 2,
      inputTokens: session.inputTokens,
      cacheReadTokens: session.cacheReadTokens,
      cacheWriteTokens: session.cacheWriteTokens,
      outputTokens: session.outputTokens,
      costMicrounits,
      unpricedCalls: 0,
      costByKind: null,
    };
    const wallMs = Math.max(
      Date.parse(session.lastActivityAt) -
        Date.parse(session.startedAt ?? session.createdAt),
      0,
    );
    const longSessionReads =
      session.cacheReadTokens > 0
        ? Math.round(session.cacheReadTokens * 0.35)
        : 0;
    const shortSessionReads = Math.max(
      0,
      session.cacheReadTokens - longSessionReads,
    );
    const cacheTelemetry = {
      cacheRead5mTokens: shortSessionReads,
      cacheRead1hTokens: longSessionReads,
      cacheReadOver1hTokens: 0,
      longCacheHitCalls: longSessionReads > 0 ? 1 : 0,
      cacheWrite5mTokens: 0,
      cacheWrite1hTokens: session.cacheWriteTokens,
    };
    return {
      sessionId: id,
      sessionCount: 1,
      costProvenance: session.costProvenance,
      ...totals,
      ...cacheTelemetry,
      time: {
        startedAt: session.startedAt,
        completedAt: session.completedAt,
        wallMs,
        activeMs: wallMs,
        modelMs: Math.round(wallMs * 0.7),
        toolMs: Math.round(wallMs * 0.2),
      },
      byAgent: [
        {
          agentId: session.agentId,
          agentName: session.agentName,
          sessionCount: 1,
          modelMs: Math.round(wallMs * 0.7),
          ...totals,
        },
      ],
      byModel: [],
    };
  }

  async getProjectUsageDashboard(
    query: ProjectUsageDashboardQuery = {},
  ): Promise<ProjectUsageDashboard> {
    this.#guard();
    const hourMs = 3_600_000;
    const dayMs = 86_400_000;
    const rawTo = query.to ? new Date(query.to) : new Date();
    const rawFrom = query.from
      ? new Date(query.from)
      : new Date(rawTo.getTime() - 7 * dayMs);
    const spanMs = Math.max(hourMs, rawTo.getTime() - rawFrom.getTime());
    const bucket = query.bucket ?? (spanMs <= 72 * hourMs ? "hour" : "day");
    const stepMs = bucket === "hour" ? hourMs : dayMs;
    const alignedFrom = new Date(
      Math.floor(rawFrom.getTime() / stepMs) * stepMs,
    );
    const alignedTo = new Date(
      Math.max(
        alignedFrom.getTime() + stepMs,
        Math.ceil(rawTo.getTime() / stepMs) * stepMs,
      ),
    );
    const bucketCount = Math.min(
      744,
      Math.max(
        1,
        Math.round((alignedTo.getTime() - alignedFrom.getTime()) / stepMs),
      ),
    );

    const allProfiles = [
      {
        agentId: COMPLETIONS_AGENT_ID,
        agentName: "Completions",
        modelPreset: "global-small-v1",
        model: "openrouter/@preset/global-small",
        ttl: "default" as const,
        callsPerHour: 60,
        runsPerHour: 0,
        failedRate: 0.01,
        inputPerCall: 412,
        cacheReadPerCall: 0,
        cacheWritePerCall: 0,
        outputPerCall: 188,
        inputUsd: 0.5,
        outputUsd: 2.5,
        cacheReadUsd: 0,
        cacheWriteUsd: 0,
        avgMs: 1900,
        read5mShare: 0,
        read1hShare: 0,
        readOver1hShare: 0,
        longHitCallShare: 0,
        confirmedWriteTier: null,
      },
      {
        agentId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        agentName: "Support operator",
        modelPreset: "claude-sonnet-4-6-zdr-v1",
        model: "anthropic/claude-sonnet-4.6",
        ttl: "1h" as const,
        callsPerHour: 1120,
        runsPerHour: 280,
        failedRate: 0.008,
        inputPerCall: 340,
        cacheReadPerCall: 11_400,
        cacheWritePerCall: 950,
        outputPerCall: 290,
        inputUsd: 3,
        cacheReadUsd: 0.3,
        cacheWriteUsd: 6,
        outputUsd: 15,
        avgMs: 1_420,
        read5mShare: 0.58,
        read1hShare: 0.34,
        readOver1hShare: 0,
        longHitCallShare: 0.28,
        confirmedWriteTier: "1h" as const,
      },
      {
        agentId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
        agentName: "Document analyst",
        modelPreset: "claude-sonnet-4-6-zdr-v1",
        model: "anthropic/claude-sonnet-4.6",
        ttl: "default" as const,
        callsPerHour: 640,
        runsPerHour: 190,
        failedRate: 0.012,
        inputPerCall: 1_150,
        cacheReadPerCall: 6_200,
        cacheWritePerCall: 2_800,
        outputPerCall: 410,
        inputUsd: 3,
        cacheReadUsd: 0.3,
        cacheWriteUsd: 3.75,
        outputUsd: 15,
        avgMs: 2_180,
        read5mShare: 0.82,
        read1hShare: 0,
        readOver1hShare: 0,
        longHitCallShare: 0,
        confirmedWriteTier: "5m" as const,
      },
      {
        agentId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
        agentName: "Order triage",
        modelPreset: "gpt-6-1-sol-v1",
        model: "openai/gpt-6.1-sol",
        ttl: "12h" as const,
        callsPerHour: 890,
        runsPerHour: 310,
        failedRate: 0.004,
        inputPerCall: 260,
        cacheReadPerCall: 8_900,
        cacheWritePerCall: 620,
        outputPerCall: 185,
        inputUsd: 2,
        cacheReadUsd: 0.2,
        cacheWriteUsd: 5,
        outputUsd: 10,
        avgMs: 960,
        read5mShare: 0.45,
        read1hShare: 0.32,
        readOver1hShare: 0.15,
        longHitCallShare: 0.36,
        confirmedWriteTier: null,
      },
    ];
    const agentScopedProfiles = allProfiles.filter(
      (profile) => !query.agentId || profile.agentId === query.agentId,
    );
    const availableModels = [
      ...new Set(agentScopedProfiles.map((profile) => profile.model)),
    ].sort();
    const profiles = agentScopedProfiles.filter(
      (profile) => !query.model || profile.model === query.model,
    );

    const hoursPerBucket = bucket === "hour" ? 1 : 24;
    const makeEmpty = () => ({
      runsStarted: 0,
      modelCalls: 0,
      failedCalls: 0,
      inputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 0,
      costMicrounits: 0,
      inputMicrounits: 0,
      cacheReadMicrounits: 0,
      cacheWriteMicrounits: 0,
      outputMicrounits: 0,
      cachedCalls: 0,
      cacheSavingsCalls: 0,
      estimatedCacheSavingsMicrounits: 0,
      durationMs: 0,
      unpricedCalls: 0,
      cacheRead5mTokens: 0,
      cacheRead1hTokens: 0,
      cacheReadOver1hTokens: 0,
      longCacheHitCalls: 0,
      cacheWrite5mTokens: 0,
      cacheWrite1hTokens: 0,
    });
    const addSample = (
      target: ReturnType<typeof makeEmpty>,
      profile: (typeof profiles)[number],
      scale: number,
    ) => {
      const calls = Math.round(profile.callsPerHour * hoursPerBucket * scale);
      const runs = Math.round(profile.runsPerHour * hoursPerBucket * scale);
      const failed = Math.round(calls * profile.failedRate);
      const inputTokens = calls * profile.inputPerCall;
      const cacheReadTokens = calls * profile.cacheReadPerCall;
      const cacheWriteTokens = calls * profile.cacheWritePerCall;
      const outputTokens = calls * profile.outputPerCall;
      const inputMicrounits = Math.round(inputTokens * profile.inputUsd);
      const cacheReadMicrounits = Math.round(
        cacheReadTokens * profile.cacheReadUsd,
      );
      const cacheWriteMicrounits = Math.round(
        cacheWriteTokens * profile.cacheWriteUsd,
      );
      const outputMicrounits = Math.round(outputTokens * profile.outputUsd);
      const costMicrounits =
        inputMicrounits +
        cacheReadMicrounits +
        cacheWriteMicrounits +
        outputMicrounits;
      const uncachedPrompt = Math.round(
        (cacheReadTokens + cacheWriteTokens) * profile.inputUsd,
      );
      const savings =
        uncachedPrompt - (cacheReadMicrounits + cacheWriteMicrounits);
      target.runsStarted += runs;
      target.modelCalls += calls;
      target.failedCalls += failed;
      target.inputTokens += inputTokens;
      target.cacheReadTokens += cacheReadTokens;
      target.cacheWriteTokens += cacheWriteTokens;
      target.outputTokens += outputTokens;
      target.costMicrounits += costMicrounits;
      target.inputMicrounits += inputMicrounits;
      target.cacheReadMicrounits += cacheReadMicrounits;
      target.cacheWriteMicrounits += cacheWriteMicrounits;
      target.outputMicrounits += outputMicrounits;
      target.cachedCalls += cacheReadTokens + cacheWriteTokens > 0 ? calls : 0;
      target.cacheSavingsCalls +=
        cacheReadTokens + cacheWriteTokens > 0 ? calls : 0;
      target.estimatedCacheSavingsMicrounits += savings;
      target.durationMs += calls * profile.avgMs;
      target.cacheRead5mTokens += Math.round(
        cacheReadTokens * profile.read5mShare,
      );
      target.cacheRead1hTokens += Math.round(
        cacheReadTokens * profile.read1hShare,
      );
      target.cacheReadOver1hTokens += Math.round(
        cacheReadTokens * profile.readOver1hShare,
      );
      target.longCacheHitCalls += Math.round(calls * profile.longHitCallShare);
      if (profile.confirmedWriteTier === "5m") {
        target.cacheWrite5mTokens += cacheWriteTokens;
      } else if (profile.confirmedWriteTier === "1h") {
        target.cacheWrite1hTokens += cacheWriteTokens;
      }
    };
    const finalize = (agg: ReturnType<typeof makeEmpty>) => {
      const totalPromptTokens =
        agg.inputTokens + agg.cacheReadTokens + agg.cacheWriteTokens;
      return {
        modelCalls: agg.modelCalls,
        failedCalls: agg.failedCalls,
        inputTokens: agg.inputTokens,
        cacheReadTokens: agg.cacheReadTokens,
        cacheWriteTokens: agg.cacheWriteTokens,
        outputTokens: agg.outputTokens,
        cacheHitRate:
          totalPromptTokens > 0
            ? agg.cacheReadTokens / totalPromptTokens
            : null,
        costMicrounits: agg.costMicrounits,
        costByKind: {
          inputMicrounits: agg.inputMicrounits,
          cacheReadMicrounits: agg.cacheReadMicrounits,
          cacheWriteMicrounits: agg.cacheWriteMicrounits,
          outputMicrounits: agg.outputMicrounits,
        },
        cachedCalls: agg.cachedCalls,
        cacheSavingsCalls: agg.cacheSavingsCalls,
        estimatedCacheSavingsMicrounits:
          agg.cacheSavingsCalls > 0
            ? agg.estimatedCacheSavingsMicrounits
            : null,
        unpricedCalls: agg.unpricedCalls,
        cacheRead5mTokens: agg.cacheRead5mTokens,
        cacheRead1hTokens: agg.cacheRead1hTokens,
        cacheReadOver1hTokens: agg.cacheReadOver1hTokens,
        longCacheHitCalls: agg.longCacheHitCalls,
        cacheWrite5mTokens: agg.cacheWrite5mTokens,
        cacheWrite1hTokens: agg.cacheWrite1hTokens,
      };
    };

    const totalAgg = makeEmpty();
    const byTtlMap = new Map<
      "default" | "1h" | "12h" | "24h",
      ReturnType<typeof makeEmpty>
    >();
    const byAgentMap = new Map<
      string,
      { agentId: string; agentName: string; agg: ReturnType<typeof makeEmpty> }
    >();
    const byModelMap = new Map<
      string,
      {
        modelPreset: string | null;
        model: string;
        agg: ReturnType<typeof makeEmpty>;
      }
    >();

    const nowMs = Date.now();
    const series: ProjectUsageDashboard["series"] = [];
    for (let i = 0; i < bucketCount; i++) {
      const bucketStartMs = alignedFrom.getTime() + i * stepMs;
      const bucketDate = new Date(bucketStartMs);
      // Scale generated traffic to each bucket's elapsed portion and leave
      // future buckets empty so extending `to` past `now` never inflates throughput.
      const elapsedFraction =
        bucketStartMs >= nowMs
          ? 0
          : Math.min(1, Math.max(0, (nowMs - bucketStartMs) / stepMs));
      const wave =
        elapsedFraction > 0
          ? (0.72 + 0.52 * Math.abs(Math.sin((i + 1) * 0.55))) * elapsedFraction
          : 0;
      const pointAgg = makeEmpty();
      if (wave > 0) {
        for (const profile of profiles) {
          addSample(pointAgg, profile, wave);
          addSample(totalAgg, profile, wave);
          const ttlAgg = byTtlMap.get(profile.ttl) ?? makeEmpty();
          addSample(ttlAgg, profile, wave);
          byTtlMap.set(profile.ttl, ttlAgg);
          const agentEntry = byAgentMap.get(profile.agentId) ?? {
            agentId: profile.agentId,
            agentName: profile.agentName,
            agg: makeEmpty(),
          };
          addSample(agentEntry.agg, profile, wave);
          byAgentMap.set(profile.agentId, agentEntry);
          const modelKey = `${profile.modelPreset}\u0000${profile.model}`;
          const modelEntry = byModelMap.get(modelKey) ?? {
            modelPreset: profile.modelPreset,
            model: profile.model,
            agg: makeEmpty(),
          };
          addSample(modelEntry.agg, profile, wave);
          byModelMap.set(modelKey, modelEntry);
        }
      }
      const iso = bucketDate.toISOString();
      series.push({
        bucketStart: iso,
        label:
          bucket === "hour"
            ? `${iso.slice(0, 13).replace("T", " ")}:00`
            : iso.slice(0, 10),
        runsStarted: pointAgg.runsStarted,
        ...finalize(pointAgg),
      });
    }

    const effectiveEndMs = Math.min(
      alignedTo.getTime(),
      Math.max(nowMs, alignedFrom.getTime() + hourMs),
    );
    const totalHours = Math.max(
      1,
      (effectiveEndMs - alignedFrom.getTime()) / hourMs,
    );
    const summaryMetrics = finalize(totalAgg);
    const totalPromptTokens =
      totalAgg.inputTokens +
      totalAgg.cacheReadTokens +
      totalAgg.cacheWriteTokens;

    return {
      from: alignedFrom.toISOString(),
      to: alignedTo.toISOString(),
      bucket,
      filters: {
        agentId: query.agentId ?? null,
        model: query.model ?? null,
      },
      availableModels,
      summary: {
        runsStarted: totalAgg.runsStarted,
        callsPerHour: totalAgg.modelCalls / totalHours,
        averageCallMs:
          totalAgg.modelCalls > 0
            ? Math.round(totalAgg.durationMs / totalAgg.modelCalls)
            : null,
        totalPromptTokens,
        ...summaryMetrics,
      },
      series,
      byCacheTtl: (["default", "1h", "12h", "24h"] as const).flatMap((ttl) => {
        const agg = byTtlMap.get(ttl);
        if (!agg || agg.modelCalls === 0) return [];
        const promptTokens =
          agg.inputTokens + agg.cacheReadTokens + agg.cacheWriteTokens;
        return [
          {
            ttl,
            modelCalls: agg.modelCalls,
            inputTokens: agg.inputTokens,
            cacheReadTokens: agg.cacheReadTokens,
            cacheWriteTokens: agg.cacheWriteTokens,
            outputTokens: agg.outputTokens,
            cacheHitRate:
              promptTokens > 0 ? agg.cacheReadTokens / promptTokens : null,
            costMicrounits: agg.costMicrounits,
            cacheWriteCostMicrounits: agg.cacheWriteMicrounits,
            cachedCalls: agg.cachedCalls,
            cacheSavingsCalls: agg.cacheSavingsCalls,
            estimatedCacheSavingsMicrounits:
              agg.cacheSavingsCalls > 0
                ? agg.estimatedCacheSavingsMicrounits
                : null,
            cacheRead5mTokens: agg.cacheRead5mTokens,
            cacheRead1hTokens: agg.cacheRead1hTokens,
            cacheReadOver1hTokens: agg.cacheReadOver1hTokens,
            longCacheHitCalls: agg.longCacheHitCalls,
            cacheWrite5mTokens: agg.cacheWrite5mTokens,
            cacheWrite1hTokens: agg.cacheWrite1hTokens,
          },
        ];
      }),
      byAgent: [...byAgentMap.values()]
        .map((entry) => ({
          agentId: entry.agentId,
          agentName: entry.agentName,
          runsStarted: entry.agg.runsStarted,
          ...finalize(entry.agg),
        }))
        .sort((a, b) => b.costMicrounits - a.costMicrounits),
      byModel: [...byModelMap.values()]
        .map((entry) => ({
          modelPreset: entry.modelPreset,
          model: entry.model,
          ...finalize(entry.agg),
        }))
        .sort((a, b) => b.costMicrounits - a.costMicrounits),
    };
  }

  async getSession(
    id: string,
    options?: Parameters<ConsoleApi["getSession"]>[1],
  ) {
    this.#guard();
    const value = this.#sessions.find((session) => session.id === id);
    if (!value)
      throw new ConsoleRequestError(404, "Session not found", "not_found");
    const detail = structuredClone(value);
    if (!options?.include) return detail;
    // Like the API, sections that were not asked for are left out.
    const include = new Set(options.include);
    const { runs, transcript, pendingWork, debug, ...header } = detail;
    return {
      ...header,
      events:
        include.has("transcript") || include.has("timeline")
          ? header.events
          : [],
      // The HTTP adapter maps sections the API left out to empty lists.
      skills: include.has("skills") ? header.skills : [],
      delegations: include.has("delegations") ? header.delegations : [],
      ...(runs && include.has("runs") ? { runs } : {}),
      ...(transcript && include.has("transcript") ? { transcript } : {}),
      ...(pendingWork && include.has("pendingWork") ? { pendingWork } : {}),
      ...(debug && include.has("debug") ? { debug } : {}),
    } satisfies SessionDetail;
  }

  async getSessionFile(sessionId: string, path: string): Promise<Uint8Array> {
    this.#guard();
    if (!this.#sessions.some((session) => session.id === sessionId))
      throw new Error("Session not found");
    return new TextEncoder().encode(`Demo workspace file: ${path}\n`);
  }

  async createSession(input: {
    readonly agentId: string;
    readonly title: string;
    readonly initialMessage: string;
    readonly files?: readonly RunFileUpload[];
  }) {
    const agent = this.#agents.find((item) => item.id === input.agentId);
    if (!agent) throw new Error("Agent not found");
    const rootVersion =
      agent.versions.find((version) => version.id === agent.latestVersionId) ??
      agent.versions[0];
    if (agent.version == null || !rootVersion)
      throw new Error("Publish an Agent version before creating a session");
    const now = new Date().toISOString();
    const sessionId = `session_demo_${this.#counter + 1}`;
    // Resolved before anything is recorded, so an unavailable followed
    // delegate or Skill refuses the session like the API's 409 does.
    const resolvedVersions = this.#resolveSessionVersions(
      agent,
      rootVersion,
      sessionId,
      now,
    );
    this.#counter += 1;
    const messageId = `message_demo_${this.#counter}`;
    const detail: SessionDetail = {
      id: sessionId,
      title: input.title,
      status: "queued",
      agentId: agent.id,
      agentName: agent.name,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      observedCostUsd: null,
      costProvenance: "unavailable",
      createdAt: now,
      lastActivityAt: now,
      runId: `run_demo_${this.#counter}`,
      agentVersion: agent.version,
      startedAt: now,
      completedAt: null,
      attempt: 1,
      workspaceFiles: [],
      tools: sessionTools(rootVersion.config),
      delegations: [],
      resolvedVersions,
      suggestion: null,
      events: [
        {
          id: messageId,
          kind: "user",
          title: "User",
          summary: input.initialMessage || "Review the attached file(s).",
          createdAt: now,
          durationMs: null,
          status: "success",
          ...(input.files?.length
            ? { files: demoRunFiles(input.files, messageId) }
            : {}),
        },
      ],
      capabilities: {
        canCancel: true,
        canResume: false,
        canBranchReplay: false,
      },
      skills: resolvedVersions.agentVersions[0]!.skills.flatMap((binding) => {
        const version = this.#skills
          .find((candidate) => candidate.id === binding.skillId)
          ?.versions.find((item) => item.id === binding.skillVersionId);
        return version
          ? [
              {
                skillId: binding.skillId,
                skillVersionId: binding.skillVersionId,
                version: binding.version,
                name: binding.name,
                description: version.description,
                contentHash: version.contentHash,
                status: version.status,
              },
            ]
          : [];
      }),
    };
    this.#sessions.unshift(detail);
    return detail;
  }

  async submitMessage(
    id: string,
    input: Parameters<ConsoleApi["submitMessage"]>[1],
  ) {
    const session = this.#sessions.find((item) => item.id === id);
    if (!session) throw new Error("Session not found");
    this.#counter += 1;
    const now = new Date().toISOString();
    const messageId = `message_demo_${this.#counter}`;
    const settled =
      session.status === "completed" ||
      session.status === "failed" ||
      session.status === "cancelled" ||
      session.status === "timed_out";
    if (!settled && input.mode === "steer") {
      const steeringId = `steer_demo_${this.#counter}`;
      const waitingOn =
        session.status === "waiting_for_approval" &&
        !input.cancelPendingApprovals
          ? ("approval" as const)
          : null;
      const nextStatus =
        session.status === "waiting_for_approval" &&
        input.cancelPendingApprovals
          ? ("running" as const)
          : session.status;
      if (input.cancelPendingApprovals) {
        this.#pending = this.#pending.filter(
          (item) => !(item.kind === "approval" && item.runId === session.runId),
        );
      }
      const steering = {
        id: steeringId,
        organizationId: ORG_ID,
        projectId: PROJECT_ID,
        runId: session.runId,
        threadId: `thread_${session.id}`,
        sessionId: session.id,
        messageId,
        createdByPrincipalId: principalId,
        mode: "steer" as const,
        onSettled: "create_run" as const,
        cancelPendingApprovals: input.cancelPendingApprovals === true,
        state: "queued" as const,
        waitingOn,
        promotedRunId: null,
        redactedContent: input.message || "Review the attached file(s).",
        createdAt: now,
        dispatchedAt: null,
        appliedAt: null,
        updatedAt: now,
      };
      const updated: SessionDetail = {
        ...session,
        status: nextStatus,
        lastActivityAt: now,
        steeringMessages: [...(session.steeringMessages ?? []), steering],
      };
      this.#sessions = this.#sessions.map((item) =>
        item.id === id ? updated : item,
      );
      return updated;
    }
    if (!settled && input.mode === "queue") {
      const updated: SessionDetail = {
        ...session,
        lastActivityAt: now,
        events: [
          ...session.events,
          {
            id: messageId,
            kind: "user",
            title: "User",
            summary: input.message || "Review the attached file(s).",
            createdAt: now,
            durationMs: null,
            status: "pending",
            ...(input.files?.length
              ? { files: demoRunFiles(input.files, messageId) }
              : {}),
          },
        ],
      };
      this.#sessions = this.#sessions.map((item) =>
        item.id === id ? updated : item,
      );
      return updated;
    }
    const updated: SessionDetail = {
      ...session,
      status: "queued",
      runId: `run_demo_${this.#counter}`,
      startedAt: now,
      completedAt: null,
      lastActivityAt: now,
      // A newer run voids the previous run's suggestion.
      suggestion: null,
      steeringMessages: [],
      events: [
        ...session.events,
        {
          id: messageId,
          kind: "user",
          title: "User",
          summary: input.message || "Review the attached file(s).",
          createdAt: now,
          durationMs: null,
          status: "success",
          ...(input.files?.length
            ? { files: demoRunFiles(input.files, messageId) }
            : {}),
        },
      ],
      capabilities: {
        canCancel: true,
        canResume: false,
        canBranchReplay: false,
      },
    };
    this.#sessions = this.#sessions.map((item) =>
      item.id === id ? updated : item,
    );
    return updated;
  }

  async runSessionAction(
    id: string,
    action: "cancel" | "resume" | "branch-replay",
  ) {
    const session = this.#sessions.find((item) => item.id === id);
    if (!session) throw new Error("Session not found");
    const status = action === "cancel" ? "cancelled" : "queued";
    const updated: SessionDetail = {
      ...session,
      status,
      lastActivityAt: new Date().toISOString(),
      capabilities: {
        canCancel: status === "queued",
        canResume: false,
        canBranchReplay: status !== "queued",
      },
    };
    this.#sessions = this.#sessions.map((item) =>
      item.id === id ? updated : item,
    );
    return updated;
  }

  async listPendingWork() {
    this.#guard();
    return structuredClone(
      this.#options.scenario === "empty" ? [] : this.#pending,
    );
  }

  async claimTool(id: string) {
    this.#pending = this.#pending.map((work) =>
      work.kind === "tool" && work.id === id
        ? {
            ...work,
            stage: "caller_claimed",
            claimedBy: "Demo Operator",
            claimFence: String(Number(work.claimFence) + 1),
          }
        : work,
    );
  }

  async submitToolResult(id: string, _fence: string) {
    void _fence;
    this.#pending = this.#pending.filter((work) => work.id !== id);
  }

  async decideApproval(id: string) {
    this.#pending = this.#pending.filter((work) => work.id !== id);
  }

  #currentPresetPrice(presetId: string | null): ModelPresetPrice | null {
    const now = Date.now();
    return (
      this.#modelPresetPrices
        .filter(
          (price) =>
            price.presetId === presetId && Date.parse(price.validFrom) <= now,
        )
        .sort((left, right) =>
          right.validFrom.localeCompare(left.validFrom),
        )[0] ?? null
    );
  }

  async listModelPresets() {
    this.#guard();
    return {
      data: structuredClone(this.#modelPresets).map((preset) => ({
        ...preset,
        price: this.#currentPresetPrice(preset.id),
        limits: this.#currentPresetLimits(preset.id),
        promptCacheTtls: [
          ...demoPromptCacheTtls(
            preset.providerType,
            preset.model,
            preset.settings,
          ),
        ],
      })),
      credentialEncryptionConfigured: true,
    };
  }

  #currentPresetLimits(presetId: string | null): ModelPresetLimits | null {
    return (
      this.#modelPresetLimits
        .filter((limits) => limits.presetId === presetId)
        .sort((left, right) =>
          right.createdAt.localeCompare(left.createdAt),
        )[0] ?? null
    );
  }

  async listModelPresetLimits(presetId: string) {
    this.#guard();
    return structuredClone(
      this.#modelPresetLimits
        .filter((limits) => limits.presetId === presetId)
        .sort((left, right) => right.createdAt.localeCompare(left.createdAt)),
    );
  }

  async setModelPresetLimits(
    presetId: string,
    input: SetModelPresetLimitsInput,
  ): Promise<ModelPresetLimits> {
    this.#guard();
    const preset = this.#modelPresets.find((entry) => entry.id === presetId);
    if (!preset) throw new Error("Model preset not found.");
    const supportedTtls = demoPromptCacheTtls(
      preset.providerType,
      preset.model,
      preset.settings,
    );
    return structuredClone(
      this.#addPresetLimits(presetId, input, supportedTtls),
    );
  }

  #assertPresetLimits(
    input: SetModelPresetLimitsInput,
    supportedTtls: readonly PromptCacheTtl[],
  ): void {
    const {
      contextWindow,
      maxOutputTokens,
      maxPromptCachePrefixChars = null,
      promptCacheTtl = null,
    } = input;
    if (
      contextWindow !== null &&
      (!Number.isInteger(contextWindow) ||
        contextWindow < 1_024 ||
        contextWindow > 10_000_000)
    )
      throw new Error(
        "The context window must be a whole number from 1,024 to 10,000,000 tokens.",
      );
    if (
      maxOutputTokens !== null &&
      (!Number.isInteger(maxOutputTokens) ||
        maxOutputTokens < 1 ||
        maxOutputTokens > 1_000_000)
    )
      throw new Error(
        "The output limit must be a whole number from 1 to 1,000,000 tokens.",
      );
    if (
      contextWindow !== null &&
      maxOutputTokens !== null &&
      maxOutputTokens > contextWindow
    )
      throw new Error(
        "The output limit cannot be larger than the context window.",
      );
    if (
      maxPromptCachePrefixChars !== null &&
      (!Number.isInteger(maxPromptCachePrefixChars) ||
        maxPromptCachePrefixChars < 1 ||
        maxPromptCachePrefixChars >
          MODEL_PRESET_MAX_PROMPT_CACHE_PREFIX_CHARS_MAX)
    )
      throw new Error(
        `The prompt cache prefix limit must be a whole number from 1 to ${MODEL_PRESET_MAX_PROMPT_CACHE_PREFIX_CHARS_MAX.toLocaleString("en-US")} characters.`,
      );
    if (
      promptCacheTtl !== null &&
      (!PROMPT_CACHE_TTLS.includes(promptCacheTtl) ||
        !supportedTtls.includes(promptCacheTtl))
    )
      throw new Error(
        `Selected model does not support prompt cache lifetime ${promptCacheTtl}`,
      );
  }

  #addPresetLimits(
    presetId: string,
    input: SetModelPresetLimitsInput,
    supportedTtls: readonly PromptCacheTtl[],
  ): ModelPresetLimits {
    this.#assertPresetLimits(input, supportedTtls);
    const {
      contextWindow,
      maxOutputTokens,
      maxPromptCachePrefixChars = null,
      promptCacheTtl = null,
    } = input;
    this.#counter += 1;
    const now = new Date(
      Math.max(
        Date.now(),
        ...this.#modelPresetLimits
          .filter((limits) => limits.presetId === presetId)
          .map((limits) => Date.parse(limits.createdAt) + 1),
      ),
    ).toISOString();
    const limits: ModelPresetLimits = {
      id: `55555555-5555-4555-8555-${String(this.#counter).padStart(12, "0")}`,
      presetId,
      contextWindow,
      maxOutputTokens,
      maxPromptCachePrefixChars,
      promptCacheTtl,
      createdByPrincipalId: principalId,
      createdAt: now,
    };
    this.#modelPresetLimits = [...this.#modelPresetLimits, limits];
    return limits;
  }

  async listModelPresetPrices(presetId: string) {
    this.#guard();
    return structuredClone(
      this.#modelPresetPrices
        .filter((price) => price.presetId === presetId)
        .sort((left, right) => right.validFrom.localeCompare(left.validFrom)),
    );
  }

  async setModelPresetPrice(
    presetId: string,
    input: SetModelPresetPriceInput,
  ): Promise<ModelPresetPrice> {
    this.#guard();
    if (!this.#modelPresets.some((preset) => preset.id === presetId))
      throw new Error("Model preset not found.");
    if (
      input.validFrom !== undefined &&
      Date.parse(input.validFrom) < Date.now() - 5 * 60_000
    )
      throw new Error(
        "A price cannot start in the past. Past runs keep the cost they were given.",
      );
    return structuredClone(this.#addPresetPrice(presetId, input));
  }

  #addPresetPrice(
    presetId: string,
    input: SetModelPresetPriceInput,
  ): ModelPresetPrice {
    this.#counter += 1;
    const now = new Date().toISOString();
    const price: ModelPresetPrice = {
      id: `44444444-4444-4444-8444-${String(this.#counter).padStart(12, "0")}`,
      presetId,
      inputUsdPerMillion: input.inputUsdPerMillion,
      cachedInputUsdPerMillion: input.cachedInputUsdPerMillion,
      cacheWriteUsdPerMillion: input.cacheWriteUsdPerMillion,
      outputUsdPerMillion: input.outputUsdPerMillion,
      longContext: input.longContext ?? null,
      validFrom:
        input.validFrom !== undefined && input.validFrom > now
          ? input.validFrom
          : now,
      createdByPrincipalId: principalId,
      createdAt: now,
    };
    this.#modelPresetPrices = [...this.#modelPresetPrices, price];
    return price;
  }

  async listModelProviders() {
    this.#guard();
    return structuredClone(this.#modelProviders);
  }

  async createModelProvider(
    input: CreateModelProviderInput,
  ): Promise<ProjectModelProvider> {
    this.#guard();
    this.#counter += 1;
    const created: ProjectModelProvider = {
      id: `55555555-5555-4555-8555-${String(this.#counter).padStart(12, "0")}`,
      organizationId: ORG_ID,
      key: input.key,
      displayName: input.displayName,
      providerType: input.providerType,
      credentialConfigured: true,
      credentialFingerprint: demoSecretFingerprint(input.key),
      credentialVersion: 1,
      createdByPrincipalId: principalId,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    this.#modelProviders = [...this.#modelProviders, created];
    return structuredClone(created);
  }

  async removeModelProvider(providerId: string): Promise<void> {
    this.#guard();
    const index = this.#modelProviders.findIndex(
      (entry) => entry.id === providerId,
    );
    if (index === -1) throw new Error("Model provider not found.");
    const live = this.#modelPresets.filter(
      (preset) => preset.providerId === providerId,
    ).length;
    if (live > 0)
      throw new Error(
        `${live} model ${live === 1 ? "preset still routes" : "presets still route"} through this connection. Archive ${live === 1 ? "it" : "them"} first.`,
      );
    this.#modelProviders.splice(index, 1);
  }

  async archiveModelPreset(presetId: string): Promise<void> {
    this.#guard();
    const index = this.#modelPresets.findIndex(
      (preset) => preset.id === presetId,
    );
    if (index === -1) throw new Error("Model preset not found.");
    this.#modelPresets.splice(index, 1);
  }

  async rotateModelProviderCredential(
    providerId: string,
    apiKey: string,
  ): Promise<ProjectModelProvider> {
    this.#guard();
    void apiKey;
    const current = this.#modelProviders.find(
      (entry) => entry.id === providerId,
    );
    if (!current) throw new Error("Model provider not found.");
    const updated = {
      ...current,
      credentialVersion: current.credentialVersion + 1,
      credentialFingerprint: demoSecretFingerprint(
        `${providerId}:${current.credentialVersion + 1}`,
      ),
      updatedAt: new Date().toISOString(),
    };
    this.#modelProviders = this.#modelProviders.map((entry) =>
      entry.id === providerId ? updated : entry,
    );
    return structuredClone(updated);
  }

  async listSandboxProviders() {
    this.#guard();
    return {
      data: structuredClone(this.#sandboxProviders),
      credentialEncryptionConfigured: true,
    };
  }

  async listSandboxSnapshots(providerId: string) {
    this.#guard();
    const provider = this.#sandboxProviders.find(
      (entry) => entry.id === providerId,
    );
    if (!provider) throw new Error("Sandbox provider not found.");
    if (provider.providerType === "boxd")
      return {
        data: structuredClone(BOXD_MACHINE_PRESETS),
        providerId,
        providerType: provider.providerType,
      };
    return {
      data: [
        {
          id: DAYTONA_SNAPSHOT_ID,
          providerType: "daytona" as const,
          name: "daytona-small",
          state: "active",
          available: true,
          imageName: "daytonaio/sandbox:0.9.0",
          general: true,
          cpu: 1,
          gpu: 0,
          memoryGiB: 1,
          diskGiB: 3,
          regionIds: ["eu", "us"],
          sandboxClass: "container",
          createdAt: "2026-07-28T14:58:11.540Z",
          updatedAt: "2026-08-20T15:26:23.838Z",
          lastUsedAt: "2026-08-20T15:26:23.827Z",
        },
        {
          id: DAYTONA_LARGE_SNAPSHOT_ID,
          providerType: "daytona" as const,
          name: "daytona-large",
          state: "active",
          available: true,
          imageName: "daytonaio/sandbox:0.9.0",
          general: true,
          cpu: 4,
          gpu: 0,
          memoryGiB: 8,
          diskGiB: 10,
          regionIds: ["eu", "us"],
          sandboxClass: "container",
          createdAt: "2026-07-28T14:58:11.540Z",
          updatedAt: "2026-08-20T15:26:23.838Z",
          lastUsedAt: "2026-08-20T15:26:23.827Z",
        },
      ],
      providerId,
      providerType: "daytona" as const,
    };
  }

  async createSandboxProvider(
    input: CreateSandboxProviderInput,
  ): Promise<ProjectSandboxProvider> {
    this.#guard();
    if (input.providerType === "boxd") {
      const error = boxdConfigurationError(
        input.target,
        input.restrictedEgress,
      );
      if (error) throw new Error(error);
    }
    this.#counter += 1;
    const now = new Date().toISOString();
    const created: ProjectSandboxProvider = {
      id: `66666666-6666-4666-8666-${String(this.#counter).padStart(12, "0")}`,
      organizationId: ORG_ID,
      key: input.key,
      displayName: input.displayName,
      providerType: input.providerType,
      credentialConfigured: true,
      credentialFingerprint: demoSecretFingerprint(input.key),
      credentialVersion: 1,
      target:
        input.providerType === "boxd"
          ? (input.target ?? DEFAULT_BOXD_REGION)
          : input.target,
      restrictedEgress: {
        allowedDomains: [...input.restrictedEgress.allowedDomains],
        allowedCidrs: [...input.restrictedEgress.allowedCidrs],
      },
      createdByPrincipalId: principalId,
      createdAt: now,
      updatedAt: now,
    };
    this.#sandboxProviders = [...this.#sandboxProviders, created];
    return structuredClone(created);
  }

  async rotateSandboxProviderCredential(
    providerId: string,
    apiKey: string,
  ): Promise<ProjectSandboxProvider> {
    this.#guard();
    void apiKey;
    const current = this.#sandboxProviders.find(
      (entry) => entry.id === providerId,
    );
    if (!current) throw new Error("Sandbox provider not found.");
    const updated = {
      ...current,
      credentialVersion: current.credentialVersion + 1,
      credentialFingerprint: demoSecretFingerprint(
        `${providerId}:${current.credentialVersion + 1}`,
      ),
      updatedAt: new Date().toISOString(),
    };
    this.#sandboxProviders = this.#sandboxProviders.map((entry) =>
      entry.id === providerId ? updated : entry,
    );
    return structuredClone(updated);
  }

  async updateSandboxProviderConfiguration(
    providerId: string,
    input: UpdateSandboxProviderConfigurationInput,
  ): Promise<ProjectSandboxProvider> {
    this.#guard();
    const current = this.#sandboxProviders.find(
      (entry) => entry.id === providerId,
    );
    if (!current) throw new Error("Sandbox provider not found.");
    if (current.providerType === "boxd") {
      const error = boxdConfigurationError(
        input.target,
        input.restrictedEgress,
      );
      if (error) throw new Error(error);
    }
    const updated = {
      ...current,
      target:
        current.providerType === "boxd"
          ? (input.target ?? DEFAULT_BOXD_REGION)
          : input.target,
      restrictedEgress: {
        allowedDomains: [...input.restrictedEgress.allowedDomains],
        allowedCidrs: [...input.restrictedEgress.allowedCidrs],
      },
      updatedAt: new Date().toISOString(),
    };
    this.#sandboxProviders = this.#sandboxProviders.map((entry) =>
      entry.id === providerId ? updated : entry,
    );
    return structuredClone(updated);
  }

  #eventWebhookView(webhook: DemoEventWebhook): EventWebhook {
    const previousActive =
      webhook.previousCredentialExpiresAt !== null &&
      Date.parse(webhook.previousCredentialExpiresAt) > Date.now();
    return structuredClone({
      ...webhook,
      previousCredentialExpiresAt: previousActive
        ? webhook.previousCredentialExpiresAt
        : null,
      status: !webhook.enabled
        ? "disabled"
        : webhook.consecutiveFailures > 0
          ? "failing"
          : "active",
      pendingEvents: Math.max(
        0,
        DEMO_COMMITTED_POSITION - Number(webhook.deliveredPosition),
      ),
      cursor: demoEventCursor(webhook.deliveredPosition),
    });
  }

  #findEventWebhook(webhookId: string): DemoEventWebhook {
    const webhook = this.#eventWebhooks.find((entry) => entry.id === webhookId);
    if (!webhook) throw new Error("Event webhook not found");
    return webhook;
  }

  readonly #sentryConnections = new Map<
    string,
    NonNullable<SentryStatus["connection"]>
  >();
  get #sentry() {
    return (
      this.#sentryConnections.get(this.#urlProjectId ?? PROJECT_ID) ?? null
    );
  }
  async getSentry() {
    this.#guard();
    return {
      configured: true,
      oauthAvailable: false,
      connection: this.#sentry,
    };
  }
  async saveSentry(input: SentryInput) {
    this.#guard();
    const { dsn, environment, eventTypes, minimumLevel } =
      parseSentryInput(input);
    if (!dsn && !this.#sentry) throw new Error("Enter a DSN first.");
    this.#sentryConnections.set(this.#urlProjectId ?? PROJECT_ID, {
      environment,
      eventTypes,
      minimumLevel,
      version: (this.#sentry?.version ?? 0) + (dsn ? 1 : 0),
      fingerprint: "demo",
      lastError: null,
      lastDeliveredAt: this.#sentry?.lastDeliveredAt ?? null,
      destination: null,
    });
    return this.getSentry();
  }
  async testSentry() {
    this.#guard();
    if (!this.#sentry) throw new Error("Connect Sentry first.");
    this.#sentry.lastDeliveredAt = new Date().toISOString();
    return { eventId: "demo" };
  }
  async disconnectSentry() {
    this.#guard();
    this.#sentryConnections.delete(this.#urlProjectId ?? PROJECT_ID);
  }
  async startSentryAuthorization(): Promise<never> {
    throw new Error("OAuth is unavailable in demo mode.");
  }
  async exchangeSentryCode(): Promise<never> {
    return this.startSentryAuthorization();
  }
  async listSentryProjects(): Promise<never> {
    return this.startSentryAuthorization();
  }
  async listEventWebhooks(): Promise<EventWebhookList> {
    this.#guard();
    return {
      data: [...this.#eventWebhooks]
        .sort((left, right) => right.createdAt.localeCompare(left.createdAt))
        .map((webhook) => this.#eventWebhookView(webhook)),
      credentialEncryptionConfigured: true,
      privateNetworkEndpointsAllowed:
        this.#options.privateNetworkEndpointsAllowed === true,
    };
  }

  async createEventWebhook(
    input: CreateEventWebhookInput,
  ): Promise<EventWebhook> {
    this.#guard();
    let parsed: ReturnType<typeof parseCreateEventWebhookInput>;
    try {
      parsed = parseCreateEventWebhookInput(input);
    } catch {
      throw new Error(
        "Request must contain a display name, HTTPS endpoint URL, whsec_ signing secret, and valid event kinds",
      );
    }
    const endpointError = demoWebhookEndpointError(
      parsed.endpointUrl,
      this.#options.privateNetworkEndpointsAllowed === true,
    );
    if (endpointError) throw new Error(endpointError);
    if (this.#eventWebhooks.length >= MAX_EVENT_WEBHOOKS_PER_PROJECT)
      throw new Error(
        `A project can have at most ${MAX_EVENT_WEBHOOKS_PER_PROJECT} event webhooks`,
      );
    this.#counter += 1;
    const now = new Date().toISOString();
    const created: DemoEventWebhook = {
      id: `99999999-9999-4999-8999-${String(this.#counter).padStart(12, "0")}`,
      organizationId: ORG_ID,
      projectId: PROJECT_ID,
      displayName: parsed.displayName,
      endpointUrl: new URL(parsed.endpointUrl).href,
      enabled: parsed.enabled,
      disabledReason: parsed.enabled ? null : "user",
      eventKinds: parsed.eventKinds ? [...parsed.eventKinds] : null,
      includeMessageContent: parsed.includeMessageContent,
      credentialConfigured: true,
      credentialFingerprint: demoSecretFingerprint(parsed.signingSecret),
      credentialVersion: 1,
      previousCredentialExpiresAt: null,
      deliveredPosition:
        parsed.deliverFrom === "now" ? String(DEMO_COMMITTED_POSITION) : "0",
      consecutiveFailures: 0,
      nextAttemptAt: now,
      lastAttemptAt: null,
      lastSuccessAt: null,
      lastFailureAt: null,
      lastResponseStatus: null,
      lastErrorCode: null,
      createdByPrincipalId: principalId,
      createdAt: now,
      updatedAt: now,
    };
    this.#eventWebhooks = [...this.#eventWebhooks, created];
    return this.#eventWebhookView(created);
  }

  async updateEventWebhook(
    webhookId: string,
    input: UpdateEventWebhookInput,
  ): Promise<EventWebhook> {
    this.#guard();
    let parsed: ReturnType<typeof parseUpdateEventWebhookInput>;
    try {
      parsed = parseUpdateEventWebhookInput(input);
    } catch {
      throw new Error(
        "Request must change at least one of displayName, endpointUrl, eventKinds, includeMessageContent, or enabled",
      );
    }
    const endpointError =
      parsed.endpointUrl === undefined
        ? undefined
        : demoWebhookEndpointError(
            parsed.endpointUrl,
            this.#options.privateNetworkEndpointsAllowed === true,
          );
    if (endpointError) throw new Error(endpointError);
    const current = this.#findEventWebhook(webhookId);
    const endpointUrl =
      parsed.endpointUrl === undefined
        ? current.endpointUrl
        : new URL(parsed.endpointUrl).href;
    const eventKinds =
      parsed.eventKinds === undefined
        ? current.eventKinds
        : parsed.eventKinds
          ? [...parsed.eventKinds]
          : null;
    // A changed destination or filter starts a fresh batch, like the API.
    const reshape =
      endpointUrl !== current.endpointUrl ||
      JSON.stringify(eventKinds) !== JSON.stringify(current.eventKinds) ||
      (parsed.includeMessageContent !== undefined &&
        parsed.includeMessageContent !== current.includeMessageContent);
    const reenable = parsed.enabled === true && !current.enabled;
    const enabled = parsed.enabled ?? current.enabled;
    const updated: DemoEventWebhook = {
      ...current,
      displayName: parsed.displayName ?? current.displayName,
      endpointUrl,
      eventKinds,
      includeMessageContent:
        parsed.includeMessageContent ?? current.includeMessageContent,
      enabled,
      disabledReason:
        parsed.enabled === undefined
          ? current.disabledReason
          : parsed.enabled
            ? null
            : current.enabled
              ? "user"
              : current.disabledReason,
      consecutiveFailures:
        reshape || reenable ? 0 : current.consecutiveFailures,
      nextAttemptAt:
        reshape || reenable ? new Date().toISOString() : current.nextAttemptAt,
      updatedAt: new Date().toISOString(),
    };
    this.#eventWebhooks = this.#eventWebhooks.map((entry) =>
      entry.id === webhookId ? updated : entry,
    );
    return this.#eventWebhookView(updated);
  }

  async rotateEventWebhookCredential(
    webhookId: string,
    input: RotateEventWebhookCredentialInput,
  ): Promise<EventWebhook> {
    this.#guard();
    let parsed: ReturnType<typeof parseRotateEventWebhookCredentialInput>;
    try {
      parsed = parseRotateEventWebhookCredentialInput(input);
    } catch {
      throw new Error(
        "Request must contain a whsec_ signing secret and an optional previousCredentialTtlSeconds from 0 to 604800",
      );
    }
    const current = this.#findEventWebhook(webhookId);
    const now = Date.now();
    const updated: DemoEventWebhook = {
      ...current,
      credentialFingerprint: demoSecretFingerprint(parsed.signingSecret),
      credentialVersion: current.credentialVersion + 1,
      previousCredentialExpiresAt:
        parsed.previousCredentialTtlSeconds > 0
          ? new Date(
              now + parsed.previousCredentialTtlSeconds * 1000,
            ).toISOString()
          : null,
      consecutiveFailures: 0,
      nextAttemptAt: new Date(now).toISOString(),
      updatedAt: new Date(now).toISOString(),
    };
    this.#eventWebhooks = this.#eventWebhooks.map((entry) =>
      entry.id === webhookId ? updated : entry,
    );
    return this.#eventWebhookView(updated);
  }

  async deleteEventWebhook(webhookId: string): Promise<void> {
    this.#guard();
    this.#findEventWebhook(webhookId);
    this.#eventWebhooks = this.#eventWebhooks.filter(
      (entry) => entry.id !== webhookId,
    );
  }

  async listStorageProviders() {
    this.#guard();
    return {
      data: structuredClone(this.#storageProviders),
      credentialEncryptionConfigured: true,
    };
  }

  async createStorageProvider(
    input: CreateStorageProviderInput,
  ): Promise<ProjectStorageProvider> {
    this.#guard();
    this.#counter += 1;
    const now = new Date().toISOString();
    const makeDefault = input.setDefault || this.#storageProviders.length === 0;
    if (makeDefault)
      this.#storageProviders = this.#storageProviders.map((provider) => ({
        ...provider,
        default: false,
      }));
    const created: ProjectStorageProvider = {
      id: `88888888-8888-4888-8888-${String(this.#counter).padStart(12, "0")}`,
      organizationId: ORG_ID,
      key: input.key,
      displayName: input.displayName,
      providerType: "s3",
      endpoint: input.endpoint,
      region: input.region,
      bucket: input.bucket,
      prefix: input.prefix,
      forcePathStyle: input.forcePathStyle,
      default: makeDefault,
      credentialConfigured: true,
      credentialFingerprint: demoSecretFingerprint(input.key),
      credentialVersion: 1,
      createdByPrincipalId: principalId,
      createdAt: now,
      updatedAt: now,
    };
    this.#storageProviders = [...this.#storageProviders, created];
    return structuredClone(created);
  }

  async rotateStorageProviderCredential(
    providerId: string,
    credential: Pick<
      CreateStorageProviderInput,
      "accessKeyId" | "secretAccessKey" | "sessionToken"
    >,
  ): Promise<ProjectStorageProvider> {
    this.#guard();
    void credential;
    const current = this.#storageProviders.find(
      (provider) => provider.id === providerId,
    );
    if (!current) throw new Error("Storage provider not found.");
    const updated = {
      ...current,
      credentialVersion: current.credentialVersion + 1,
      credentialFingerprint: demoSecretFingerprint(
        `${providerId}:${current.credentialVersion + 1}`,
      ),
      updatedAt: new Date().toISOString(),
    };
    this.#storageProviders = this.#storageProviders.map((provider) =>
      provider.id === providerId ? updated : provider,
    );
    return structuredClone(updated);
  }

  async setDefaultStorageProvider(
    providerId: string,
  ): Promise<ProjectStorageProvider> {
    this.#guard();
    if (!this.#storageProviders.some((provider) => provider.id === providerId))
      throw new Error("Storage provider not found.");
    this.#storageProviders = this.#storageProviders.map((provider) => ({
      ...provider,
      default: provider.id === providerId,
      updatedAt:
        provider.id === providerId
          ? new Date().toISOString()
          : provider.updatedAt,
    }));
    return structuredClone(
      this.#storageProviders.find((provider) => provider.id === providerId)!,
    );
  }

  async listStorageObjects(
    providerId: string,
    query?: { readonly prefix?: string; readonly cursor?: string },
  ): Promise<StorageObjectList> {
    this.#guard();
    if (!this.#storageProviders.some((provider) => provider.id === providerId))
      throw new Error("Storage provider not found.");
    const demoObjects: readonly StorageObjectEntry[] = [
      {
        key: "run-files/runs/run-demo-0001/4f2a11aa-demo/quarterly-report.csv",
        sizeBytes: 48_213,
        lastModifiedAt: "2026-08-18T09:12:00.000Z",
      },
      {
        key: "run-files/runs/run-demo-0001/9c8b22bb-demo/customer-notes.md",
        sizeBytes: 5_120,
        lastModifiedAt: "2026-08-18T09:12:00.000Z",
      },
      {
        key: "workspace-backups/threads/thread-demo-0001/workspace.tar.gz",
        sizeBytes: 1_204_224,
        lastModifiedAt: "2026-08-19T16:40:00.000Z",
      },
      {
        key: "workspace-backups/threads/thread-demo-0001/workspace.manifest.json",
        sizeBytes: 2_048,
        lastModifiedAt: "2026-08-19T16:40:00.000Z",
      },
    ];
    const rawPrefix = query?.prefix ?? "";
    const prefix =
      rawPrefix && !rawPrefix.endsWith("/") ? `${rawPrefix}/` : rawPrefix;
    const folders = new Set<string>();
    const objects: StorageObjectEntry[] = [];
    for (const object of demoObjects) {
      if (!object.key.startsWith(prefix)) continue;
      const remainder = object.key.slice(prefix.length);
      const slash = remainder.indexOf("/");
      if (slash >= 0) folders.add(`${prefix}${remainder.slice(0, slash + 1)}`);
      else objects.push(object);
    }
    return {
      providerId,
      prefix,
      folders: [...folders].sort(),
      objects,
      truncated: false,
    };
  }

  async listModelCatalog(providerId: string, search?: string) {
    this.#guard();
    const provider = this.#modelProviders.find(
      (entry) => entry.id === providerId,
    );
    if (!provider) throw new Error("Model provider not found.");
    const term = search?.trim().toLowerCase();
    return {
      data: structuredClone(modelCatalogSeed).filter(
        (entry) =>
          entry.providerType === provider.providerType &&
          (!term ||
            entry.model.toLowerCase().includes(term) ||
            entry.catalogId.toLowerCase().includes(term) ||
            entry.name.toLowerCase().includes(term)),
      ),
      providerId,
      providerType: provider.providerType,
    };
  }

  async createModelPreset(input: CreateModelPresetInput): Promise<ModelPreset> {
    this.#guard();
    if (this.#modelPresets.some((preset) => preset.key === input.key))
      throw new Error("Model preset key already exists in this project.");
    if (!modelCatalogSeed.some((entry) => entry.model === input.model))
      throw new Error("model is not present in the provider catalog.");
    const catalogEntry = modelCatalogSeed.find(
      (entry) => entry.model === input.model,
    );
    if (
      catalogEntry?.providerType === "openai" &&
      catalogEntry.thinkingCanBeDisabled === false &&
      input.settings &&
      "mode" in input.settings &&
      input.settings.effort === "none"
    )
      throw new Error(
        "Selected OpenAI model requires reasoning effort low or higher",
      );
    if (catalogEntry?.runtimeSupported === false)
      throw new Error(
        "Selected model requires verified runtime metadata before creating a preset",
      );
    const providerType =
      this.#modelProviders.find((entry) => entry.id === input.providerId)
        ?.providerType ?? null;
    const supportedTtls = [
      ...demoPromptCacheTtls(providerType, input.model, input.settings ?? null),
    ];
    this.#counter += 1;
    const created: ModelPreset = {
      id: `44444444-4444-4444-8444-${String(this.#counter).padStart(12, "0")}`,
      organizationId: ORG_ID,
      projectId: PROJECT_ID,
      key: input.key,
      displayName: input.displayName,
      origin: "project",
      providerId: input.providerId,
      providerType,
      model: input.model,
      routing: input.routing,
      settings: input.settings ?? null,
      hosted: true,
      available: true,
      createdByPrincipalId: principalId,
      createdAt: new Date().toISOString(),
      promptCacheTtls: supportedTtls,
    };
    if (input.limits) this.#assertPresetLimits(input.limits, supportedTtls);
    this.#modelPresets = [...this.#modelPresets, created];
    const price = input.price
      ? this.#addPresetPrice(created.id ?? "", input.price)
      : null;
    const limits =
      input.limits &&
      (input.limits.contextWindow !== null ||
        input.limits.maxOutputTokens !== null ||
        (input.limits.maxPromptCachePrefixChars ?? null) !== null ||
        (input.limits.promptCacheTtl ?? null) !== null)
        ? this.#addPresetLimits(created.id ?? "", input.limits, supportedTtls)
        : null;
    return structuredClone({ ...created, price, limits });
  }

  async getSettings(): Promise<SettingsData> {
    this.#guard();
    return structuredClone({
      ...settingsSeed,
      authProvider: "development" as const,
      canManageIapMembers: false,
      canGrantIapOwner: false,
      canManageConfiguration: true,
      isIapDefaultProject: false,
      projects: this.#projects,
      members: this.#members,
      apiKeys: this.#apiKeys,
    });
  }

  async addMember(
    input: Parameters<ConsoleApi["addMember"]>[0],
  ): Promise<void> {
    this.#guard();
    if ("email" in input) {
      const existing = this.#members.find(
        (member) => member.email?.toLowerCase() === input.email.toLowerCase(),
      );
      if (!existing) throw new Error("The user must sign in through IAP first");
      return;
    }
    const existing = this.#members.find(
      (member) => member.subject === input.subject,
    );
    if (existing) {
      this.#members = this.#members.map((member) =>
        member.id === existing.id
          ? { ...member, role: input.role, scopes: [...input.scopes] }
          : member,
      );
      return;
    }
    const name = input.subject.includes("@")
      ? input.subject
          .slice(0, input.subject.indexOf("@"))
          .replaceAll(/[._-]+/gu, " ")
      : input.subject.replaceAll(/[._-]+/gu, " ");
    this.#members = [
      {
        id: crypto.randomUUID(),
        name: name || "Project member",
        subject: input.subject,
        ...(input.subject.includes("@") ? { email: input.subject } : {}),
        role: input.role,
        scopes: [...input.scopes],
        current: false,
      },
      ...this.#members,
    ];
  }

  async updateMemberRole(
    memberId: string,
    role: SettingsData["members"][number]["role"],
  ): Promise<void> {
    this.#guard();
    if (!this.#members.some((member) => member.id === memberId))
      throw new Error("Project member not found");
    this.#members = this.#members.map((member) =>
      member.id === memberId ? { ...member, role } : member,
    );
  }

  async removeMember(memberId: string): Promise<void> {
    this.#guard();
    const member = this.#members.find((entry) => entry.id === memberId);
    if (!member) throw new Error("Project member not found");
    if (member.current)
      throw new Error("The active principal cannot remove itself");
    this.#members = this.#members.filter((entry) => entry.id !== memberId);
  }

  async removeMemberFromProject(memberId: string): Promise<void> {
    return this.removeMember(memberId);
  }

  async createProject(
    input: Parameters<ConsoleApi["createProject"]>[0],
  ): Promise<void> {
    this.#guard();
    if (this.#projects.some((project) => project.slug === input.slug))
      throw new Error("Project slug already exists");
    this.#counter += 1;
    this.#projects = [
      ...this.#projects,
      {
        id: `ffffffff-ffff-4fff-8fff-${String(this.#counter).padStart(12, "0")}`,
        name: input.name,
        slug: input.slug,
        createdAt: new Date().toISOString(),
        current: false,
      },
    ];
  }

  async deleteProject(id: string): Promise<void> {
    this.#guard();
    const project = this.#projects.find((entry) => entry.id === id);
    if (!project) throw new Error("Project not found");
    if (project.current)
      throw new Error("the active project cannot delete itself");
    if (this.#projects.length <= 1)
      throw new Error("the last project of an organization cannot be deleted");
    this.#projects = this.#projects.filter((entry) => entry.id !== id);
  }

  async openProject(id: string): Promise<void> {
    this.#guard();
    // Like the API, an unknown project reads as one the user cannot open.
    if (
      this.deniedProjectIds.has(id) ||
      !this.#projects.some((entry) => entry.id === id)
    )
      throw new ConsoleRequestError(
        403,
        "The signed-in user is not a member of that project",
        "forbidden",
      );
    this.#projects = this.#projects.map((entry) => ({
      ...entry,
      current: entry.id === id,
    }));
  }

  /** A project as a backup holds it; the seeded project owns the demo's configuration. */
  #backupProject(
    project: SettingsData["projects"][number],
  ): ConfigurationBackupProject {
    const restored = this.#restoredConfiguration.get(project.id);
    if (restored)
      return {
        ...structuredClone(restored),
        slug: project.slug,
        name: project.name,
      };
    const empty: ConfigurationBackupProject = {
      slug: project.slug,
      name: project.name,
      modelPresets: [],
      skills: [],
      mcpToolsets: [],
      agents: [],
      eventWebhooks: [],
    };
    if (project.id !== PROJECT_ID) return empty;
    // The demo keeps only some versions, so a backup numbers them from 1.
    const ascending = <T extends { readonly version: number }>(
      versions: readonly T[],
    ) => [...versions].sort((left, right) => left.version - right.version);
    const configured: ConfigurationBackupProject = {
      ...empty,
      modelPresets: this.#modelPresets.flatMap((preset) =>
        preset.origin === "project" && preset.id && preset.providerId
          ? [
              {
                id: preset.id,
                key: preset.key,
                displayName: preset.displayName,
                providerId: preset.providerId,
                model: preset.model,
                routing: preset.routing,
                settings: preset.settings,
                archived: false,
                prices: this.#modelPresetPrices
                  .filter((price) => price.presetId === preset.id)
                  .map((price) => ({
                    id: price.id,
                    inputUsdPerMillion: price.inputUsdPerMillion,
                    cachedInputUsdPerMillion: price.cachedInputUsdPerMillion,
                    cacheWriteUsdPerMillion: price.cacheWriteUsdPerMillion,
                    outputUsdPerMillion: price.outputUsdPerMillion,
                    longContext: price.longContext,
                    validFrom: price.validFrom,
                  })),
                limits: this.#modelPresetLimits
                  .filter((limits) => limits.presetId === preset.id)
                  .map((limits) => ({
                    id: limits.id,
                    contextWindow: limits.contextWindow,
                    maxOutputTokens: limits.maxOutputTokens,
                    maxPromptCachePrefixChars: limits.maxPromptCachePrefixChars,
                    promptCacheTtl: limits.promptCacheTtl,
                    createdAt: limits.createdAt,
                  })),
              },
            ]
          : [],
      ),
      skills: this.#skills.map((skill) => ({
        id: skill.id,
        key: skill.key,
        displayName: skill.displayName,
        disabled: skill.disabledAt !== null,
        archived: false,
        versions: ascending(skill.versions).map((version, index) => ({
          id: version.id,
          version: index + 1,
          name: version.name,
          description: version.description,
          instructions: version.instructions,
          license: null,
          compatibility: null,
          metadata: {},
          allowedTools: null,
          status: version.status,
          files: [...(this.#skillFiles.get(version.id) ?? [])],
        })),
      })),
      mcpToolsets: this.#mcpToolsets.map((toolset) => ({
        id: toolset.id,
        key: toolset.key,
        displayName: toolset.displayName,
        versions: [
          {
            id: toolset.latestVersionId,
            version: 1,
            serverVersionId: toolset.serverVersionId,
            status: toolset.status,
            contentHash: demoContentHash(toolset.latestVersionId),
            tools: toolset.tools.map((tool) => ({
              remoteToolName: tool.remoteToolName,
              approval: tool.approval,
            })),
          },
        ],
      })),
      agents: this.#agents.map((agent) => ({
        id: agent.id,
        key: agent.key,
        name: agent.name,
        description: agent.description || null,
        archived: agent.status === "archived",
        versions: ascending(agent.versions).map((version, index) => ({
          id: version.id,
          version: index + 1,
          publishedAt: version.createdAt,
          config: { ...version.config },
        })),
      })),
      eventWebhooks: this.#eventWebhooks
        .filter((webhook) => webhook.projectId === PROJECT_ID)
        .map((webhook) => ({
          id: webhook.id,
          displayName: webhook.displayName,
          endpointUrl: webhook.endpointUrl,
          enabled: webhook.enabled,
          disabledReason: webhook.disabledReason,
          eventKinds: webhook.eventKinds ? [...webhook.eventKinds] : null,
          includeMessageContent: webhook.includeMessageContent,
          credentialFingerprint: webhook.credentialFingerprint,
        })),
    };
    return structuredClone(configured);
  }

  async downloadConfigurationBackup(): Promise<ConfigurationBackup> {
    this.#guard();
    const backup: ConfigurationBackup = {
      format: CONFIGURATION_BACKUP_FORMAT,
      formatVersion: CONFIGURATION_BACKUP_FORMAT_VERSION,
      exportedAt: new Date().toISOString(),
      organization: {
        slug: settingsSeed.organization.slug,
        name: settingsSeed.organization.name,
      },
      modelProviders: [
        ...this.#modelProviders.map((provider) => ({
          id: provider.id,
          key: provider.key,
          displayName: provider.displayName,
          providerType: provider.providerType,
          archived: false,
          credentialFingerprint: provider.credentialFingerprint,
        })),
        ...this.#archivedModelProviders,
      ],
      sandboxProviders: this.#sandboxProviders.map((provider) => ({
        id: provider.id,
        key: provider.key,
        displayName: provider.displayName,
        providerType: provider.providerType,
        target: provider.target,
        restrictedEgress: provider.restrictedEgress,
        credentialFingerprint: provider.credentialFingerprint,
      })),
      storageProviders: this.#storageProviders.map((provider) => ({
        id: provider.id,
        key: provider.key,
        displayName: provider.displayName,
        providerType: provider.providerType,
        endpoint: provider.endpoint,
        region: provider.region,
        bucket: provider.bucket,
        prefix: provider.prefix,
        forcePathStyle: provider.forcePathStyle,
        default: provider.default,
        credentialFingerprint: provider.credentialFingerprint,
      })),
      mcpServers: this.#mcpServers.map((server) => ({
        id: server.id,
        key: server.key,
        displayName: server.displayName,
        versions: this.#restoredMcpServerVersions.get(server.id) ?? [
          {
            id: server.latestVersionId,
            version: 1,
            endpointUrl: server.endpointUrl,
            transport: server.transport,
            status: server.status,
            contentHash: demoContentHash(server.latestVersionId),
            tools: server.tools.map((tool) => ({
              name: tool.name,
              title: tool.title,
              description: tool.description,
              inputSchema: tool.inputSchema,
              outputSchema: tool.outputSchema,
              schemaHash: tool.schemaHash,
            })),
          },
        ],
      })),
      mcpCredentials: this.#mcpCredentials.map((credential) => ({
        id: credential.id,
        key: credential.key,
        displayName: credential.displayName,
        kind: credential.kind,
        headerName: credential.headerName,
        destination: credential.destination,
        oauth: credential.oauth,
        status: credential.status === "revoked" ? "revoked" : "active",
        credentialFingerprint:
          credential.status === "revoked"
            ? null
            : credential.credentialFingerprint,
      })),
      mcpCredentialPolicies: this.#mcpPolicies.map((policy) => ({
        id: policy.id,
        key: policy.key,
        displayName: policy.displayName,
        versions: this.#restoredMcpPolicyVersions.get(policy.id) ?? [
          {
            id: policy.latestVersionId,
            version: 1,
            credentialId: policy.credentialId,
            exactOrigin: policy.exactOrigin,
            pathPrefix: policy.pathPrefix,
            timeoutMs: policy.timeoutMs,
            maximumResponseBytes: policy.maximumResponseBytes,
            forwardCallContext: policy.forwardCallContext,
            status: policy.status,
            contentHash: demoContentHash(policy.latestVersionId),
          },
        ],
      })),
      projects: this.#projects.map((project) => this.#backupProject(project)),
    };
    return structuredClone(backup);
  }

  /** Mirrors the API's restore plan against the demo organization. */
  #planRestore(backup: ConfigurationBackup): ConfigurationRestorePlan {
    const conflicts: { kind: string; message: string }[] =
      checkConfigurationBackupReferences(backup).map((message) => ({
        kind: "backup",
        message,
      }));
    const warnings: string[] = [];
    const collisions: readonly (readonly [
      string,
      string,
      readonly { readonly key: string }[],
      readonly { readonly key: string }[],
    ])[] = [
      [
        "model_provider",
        "model provider",
        backup.modelProviders.filter((provider) => !provider.archived),
        this.#modelProviders,
      ],
      [
        "sandbox_provider",
        "sandbox provider",
        backup.sandboxProviders,
        this.#sandboxProviders,
      ],
      [
        "storage_provider",
        "storage provider",
        backup.storageProviders,
        this.#storageProviders,
      ],
      ["mcp_server", "MCP server", backup.mcpServers, this.#mcpServers],
      [
        "mcp_credential",
        "MCP credential",
        backup.mcpCredentials,
        this.#mcpCredentials,
      ],
      [
        "mcp_credential_policy",
        "MCP credential policy",
        backup.mcpCredentialPolicies,
        this.#mcpPolicies,
      ],
    ];
    for (const [kind, label, entries, existing] of collisions) {
      const taken = new Set(existing.map((entry) => entry.key));
      for (const entry of entries)
        if (taken.has(entry.key))
          conflicts.push({
            kind,
            message: `The organization already has a ${label} with the key ${entry.key}.`,
          });
    }
    const backupDefault = backup.storageProviders.find(
      (provider) => provider.default,
    );
    if (
      backupDefault &&
      this.#storageProviders.some((provider) => provider.default)
    )
      warnings.push(
        `The organization already has a default storage provider, so ${backupDefault.key} is restored as an additional, non-default provider.`,
      );

    const projects: ConfigurationRestorePlan["projects"] = [];
    for (const project of backup.projects) {
      const existing = this.#projects.find(
        (entry) => entry.slug === project.slug,
      );
      const held = existing
        ? demoProjectContents(this.#backupProject(existing))
        : [];
      projects.push({
        slug: project.slug,
        name: project.name,
        action: !existing
          ? "create"
          : held.length > 0
            ? "blocked"
            : "use_empty_project",
        projectId: existing?.id ?? null,
      });
      if (held.length > 0)
        conflicts.push({
          kind: "project",
          message: `Project ${project.slug} already has configuration (${held.join(", ")}). Restore only fills empty projects.`,
        });
      if (project.eventWebhooks.length > MAX_EVENT_WEBHOOKS_PER_PROJECT)
        conflicts.push({
          kind: "event_webhook",
          message: `Project ${project.slug} has more than ${MAX_EVENT_WEBHOOKS_PER_PROJECT} event webhooks.`,
        });
      for (const webhook of project.eventWebhooks) {
        const problem = demoWebhookEndpointError(
          webhook.endpointUrl,
          this.#options.privateNetworkEndpointsAllowed === true,
        );
        if (problem)
          conflicts.push({
            kind: "event_webhook",
            message: `Event webhook ${webhook.displayName} in project ${project.slug}: ${problem}`,
          });
      }
    }

    const deploymentPresets = new Set(
      this.#modelPresets
        .filter((preset) => preset.origin === "deployment")
        .map((preset) => preset.key),
    );
    for (const project of backup.projects) {
      const presets = new Set(project.modelPresets.map((preset) => preset.key));
      const unavailable = new Set(
        project.agents.flatMap((agent) =>
          agent.versions.flatMap((version) => {
            const key = version.config.modelPreset;
            return typeof key === "string" &&
              !presets.has(key) &&
              !deploymentPresets.has(key)
              ? [key]
              : [];
          }),
        ),
      );
      for (const key of unavailable)
        warnings.push(
          `Agents in project ${project.slug} use the model preset ${key}, which is neither in the backup nor offered by this server. Publish new versions with an available preset before running them.`,
        );
    }
    if (
      backup.projects.some((project) =>
        project.agents.some((agent) =>
          agent.versions.some(
            (version) =>
              (version.config.sandbox as { readonly enabled?: unknown } | null)
                ?.enabled === true,
          ),
        ),
      )
    )
      warnings.push(
        "Agents with a sandbox keep their snapshot or preset IDs. Restore into the same provider account, or publish new versions with a snapshot from the new account.",
      );

    return {
      organization: backup.organization,
      exportedAt: backup.exportedAt,
      ready: conflicts.length === 0,
      projects,
      requiredCredentials: [
        ...backup.modelProviders
          .filter((provider) => !provider.archived)
          .map((provider) => ({
            kind: "model_provider" as const,
            id: provider.id,
            key: provider.key,
            displayName: provider.displayName,
            providerType: provider.providerType,
            projectSlug: null,
            credentialFingerprint: provider.credentialFingerprint,
          })),
        ...backup.sandboxProviders.map((provider) => ({
          kind: "sandbox_provider" as const,
          id: provider.id,
          key: provider.key,
          displayName: provider.displayName,
          providerType: provider.providerType,
          projectSlug: null,
          credentialFingerprint: provider.credentialFingerprint,
        })),
        ...backup.storageProviders.map((provider) => ({
          kind: "storage_provider" as const,
          id: provider.id,
          key: provider.key,
          displayName: provider.displayName,
          providerType: provider.providerType,
          projectSlug: null,
          credentialFingerprint: provider.credentialFingerprint,
        })),
        ...backup.mcpCredentials
          .filter((credential) => credential.status === "active")
          .map((credential) => ({
            kind: "mcp_credential" as const,
            id: credential.id,
            key: credential.key,
            displayName: credential.displayName,
            providerType: credential.kind,
            projectSlug: null,
            credentialFingerprint: credential.credentialFingerprint,
          })),
        ...backup.projects.flatMap((project) =>
          project.eventWebhooks.map((webhook) => ({
            kind: "event_webhook" as const,
            id: webhook.id,
            key: null,
            displayName: webhook.displayName,
            providerType: null,
            projectSlug: project.slug,
            credentialFingerprint: webhook.credentialFingerprint,
          })),
        ),
      ],
      conflicts,
      warnings,
      counts: configurationBackupCounts(backup),
    };
  }

  async previewConfigurationRestore(
    backup: ConfigurationBackup,
  ): Promise<ConfigurationRestorePlan> {
    this.#guard();
    return structuredClone(
      this.#planRestore(
        demoParseBackup(() => parseConfigurationBackup(backup)),
      ),
    );
  }

  async restoreConfiguration(
    input: Parameters<ConsoleApi["restoreConfiguration"]>[0],
  ): Promise<ConfigurationRestoreResult> {
    this.#guard();
    const { backup, credentials } = demoParseBackup(() =>
      parseConfigurationRestoreInput(input),
    );
    const plan = this.#planRestore(backup);
    if (!plan.ready)
      throw new Error(
        `Restore is blocked: ${plan.conflicts.map((conflict) => conflict.message).join(" ")}`,
      );
    const supplied: Readonly<
      Record<
        ConfigurationRestoreCredentialKind,
        Readonly<Record<string, unknown>>
      >
    > = {
      model_provider: credentials.modelProviders,
      sandbox_provider: credentials.sandboxProviders,
      storage_provider: credentials.storageProviders,
      mcp_credential: credentials.mcpCredentials,
      event_webhook: credentials.eventWebhooks,
    };
    const missing = plan.requiredCredentials
      .filter((entry) => supplied[entry.kind][entry.id] === undefined)
      .map(
        (entry) => `${entry.displayName} (${entry.projectSlug ?? entry.key})`,
      );
    if (missing.length > 0)
      throw new Error(`Enter the credentials for: ${missing.join(", ")}`);
    const required = new Set(
      plan.requiredCredentials.map((entry) => `${entry.kind}:${entry.id}`),
    );
    const unexpected = Object.entries(supplied).flatMap(([kind, values]) =>
      Object.keys(values)
        .filter((id) => !required.has(`${kind}:${id}`))
        .map((id) => `${kind} ${id}`),
    );
    if (unexpected.length > 0)
      throw new Error(
        `Credentials were given for entries this backup does not need: ${unexpected.join(", ")}`,
      );

    // Shared connections. Only a fingerprint of each entered key is kept.
    const now = new Date().toISOString();
    const owned = {
      organizationId: ORG_ID,
      createdByPrincipalId: principalId,
      createdAt: now,
      updatedAt: now,
    };
    const credential = (secret: string) => ({
      credentialConfigured: true as const,
      credentialFingerprint: demoSecretFingerprint(secret),
      credentialVersion: 1,
    });
    this.#archivedModelProviders = [
      ...this.#archivedModelProviders,
      ...structuredClone(
        backup.modelProviders.filter((provider) => provider.archived),
      ),
    ];
    this.#modelProviders = [
      ...this.#modelProviders,
      ...backup.modelProviders
        .filter((provider) => !provider.archived)
        .map((provider) => ({
          ...owned,
          ...credential(credentials.modelProviders[provider.id] ?? ""),
          id: provider.id,
          key: provider.key,
          displayName: provider.displayName,
          providerType: provider.providerType,
        })),
    ];
    this.#sandboxProviders = [
      ...this.#sandboxProviders,
      ...backup.sandboxProviders.map((provider) => ({
        ...owned,
        ...credential(credentials.sandboxProviders[provider.id] ?? ""),
        id: provider.id,
        key: provider.key,
        displayName: provider.displayName,
        providerType: provider.providerType,
        target: provider.target,
        restrictedEgress: provider.restrictedEgress,
      })),
    ];
    const keepDefault = this.#storageProviders.some(
      (provider) => provider.default,
    );
    this.#storageProviders = [
      ...this.#storageProviders,
      ...backup.storageProviders.map((provider) => ({
        ...owned,
        ...credential(
          credentials.storageProviders[provider.id]?.secretAccessKey ?? "",
        ),
        id: provider.id,
        key: provider.key,
        displayName: provider.displayName,
        providerType: provider.providerType,
        endpoint: provider.endpoint,
        region: provider.region,
        bucket: provider.bucket,
        prefix: provider.prefix,
        forcePathStyle: provider.forcePathStyle,
        default: provider.default && !keepDefault,
      })),
    ];
    for (const server of backup.mcpServers) {
      const latest = server.versions.at(-1)!;
      this.#restoredMcpServerVersions.set(
        server.id,
        structuredClone(server.versions),
      );
      this.#mcpServers.push({
        ...owned,
        id: server.id,
        key: server.key,
        displayName: server.displayName,
        latestVersionId: latest.id,
        version: latest.version,
        endpointUrl: latest.endpointUrl,
        transport: latest.transport,
        status: latest.status,
        // The server validates each tool schema as it restores it.
        tools: latest.tools as McpServer["tools"],
        lastDiscoveredAt: null,
      });
    }
    for (const entry of backup.mcpCredentials) {
      const secret = credentials.mcpCredentials[entry.id];
      this.#mcpCredentials.push({
        ...owned,
        ...credential(secret ?? ""),
        ...(secret
          ? {}
          : {
              credentialFingerprint:
                entry.credentialFingerprint ?? "000000000000",
            }),
        id: entry.id,
        key: entry.key,
        displayName: entry.displayName,
        kind: entry.kind,
        headerName: entry.headerName,
        destination: entry.destination,
        oauth: entry.oauth,
        status: entry.status,
      });
    }
    for (const policy of backup.mcpCredentialPolicies) {
      const latest = policy.versions.at(-1)!;
      this.#restoredMcpPolicyVersions.set(
        policy.id,
        structuredClone(policy.versions),
      );
      this.#mcpPolicies.push({
        ...owned,
        id: policy.id,
        key: policy.key,
        displayName: policy.displayName,
        latestVersionId: latest.id,
        version: latest.version,
        credentialId: latest.credentialId,
        exactOrigin: latest.exactOrigin,
        pathPrefix: latest.pathPrefix,
        timeoutMs: latest.timeoutMs,
        maximumResponseBytes: latest.maximumResponseBytes,
        forwardCallContext: latest.forwardCallContext,
        status: latest.status,
      });
    }

    // Projects: new slugs are created, empty projects are filled. The demo
    // shows one set of agents and Skills for every project, so its pages keep
    // showing those; restored projects appear in the project list and in
    // later backups.
    const projects = plan.projects.map((target, index) => {
      const project = backup.projects[index]!;
      let projectId = target.projectId;
      if (projectId !== null)
        this.#projects = this.#projects.map((entry) =>
          entry.id === projectId ? { ...entry, name: project.name } : entry,
        );
      else {
        this.#counter += 1;
        projectId = `ffffffff-ffff-4fff-8fff-${String(this.#counter).padStart(12, "0")}`;
        this.#projects = [
          ...this.#projects,
          {
            id: projectId,
            name: project.name,
            slug: project.slug,
            createdAt: now,
            current: false,
          },
        ];
      }
      this.#restoredConfiguration.set(projectId, structuredClone(project));
      return {
        slug: project.slug,
        projectId,
        created: target.action === "create",
      };
    });
    return {
      restored: true,
      projects,
      counts: plan.counts,
      warnings: plan.warnings,
    };
  }

  async createApiKey(input: CreateApiKeyInput): Promise<CreatedApiKey> {
    this.#guard();
    this.#counter += 1;
    const suffix = String(this.#counter).padStart(10, "0");
    const key: ApiKeySummary = {
      id: `key_demo_${suffix}`,
      name: input.name,
      prefix: `demo${suffix}`,
      scopes: [...input.scopes],
      access: input.access,
      lastUsedAt: null,
    };
    this.#apiKeys = [key, ...this.#apiKeys];
    return {
      ...structuredClone(key),
      shown: true,
      secret: `oao_demo${suffix}_demo-only-secret-value-${suffix}`,
    };
  }

  connectEvents(
    input: Parameters<ConsoleApi["connectEvents"]>[0],
  ): EventConnection {
    let closed = false;
    const delay = this.#options.eventDelayMs ?? 1200;
    queueMicrotask(() => {
      if (!closed && !input.signal?.aborted) input.onOpen?.();
    });
    const timer = setTimeout(() => {
      if (closed || input.signal?.aborted) return;
      const event: ProductEvent = {
        id: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
        organizationId: ORG_ID,
        projectId: input.projectId ?? PROJECT_ID,
        aggregateType: "run",
        aggregateId: sessionsSeed[0]!.runId,
        aggregateSequence: 12,
        projectPosition: "42",
        kind: "run.state_changed",
        publicPayload: {
          state: "waiting_for_approval",
          sessionId: sessionsSeed[0]!.id,
        },
        occurredAt: "2026-08-20T07:05:44.000Z",
      };
      input.onCursor("djE6NDI");
      input.onEvent(event);
    }, delay);
    const close = () => {
      closed = true;
      clearTimeout(timer);
    };
    input.signal?.addEventListener("abort", close, {
      once: true,
    });
    return { close };
  }
}

export function createDemoApiFromLocation(): DemoConsoleApi {
  const scenario = new URLSearchParams(window.location.search).get("demo");
  return new DemoConsoleApi({
    scenario:
      scenario === "empty" || scenario === "error" ? scenario : "default",
  });
}
