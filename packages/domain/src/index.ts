import type { ModelCallUsage, ModelPriceRates } from "./model-pricing.js";

export type Brand<T, Name extends string> = T & { readonly __brand: Name };

export type OrganizationId = Brand<string, "OrganizationId">;
export type ProjectId = Brand<string, "ProjectId">;
export type PrincipalId = Brand<string, "PrincipalId">;
export type AgentDefinitionId = Brand<string, "AgentDefinitionId">;
export type AgentVersionId = Brand<string, "AgentVersionId">;
export type SkillId = Brand<string, "SkillId">;
export type SkillVersionId = Brand<string, "SkillVersionId">;
export type ThreadId = Brand<string, "ThreadId">;
export type SessionId = Brand<string, "SessionId">;
export type RunId = Brand<string, "RunId">;
export type MessageId = Brand<string, "MessageId">;
export type ToolCallId = Brand<string, "ToolCallId">;
export type ApprovalId = Brand<string, "ApprovalId">;
export type EventId = Brand<string, "EventId">;
export type DelegationId = Brand<string, "DelegationId">;
export type WorkspaceId = Brand<string, "WorkspaceId">;

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;

export function brandedId<T extends Brand<string, string>>(value: string): T {
  if (!UUID_PATTERN.test(value)) throw new TypeError(`Invalid UUID: ${value}`);
  return value as T;
}

export interface TenantIdentity {
  readonly organizationId: OrganizationId;
  readonly projectId: ProjectId;
}

export interface Principal extends TenantIdentity {
  readonly id: PrincipalId;
  readonly kind: "human" | "api_key" | "service";
  readonly subject: string;
  /** Optional presentation metadata supplied by the active auth provider. */
  readonly displayName?: string;
  readonly scopes: ReadonlySet<AuthorizationScope>;
  /**
   * Set when the principal may act only inside its own project, such as an
   * API key restricted to one project. It cannot see other projects or change
   * resources the whole organization shares.
   */
  readonly projectRestricted?: boolean;
  /**
   * Set when an agent's OAO tool acts through a run token: the principal is
   * the run's creator and this is the run acting for it.
   */
  readonly actingRunId?: string;
}

export const AUTHORIZATION_ACTIONS = [
  "agent:read",
  "agent:write",
  "skill:read",
  "skill:write",
  "skill:bind",
  "skill:revoke",
  "mcp:read",
  "mcp:write",
  "mcp:discover",
  "mcp:bind",
  "mcp:execute",
  "credential:read_metadata",
  "credential:write",
  "credential:rotate",
  "credential:revoke",
  "completion:create",
  "session:read",
  "session:write",
  "run:create",
  "run:read",
  "run:cancel",
  "tool_call:claim",
  "tool_call:submit",
  "approval:resolve",
  "delegation:read",
  "delegation:message",
  "delegation:cancel",
  "audit:read",
  "project:admin",
] as const;
export type AuthorizationAction = (typeof AUTHORIZATION_ACTIONS)[number];
export type AuthorizationScope = AuthorizationAction | "*";

export function isAuthorized(
  principal: Principal,
  action: AuthorizationAction,
  tenant: TenantIdentity,
): boolean {
  return (
    principal.organizationId === tenant.organizationId &&
    principal.projectId === tenant.projectId &&
    (principal.scopes.has("*") || principal.scopes.has(action))
  );
}

export const RUN_STATES = [
  "queued",
  "running",
  "waiting_for_tool",
  "waiting_for_approval",
  "retry_scheduled",
  "completed",
  "failed",
  "cancelled",
  "timed_out",
] as const;
export type RunState = (typeof RUN_STATES)[number];

const RUN_TRANSITIONS: Readonly<Record<RunState, ReadonlySet<RunState>>> = {
  queued: new Set([
    "running",
    "retry_scheduled",
    "cancelled",
    "failed",
    "timed_out",
  ]),
  retry_scheduled: new Set(["queued", "cancelled", "failed", "timed_out"]),
  running: new Set([
    "waiting_for_tool",
    "waiting_for_approval",
    "completed",
    "failed",
    "cancelled",
    "timed_out",
  ]),
  waiting_for_tool: new Set([
    "running",
    "waiting_for_approval",
    "failed",
    "cancelled",
    "timed_out",
  ]),
  waiting_for_approval: new Set([
    "running",
    "waiting_for_tool",
    "failed",
    "cancelled",
    "timed_out",
  ]),
  completed: new Set(),
  failed: new Set(),
  cancelled: new Set(),
  timed_out: new Set(),
};

export interface RunTransitionContext {
  readonly admitted: boolean;
  readonly hasAdmissionHead: boolean;
}

export type RunTransitionDecision =
  | { readonly allowed: true }
  | {
      readonly allowed: false;
      readonly reason:
        | "terminal_state"
        | "illegal_transition"
        | "retry_after_admission"
        | "reserved_cancellation";
    };

export function evaluateRunTransition(
  from: RunState,
  to: RunState,
  context: RunTransitionContext,
): RunTransitionDecision {
  if (from === to) return { allowed: true };
  if (RUN_TRANSITIONS[from].size === 0)
    return { allowed: false, reason: "terminal_state" };
  if (!RUN_TRANSITIONS[from].has(to))
    return { allowed: false, reason: "illegal_transition" };
  if (to === "retry_scheduled" && context.admitted)
    return { allowed: false, reason: "retry_after_admission" };
  if (
    (from === "queued" || from === "retry_scheduled") &&
    to === "cancelled" &&
    context.hasAdmissionHead
  ) {
    return { allowed: false, reason: "reserved_cancellation" };
  }
  return { allowed: true };
}

export function assertRunTransition(
  from: RunState,
  to: RunState,
  context: RunTransitionContext,
): void {
  const decision = evaluateRunTransition(from, to, context);
  if (!decision.allowed)
    throw new IllegalRunTransitionError(from, to, decision.reason);
}

export class IllegalRunTransitionError extends Error {
  constructor(
    readonly from: RunState,
    readonly to: RunState,
    readonly reason: Exclude<
      RunTransitionDecision,
      { allowed: true }
    >["reason"],
  ) {
    super(`Cannot transition run from ${from} to ${to}: ${reason}`);
    this.name = "IllegalRunTransitionError";
  }
}

export type AdmissionState = "reserved" | "ambiguous" | "admitted";
export interface ThreadAdmissionHead extends TenantIdentity {
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly state: AdmissionState;
  readonly fence: bigint;
}

export function canInstallAdmissionHead(
  existing: ThreadAdmissionHead | undefined,
  candidateRunId: RunId,
): boolean {
  return existing === undefined || existing.runId === candidateRunId;
}

export type DeepReadonly<T> = T extends (...args: never[]) => unknown
  ? T
  : T extends readonly (infer U)[]
    ? readonly DeepReadonly<U>[]
    : T extends object
      ? { readonly [K in keyof T]: DeepReadonly<T[K]> }
      : T;

export interface AgentConfig {
  readonly systemPrompt: string;
  readonly modelPreset: string;
  readonly tools: readonly {
    readonly name: string;
    readonly owner: "runtime" | "caller";
    readonly approval: "never" | "always";
  }[];
  readonly sandboxPolicy: {
    readonly enabled: boolean;
    readonly network: "none" | "restricted";
  };
  readonly limits: { readonly maxTurns: number; readonly timeoutMs: number };
}
export type ImmutableAgentConfig = DeepReadonly<AgentConfig>;

export interface ClockPort {
  now(): Date;
}
export interface IdPort {
  next<T extends Brand<string, string>>(): T;
}
export interface ModelRequest {
  readonly modelPreset: string;
  readonly messages: readonly {
    readonly role: "system" | "user" | "assistant" | "tool";
    readonly content: string;
  }[];
  readonly idempotencyKey: string;
}
export interface ModelResponse {
  readonly redactedText: string;
  readonly finishReason: "stop" | "tool_call" | "length" | "error";
  readonly usage: {
    readonly inputTokens: number;
    readonly outputTokens: number;
    readonly cacheReadTokens: number;
    readonly cacheWriteTokens: number;
  };
  readonly providerRequestId?: string;
}
export interface ModelPort {
  invoke(request: ModelRequest, signal?: AbortSignal): Promise<ModelResponse>;
}
export interface SandboxPort {
  create(input: {
    readonly tenant: TenantIdentity;
    readonly idempotencyKey: string;
  }): Promise<{ readonly sandboxRef: string }>;
  execute(input: {
    readonly sandboxRef: string;
    readonly command: string;
    readonly timeoutMs: number;
  }): Promise<{ readonly exitCode: number; readonly redactedOutput: string }>;
  stop(sandboxRef: string): Promise<void>;
}
export interface RuntimePort {
  submit(input: {
    readonly tenant: TenantIdentity;
    readonly runId: RunId;
    readonly idempotencyKey: string;
  }): Promise<{ readonly canonicalRunRef: string }>;
  abort(input: {
    readonly tenant: TenantIdentity;
    readonly runId: RunId;
    readonly idempotencyKey: string;
  }): Promise<void>;
}
export interface AuthTenantPort {
  authenticate(token: string): Promise<Principal | undefined>;
}
export interface ArtifactPort {
  put(input: {
    readonly tenant: TenantIdentity;
    readonly key: string;
    readonly bytes: Uint8Array;
    readonly contentType: string;
  }): Promise<{ readonly ref: string }>;
}
export interface StoredArtifact {
  readonly tenant: TenantIdentity;
  readonly key: string;
  readonly bytes: Uint8Array;
  readonly contentType: string;
  readonly etag?: string;
}
export interface ArtifactMetadata {
  readonly tenant: TenantIdentity;
  readonly key: string;
  readonly contentLength: number;
  readonly contentType: string;
  readonly etag?: string;
}
export interface ArtifactObjectEntry {
  readonly key: string;
  readonly sizeBytes: number;
  readonly lastModifiedAt?: string;
}
export interface ArtifactObjectList {
  readonly prefix: string;
  readonly folders: readonly string[];
  readonly objects: readonly ArtifactObjectEntry[];
  readonly truncated: boolean;
  readonly cursor?: string;
}
export interface ArtifactStorePort extends ArtifactPort {
  get(input: {
    readonly tenant: TenantIdentity;
    readonly key: string;
  }): Promise<StoredArtifact | undefined>;
  list(input: {
    readonly tenant: TenantIdentity;
    readonly prefix?: string;
    readonly cursor?: string;
    readonly limit?: number;
  }): Promise<ArtifactObjectList>;
  head(input: {
    readonly tenant: TenantIdentity;
    readonly key: string;
  }): Promise<ArtifactMetadata | undefined>;
  delete(input: {
    readonly tenant: TenantIdentity;
    readonly key: string;
  }): Promise<void>;
}
export interface ProjectArtifactStoreResolution {
  readonly providerId: string;
  readonly store: ArtifactStorePort;
}
export interface ProjectArtifactStoreResolverPort {
  resolve(input: {
    readonly tenant: TenantIdentity;
    readonly providerId?: string;
  }): Promise<ProjectArtifactStoreResolution | undefined>;
}
export interface TelemetryPort {
  record(
    name: string,
    attributes: Readonly<Record<string, string | number | boolean>>,
  ): void;
}

const REDACTED = "[REDACTED]";
const SAFE_TOKEN_METADATA_KEYS =
  /^(?:(?:cached)?(?:input|output)|total|reasoning)tokens?$|^tokencounts?$/u;
const SENSITIVE_TOKEN_KEYS =
  /^(?:tokens?|(?:access|api|auth|bearer|csrf|id|oauth|personalaccess|provider|refresh|session)tokens?)$/u;
const SENSITIVE_KEY_MARKERS =
  /(?:authorization|cookie|password|passwd|secret|rawprompt|rawpayload|toolpayload|reasoning|chainofthought)/u;
const SENSITIVE_EXACT_KEYS = new Set([
  "authorization",
  "authorizationheader",
  "cookie",
  "cookies",
  "setcookie",
  "password",
  "passwd",
  "dbpassword",
  "secret",
  "secrets",
  "secretkey",
  "secretvalue",
  "clientsecret",
  "apisecret",
  "apikey",
  "accesskey",
  "privatekey",
  "signingsecret",
  "webhooksecret",
  "rawprompt",
  "rawprompts",
  "promptraw",
  "rawpayload",
  "rawpayloads",
  "payloadraw",
  "toolpayload",
  "toolpayloads",
  "reasoning",
  "reasoningcontent",
  "rawreasoning",
  "chainofthought",
  "chainofthoughts",
  "cot",
]);

export function normalizePublicKey(key: string): string {
  return key
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^a-z0-9]/gu, "");
}

export function isSensitivePublicKey(key: string): boolean {
  const normalized = normalizePublicKey(key);
  if (SAFE_TOKEN_METADATA_KEYS.test(normalized)) return false;
  return (
    SENSITIVE_EXACT_KEYS.has(normalized) ||
    SENSITIVE_TOKEN_KEYS.test(normalized) ||
    SENSITIVE_KEY_MARKERS.test(normalized)
  );
}

export type PublicValue =
  | null
  | boolean
  | number
  | string
  | readonly PublicValue[]
  | { readonly [key: string]: PublicValue };

export class UnsafePublicPayloadError extends TypeError {
  constructor(
    readonly key: string,
    readonly path: string,
  ) {
    super(`Unsafe public payload key: ${key}`);
    this.name = "UnsafePublicPayloadError";
  }
}

/**
 * Masks sensitive keys and makes text storable in `jsonb` through
 * {@link jsonbSafeText}. Values keep their shape otherwise, because some
 * callers pass the result on as real tool arguments.
 */
export function redactForPublic(value: unknown): PublicValue {
  return jsonbSafeValue(redactKeysForPublic(value), false);
}

function redactKeysForPublic(value: unknown): PublicValue {
  if (value === null || typeof value === "boolean" || typeof value === "number")
    return value;
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(redactKeysForPublic);
  if (typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, nested]) => [
        key,
        isSensitivePublicKey(key) ? REDACTED : redactKeysForPublic(nested),
      ]),
    );
  }
  return String(value);
}

function publicPayloadPath(path: string, key: string): string {
  return /^[A-Za-z_$][A-Za-z0-9_$]*$/u.test(key)
    ? `${path}.${key}`
    : `${path}[${JSON.stringify(key)}]`;
}

function assertPublicPayloadAt(value: PublicValue, path: string): void {
  if (Array.isArray(value)) {
    value.forEach((nested, index) =>
      assertPublicPayloadAt(nested, `${path}[${index}]`),
    );
    return;
  }
  if (value !== null && typeof value === "object") {
    for (const [key, nested] of Object.entries(value)) {
      if (isSensitivePublicKey(key))
        throw new UnsafePublicPayloadError(key, publicPayloadPath(path, key));
      assertPublicPayloadAt(nested, publicPayloadPath(path, key));
    }
  }
}

export function assertPublicPayload(value: PublicValue): void {
  assertPublicPayloadAt(value, "$");
}

/** Replaces image bytes in stored tool and model output. */
export const OMITTED_IMAGE_DATA = "[image data omitted]";

/**
 * PostgreSQL `jsonb` rejects the `\u0000` escape and unpaired UTF-16
 * surrogates, so tool and model text replaces both with U+FFFD before storage.
 */
export function jsonbSafeText(value: string): string {
  return value.replaceAll("\0", "\uFFFD").toWellFormed();
}

function jsonbSafeValue(value: PublicValue, omitImages: boolean): PublicValue {
  if (typeof value === "string") return jsonbSafeText(value);
  if (Array.isArray(value))
    return value.map((nested) => jsonbSafeValue(nested, omitImages));
  if (value === null || typeof value !== "object") return value;
  const record = value as { readonly [key: string]: PublicValue };
  const isImage =
    omitImages && record.type === "image" && typeof record.data === "string";
  return Object.fromEntries(
    Object.entries(record).map(([key, nested]) => [
      jsonbSafeText(key),
      isImage && key === "data"
        ? OMITTED_IMAGE_DATA
        : jsonbSafeValue(nested, omitImages),
    ]),
  );
}

/**
 * Makes a stored copy of tool or model output safe for `jsonb`: every string
 * and key becomes {@link jsonbSafeText}, and the `data` of image content
 * blocks (`{ type: "image", data }`) becomes {@link OMITTED_IMAGE_DATA}.
 */
export function jsonbSafePublicValue(value: PublicValue): PublicValue {
  return jsonbSafeValue(value, true);
}

/**
 * Makes every string and key of a value {@link jsonbSafeText} and keeps image
 * data, for output that is returned to the model as well as stored.
 */
export function jsonbSafeStrings(value: PublicValue): PublicValue {
  return jsonbSafeValue(value, false);
}

export {
  serializeSkillPackageForHash,
  serializeLegacySkillPackageForHash,
} from "./skill-package.js";

export {
  priceModelCall,
  modelCallCost,
  type ModelCallUsage,
  type ModelCallCost,
  type ModelCostByKind,
  type ModelPriceRates,
  type ModelPriceTier,
  type ModelUsageCounts,
} from "./model-pricing.js";

export interface FailureDiagnostic {
  stage: string;
  operation: string;
  cause: string;
  frames?: { filename: string; lineno: number; colno: number }[];
  provider?: string;
  previousState?: string;
  elapsedMs?: number;
  status?: number;
  sandboxId?: string;
  recoveryCause?: string;
  restoreStarted?: boolean;
  source?: string;
}
export interface Observation {
  id: string;
  type: string;
  level: "debug" | "info" | "warning" | "error" | "fatal";
  service: "api" | "runtime-worker";
  timestamp: Date;
  organizationId?: string;
  projectId?: string;
  runId?: string;
  sessionId?: string;
  threadId?: string;
  agentVersionId?: string;
  requestId?: string;
  outcome?: string;
  modelStarted?: boolean;
  diagnostic?: FailureDiagnostic;
}
export interface ObservabilityPlugin {
  deliver(
    event: Observation,
  ): Promise<{ status: number; retryAfterMs?: number }>;
}

export { safeDiagnostic } from "./diagnostic.js";

export type CompletionEvent =
  | { type: "start" }
  | {
      type: "text";
      delta: string;
      logprobs?: unknown[];
      usage?: ModelCallUsage | null;
    }
  | {
      type: "done";
      finishReason: "stop" | "length";
      usage: ModelCallUsage | null;
    }
  | {
      type: "error";
      badRequest?: string;
      usage: ModelCallUsage | null;
    };

export interface CompletionPort<Preset, Request> {
  prepare(
    preset: Preset,
    request: Request,
  ):
    | { unsupported: string }
    | {
        catalogPrice?: ModelPriceRates;
        promptCacheTtl?: string | null;
        stream(signal: AbortSignal): AsyncIterable<CompletionEvent>;
      };
}
