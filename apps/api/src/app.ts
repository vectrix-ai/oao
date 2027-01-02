import {
  registerCompletionRoutes,
  isOpenAIPath,
  openAIError,
  type ChatPort,
} from "./completions.js";
import { FILE_REFERENCE_ID, FILE_DELIVERY_HEADER } from "@oao/contracts";
import { downloadFileReference } from "@oao/db-postgres";
import { runRequest } from "./store.js";
import { routePath } from "hono/route";
import { registerSentry } from "./sentry.js";
import { enqueueProblem, type SentryOAuth } from "@oao/observability-sentry";
import { safeDiagnostic } from "@oao/domain";
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import {
  parseWorkspaceBackupManifest,
  streamWorkspaceBackupFile,
  workspaceBackupManifestObjectKey,
} from "@oao/artifact-s3";
import type { AuthSession, AuthTenantAdapter } from "@oao/auth-core";
import { readCookie } from "@oao/auth-core";
import {
  isOpenRouterProviderType,
  DEFAULT_ANTHROPIC_MODEL_GENERATION_SETTINGS,
  DEFAULT_OPENAI_MODEL_GENERATION_SETTINGS,
  DEFAULT_XAI_MODEL_GENERATION_SETTINGS,
  parseCreateEventWebhookInput,
  parseCreateProjectInput,
  parseCreateProjectMemberInput,
  parseCreateProjectSandboxProviderInput,
  parseCreateProjectStorageProviderInput,
  parseCreateProjectModelProviderInput,
  parseCreateMcpCredentialInput,
  parseCreateMcpCredentialPolicyInput,
  parseCreateMcpServerInput,
  parseCreateMcpToolsetInput,
  parseDiscoverMcpServerInput,
  parseCreateModelPresetInput,
  parseSetModelPresetLimitsInput,
  parseSetModelPresetPriceInput,
  parseSessionPromptCache,
  parseManagedAgentSnapshotForPublication,
  parseRotateProjectModelProviderCredentialInput,
  parseRotateProjectSandboxProviderCredentialInput,
  parseRotateProjectStorageProviderCredentialInput,
  parseRotateEventWebhookCredentialInput,
  parseRotateMcpCredentialInput,
  parseDiscoverMcpAuthorizationInput,
  parseUpdateProjectSandboxProviderConfigurationInput,
  parseToolResultEnvelope,
  parseUpdateEventWebhookInput,
  MANAGED_AGENT_RESERVED_TOOL_NAMES,
  RUN_DOCUMENT_CONTENT_TYPE_BY_EXTENSION,
  RUN_MESSAGE_MAX_LENGTH,
  parseSessionDetailInclude,
  validateToolJsonValue,
  validateToolJsonSchema,
  type CreateEventWebhookInput,
  type CreateProjectSandboxProviderInput,
  type CreateProjectStorageProviderInput,
  type CreateModelPresetInput,
  type ProjectUsageBucket,
  type ProjectUsageGroup,
  type SetModelPresetPriceInput,
  type SetModelPresetLimitsInput,
  type CreateProjectModelProviderInput,
  type ManagedAgentPublicationConfig,
  type ModelCatalogEntry,
  type ModelGenerationSettings,
  type McpCredential,
  type McpCredentialTestResult,
  type ModelProviderType,
  type PromptCacheTtl,
  type SandboxSnapshotEntry,
  type SandboxProviderType,
  boxdConfigurationError,
  DEFAULT_BOXD_REGION,
  type SessionDetailSection,
  type SessionPromptCache,
  type ToolResultEnvelope,
  type UpdateEventWebhookInput,
  type UpdateProjectSandboxProviderConfigurationInput,
} from "@oao/contracts";
import { McpRemoteError, type McpRemotePort } from "@oao/mcp-remote";
import {
  validateWebhookEndpoint,
  WEBHOOK_RECONFIGURE_DRAIN_MS,
} from "@oao/event-webhooks";
import type {
  ArtifactPort,
  Principal,
  ProjectArtifactStoreResolverPort,
  PublicValue,
} from "@oao/domain";
import {
  assertPublicPayload,
  AUTHORIZATION_ACTIONS,
  serializeSkillPackageForHash,
} from "@oao/domain";
import { decodeEventCursor, encodeEventCursor } from "@oao/events";
import type { WakeOnlyNotifier } from "@oao/events";
import { Hono } from "hono";
import type { Context, MiddlewareHandler } from "hono";
import { streamSSE } from "hono/streaming";
import type { PgClient, Queryable } from "@oao/db-postgres";
import type { ProviderCredentialCipher } from "@oao/provider-credentials";
import type { PostgresApiStore } from "./store.js";
import type { RuntimeCommandPort } from "./runtime-commands.js";
import { errorEnvelope, HttpApiError } from "./errors.js";
import { McpAdminService, lockMcpBindings } from "./mcp.js";
import { registerOaoMcpRoute } from "./oao-mcp.js";
import { registerConfigurationBackupRoutes } from "./configuration-backup.js";
import {
  currentModelPresetPrices,
  insertModelPresetPrice,
  MODEL_PRESET_PRICE_COLUMNS,
  modelPresetPriceView,
  type ModelPresetPriceRow,
} from "./model-preset-prices.js";
import {
  currentModelPresetLimits,
  currentModelPresetPromptCachePrefixLimit,
  insertModelPresetLimits,
  MODEL_PRESET_LIMITS_COLUMNS,
  modelPresetLimitsView,
  type ModelPresetLimitsRow,
} from "./model-preset-limits.js";
import {
  readProjectUsage,
  readProjectUsageDashboard,
  readSessionUsage,
  UNPRICED_INVOCATION_SQL,
} from "./model-usage.js";
import {
  bindSessionVersions,
  resolveSessionVersions,
} from "./version-resolution.js";
import {
  decodeCanonicalBase64,
  decodeListCursor,
  encodeListCursor,
  idempotencyKey,
  optionalString,
  parseLimit,
  publicValue,
  readJsonObject,
  requestHash,
  requiredString,
} from "./http.js";

export type RequestAuthenticator = AuthTenantAdapter;

export interface WebhookAuthenticationAdapter extends AuthTenantAdapter {
  handleWebhook(input: {
    readonly rawBody: Uint8Array;
    readonly signature: string;
  }): Promise<{ readonly status: string; readonly eventId: string }>;
}

/**
 * Adapter seam for the pinned provider catalogs. Provider credentials are
 * handled separately and are never returned through this port.
 */
export interface ModelCatalogPort {
  readonly deploymentPresets: readonly {
    readonly key: string;
    readonly model: string;
  }[];
  listCatalog(input?: {
    readonly providerType?: ModelProviderType;
    readonly apiKey?: string;
    readonly search?: string;
    readonly limit?: number;
  }): Promise<readonly ModelCatalogEntry[]> | readonly ModelCatalogEntry[];
  isApprovedModel(
    model: string,
    providerType?: ModelProviderType,
    input?: { readonly apiKey?: string },
  ): Promise<boolean> | boolean;
  /** Extended prompt cache lifetimes supported for a provider/model/settings combination. */
  promptCacheTtls?(
    providerType: ModelProviderType,
    model: string,
    settings?: ModelGenerationSettings | null,
  ): readonly PromptCacheTtl[];
}

/** Provider adapter for credential-scoped sandbox snapshot discovery. */
export interface SandboxSnapshotCatalogPort {
  listSnapshots(input: {
    readonly providerType: SandboxProviderType;
    readonly apiKey: string;
    readonly target?: string;
  }): Promise<readonly SandboxSnapshotEntry[]>;
}

const EMPTY_MODEL_CATALOG: ModelCatalogPort = Object.freeze({
  deploymentPresets: Object.freeze([]),
  listCatalog: () => [],
  isApprovedModel: () => false,
});

export interface ApiDependencies {
  readonly completions?: ChatPort;
  readonly completionConcurrency?: number;
  readonly completionTimeoutMs?: number;
  readonly shutdown?: AbortSignal;
  readonly sentryOAuth?: SentryOAuth;
  readonly onSystemError?: (operation: string, error: unknown) => void;
  readonly store: PostgresApiStore;
  readonly auth: RequestAuthenticator;
  readonly webhookAuth?: WebhookAuthenticationAdapter;
  readonly artifacts?: ArtifactPort;
  readonly runFileStorage?: ProjectArtifactStoreResolverPort;
  readonly notifier?: WakeOnlyNotifier;
  readonly eventStreamTiming?: Partial<EventStreamTiming>;
  readonly runtimeCommands: RuntimeCommandPort;
  readonly credentialCipher?: ProviderCredentialCipher;
  /** Development only: allow `http://` and private-network webhook endpoints. */
  readonly eventWebhooks?: { readonly allowPrivateNetwork: boolean };
  readonly mcpRemote?: McpRemotePort;
  readonly activeModelPresetKeys?: ReadonlySet<string>;
  readonly modelCatalog?: ModelCatalogPort;
  readonly sandboxSnapshotCatalog?: SandboxSnapshotCatalogPort;
  readonly authConfiguration?: ApiAuthConfiguration;
  readonly onError?: (input: {
    readonly requestId: string;
    readonly error: unknown;
  }) => void;
}

export interface EventStreamTiming {
  /** A healthy stream closes after this long; clients reconnect with Last-Event-ID. */
  readonly maxConnectionMs: number;
  /** Fallback poll interval when no wake notification arrives. */
  readonly pollIntervalMs: number;
  /** Idle time before a keepalive comment is written so proxies keep the stream open. */
  readonly heartbeatIntervalMs: number;
}

const DEFAULT_EVENT_STREAM_TIMING: EventStreamTiming = Object.freeze({
  maxConnectionMs: 25_000,
  pollIntervalMs: 1_000,
  heartbeatIntervalMs: 10_000,
});
const EVENT_STREAM_PAGE_SIZE = 200;

export interface ApiAuthConfiguration {
  readonly provider: "development" | "iap" | "workos";
  readonly appOrigins: readonly string[];
  readonly appOrigin: string;
  readonly callbackUri: string;
  readonly cookieSecure: boolean;
  readonly refreshCookieMaxAgeSeconds?: number;
}

export type Variables = { principal: Principal; requestId: string };
export type ApiContext = Context<{ Variables: Variables }>;
const ALLOWED_SCOPES = new Set<string>(["*", ...AUTHORIZATION_ACTIONS]);
const UNSAFE_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

/**
 * Project route segments whose rows the whole organization shares. A
 * principal restricted to one project may read them but not change them.
 */
const ORGANIZATION_SHARED_RESOURCES = new Set([
  "members",
  "model-providers",
  "storage-providers",
  "sandbox-providers",
  "mcp-servers",
  "mcp-credentials",
  "mcp-credential-policies",
  "mcp-authorization-discovery",
]);
const MAX_RUN_FILES = 8;
const MAX_RUN_FILE_BYTES = 10 * 1024 * 1024;
const MAX_RUN_FILES_BYTES = 20 * 1024 * 1024;
const MAX_SKILL_FILES = 128;
const MAX_SKILL_FILE_BYTES = 5 * 1024 * 1024;
const MAX_SKILL_PACKAGE_BYTES = 10 * 1024 * 1024;
const IMAGE_CONTENT_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
]);
const TEXT_CONTENT_TYPES = new Set([
  "application/json",
  "application/ld+json",
  "application/x-ndjson",
  "application/xml",
  "application/yaml",
  "application/x-yaml",
  "application/javascript",
  "application/typescript",
]);
const DEFAULT_AUTH_CONFIGURATION: ApiAuthConfiguration = Object.freeze({
  provider: "development",
  appOrigins: ["http://localhost"],
  appOrigin: "http://localhost",
  callbackUri: "http://localhost/v1/auth/callback",
  cookieSecure: false,
  refreshCookieMaxAgeSeconds: 86_400,
});

function principal(c: ApiContext): Principal {
  return c.get("principal");
}

const PROJECT_MEMBERSHIP_REQUIRED =
  "The signed-in user is not a member of that project";

/**
 * The project a `/v1/projects/<id>/…` request addresses, lower-cased. DELETE
 * of a project itself addresses its target, not the project the caller acts
 * in, so it addresses none.
 */
export function addressedProject(
  method: string,
  url: string,
): string | undefined {
  const pathname = new URL(url).pathname;
  if (
    method.toUpperCase() === "DELETE" &&
    /^\/v1\/projects\/[0-9a-f-]{36}\/?$/iu.test(pathname)
  )
    return undefined;
  return /^\/v1\/projects\/([0-9a-f-]{36})(?:\/|$)/iu
    .exec(pathname)?.[1]
    ?.toLowerCase();
}

/**
 * The project a console tab works in, for a request whose path names none
 * (deleting a project, organization pages). It keeps tabs on different
 * projects from acting through the one shared home-project cookie.
 */
export const ACTING_PROJECT_HEADER = "x-oao-project-id";

function actingProject(request: Request): string | undefined {
  const value = request.headers.get(ACTING_PROJECT_HEADER)?.trim();
  return value && /^[0-9a-f-]{36}$/iu.test(value)
    ? value.toLowerCase()
    : undefined;
}

function assertProject(c: ApiContext): Principal {
  const value = principal(c);
  if (value.projectId !== c.req.param("projectId"))
    throw new HttpApiError(
      "forbidden",
      "Project is outside the principal scope",
    );
  return value;
}

/** The only project a restricted principal may see, or null for all. */
function visibleProject(actor: Principal): string | null {
  return actor.projectRestricted ? actor.projectId : null;
}

function rows(result: { readonly rows: readonly unknown[] }): unknown[] {
  return result.rows.map(publicValue);
}

/**
 * Credentials sealed before organization sharing carried the creating
 * project in their encryption context and no longer decrypt; surface that as
 * an actionable conflict instead of an opaque internal error.
 */
function decryptProviderCredential<T>(decrypt: () => T): T {
  try {
    return decrypt();
  } catch (error) {
    if (
      error instanceof Error &&
      error.message.includes("could not be decrypted")
    )
      throw new HttpApiError(
        "conflict",
        "The stored provider credential cannot be decrypted. Rotate or re-enter the API key for this connection.",
      );
    throw error;
  }
}

function rethrowIapMembershipError(error: unknown): never {
  const pgError = error as {
    readonly code?: string;
    readonly message?: string;
  };
  if (pgError.code === "42501")
    throw new HttpApiError(
      "forbidden",
      "IAP organization admin access is required; Owner access is protected",
    );
  if (pgError.code === "22023")
    throw new HttpApiError(
      "bad_request",
      pgError.message ?? "Invalid IAP role change",
    );
  if (pgError.code === "P0002")
    throw new HttpApiError(
      "not_found",
      pgError.message ?? "IAP project member not found",
    );
  throw error;
}

function rethrowProjectLifecycleError(error: unknown): never {
  const pgError = error as {
    readonly code?: string;
    readonly message?: string;
  };
  if (pgError.code === "42501")
    throw new HttpApiError(
      "forbidden",
      "Organization owner or admin role is required",
    );
  if (
    pgError.code === "22023" &&
    typeof pgError.message === "string" &&
    pgError.message.includes("project")
  )
    throw new HttpApiError("bad_request", pgError.message);
  throw error;
}

/** Clock skew allowed on a price's start, so "now" from a client is not refused. */
const PRICE_START_LEEWAY_MS = 5 * 60_000;
const USAGE_DEFAULT_PERIOD_MS = 30 * 24 * 60 * 60_000;
const USAGE_MAX_PERIOD_MS = 366 * 24 * 60 * 60_000;
const USAGE_DASHBOARD_DEFAULT_PERIOD_MS = 7 * 24 * 60 * 60_000;
const USAGE_DASHBOARD_HOURLY_DEFAULT_THRESHOLD_MS = 72 * 60 * 60_000;
const USAGE_DASHBOARD_HOURLY_MAX_PERIOD_MS = 31 * 24 * 60 * 60_000;
const USAGE_FILTER_UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

function pagination<T>(items: T[], limit: number, dateKey: string) {
  const hasMore = items.length > limit;
  const data = hasMore ? items.slice(0, limit) : items;
  const last = data.at(-1) as Record<string, unknown> | undefined;
  const timestamp = last?.[dateKey];
  const id = last?.id;
  return {
    data,
    pageInfo: {
      hasMore,
      nextCursor:
        hasMore && typeof timestamp === "string" && typeof id === "string"
          ? encodeListCursor({ timestamp, id })
          : null,
    },
  };
}

function parseScopes(value: unknown): string[] {
  if (
    !Array.isArray(value) ||
    value.length < 1 ||
    value.some(
      (scope) =>
        typeof scope !== "string" ||
        scope.length > 80 ||
        !ALLOWED_SCOPES.has(scope),
    )
  )
    throw new HttpApiError(
      "bad_request",
      "scopes must contain known authorization scopes",
    );
  return [...new Set(value as string[])];
}

interface ParsedRunFile {
  readonly id: string;
  readonly name: string;
  readonly contentType: string;
  readonly bytes: Buffer;
  readonly sizeBytes: number;
  readonly sha256: string;
}

interface StoredRunFileManifest {
  readonly id: string;
  readonly name: string;
  readonly contentType: string;
  readonly sizeBytes: number;
  readonly sha256: string;
  readonly storageProviderId: string;
  readonly objectKey: string;
}

interface WorkspaceBackupReadRow {
  readonly thread_id: string;
  readonly session_id: string;
  readonly last_run_id: string;
  readonly storage_provider_id: string;
  readonly provider_key: string;
  readonly display_name: string;
  readonly provider_type: string;
  readonly bucket: string;
  readonly object_key: string;
  readonly content_length: string;
  readonly archive_sha256: string;
  readonly generation: string;
  readonly backed_up_at: Date;
  readonly last_restored_at: Date | null;
}

interface ParsedSkillFile {
  readonly path: string;
  readonly contentType: string;
  readonly bytes: Buffer;
  readonly sizeBytes: number;
  readonly sha256: string;
}

interface ParsedSkillVersionInput {
  readonly name: string;
  readonly description: string;
  readonly instructions: string;
  readonly license?: string;
  readonly compatibility?: string;
  readonly metadata: Readonly<Record<string, string>>;
  readonly allowedTools?: string;
  readonly files: readonly ParsedSkillFile[];
  readonly totalBytes: number;
  readonly contentHash: string;
}

const GENERIC_DOCUMENT_CONTENT_TYPES = new Set([
  "application/octet-stream",
  "application/zip",
  "application/x-ole-storage",
]);

const DOCUMENT_CONTENT_TYPE_ALIASES: Readonly<
  Record<string, readonly string[]>
> = Object.freeze({
  rtf: ["text/rtf"],
  pages: ["application/vnd.apple.pages"],
  numbers: ["application/vnd.apple.numbers"],
  key: ["application/vnd.apple.keynote"],
  eml: ["application/eml", "text/plain"],
});
function fileExtension(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot < 0 ? "" : name.slice(dot + 1).toLowerCase();
}

function declaredDocumentContentTypeMatches(
  extension: string,
  declaredContentType: string,
  canonicalContentType: string,
): boolean {
  return (
    declaredContentType === canonicalContentType.toLowerCase() ||
    GENERIC_DOCUMENT_CONTENT_TYPES.has(declaredContentType) ||
    (DOCUMENT_CONTENT_TYPE_ALIASES[extension] ?? []).includes(
      declaredContentType,
    )
  );
}

function parseRunFiles(value: unknown): ParsedRunFile[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length < 1 || value.length > MAX_RUN_FILES)
    throw new HttpApiError(
      "bad_request",
      `files must contain from 1 through ${MAX_RUN_FILES} supported files`,
    );
  const files: ParsedRunFile[] = [];
  const names = new Set<string>();
  let totalBytes = 0;
  for (const raw of value) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw))
      throw new HttpApiError("bad_request", "Each file must be an object");
    const input = raw as Readonly<Record<string, unknown>>;
    const name = requiredString(input.name, "files[].name", 255).normalize(
      "NFC",
    );
    if (
      /[/\\]/u.test(name) ||
      [...name].some((character) => {
        const codePoint = character.codePointAt(0) ?? 0;
        return codePoint < 32 || codePoint === 127;
      }) ||
      name === "." ||
      name === ".."
    )
      throw new HttpApiError(
        "bad_request",
        "File names must not contain paths or control characters",
      );
    if (names.has(name))
      throw new HttpApiError(
        "bad_request",
        "File names must be unique within one message",
      );
    names.add(name);
    const declaredContentType = requiredString(
      input.contentType,
      "files[].contentType",
      200,
    )
      .split(";", 1)[0]!
      .trim()
      .toLowerCase();
    const extension = fileExtension(name);
    const documentContentType = Object.hasOwn(
      RUN_DOCUMENT_CONTENT_TYPE_BY_EXTENSION,
      extension,
    )
      ? RUN_DOCUMENT_CONTENT_TYPE_BY_EXTENSION[
          extension as keyof typeof RUN_DOCUMENT_CONTENT_TYPE_BY_EXTENSION
        ]
      : undefined;
    if (
      documentContentType &&
      !declaredDocumentContentTypeMatches(
        extension,
        declaredContentType,
        documentContentType,
      )
    )
      throw new HttpApiError(
        "bad_request",
        `File ${name} does not match its declared content type`,
      );
    const contentType = documentContentType ?? declaredContentType;
    const isImage = IMAGE_CONTENT_TYPES.has(contentType);
    const isText =
      contentType.startsWith("text/") || TEXT_CONTENT_TYPES.has(contentType);
    const isDocument = documentContentType !== undefined;
    if (!isImage && !isText && !isDocument)
      throw new HttpApiError(
        "bad_request",
        `Unsupported file type for ${name}`,
      );
    const dataBase64 = requiredString(
      input.dataBase64,
      "files[].dataBase64",
      Math.ceil((MAX_RUN_FILE_BYTES * 4) / 3) + 8,
    );
    const bytes = decodeCanonicalBase64(
      dataBase64,
      "File data must be canonical base64",
    );
    if (bytes.byteLength < 1 || bytes.byteLength > MAX_RUN_FILE_BYTES)
      throw new HttpApiError(
        "bad_request",
        `Each file must contain from 1 through ${MAX_RUN_FILE_BYTES} bytes`,
      );
    totalBytes += bytes.byteLength;
    if (totalBytes > MAX_RUN_FILES_BYTES)
      throw new HttpApiError(
        "bad_request",
        `Combined file data must not exceed ${MAX_RUN_FILES_BYTES} bytes`,
      );
    files.push({
      id: randomUUID(),
      name,
      contentType,
      bytes,
      sizeBytes: bytes.byteLength,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    });
  }
  return files;
}

function parseRunMessage(
  value: unknown,
  field: string,
  files: readonly ParsedRunFile[],
): string {
  if (value === undefined || value === "") {
    if (files.length === 0)
      throw new HttpApiError(
        "bad_request",
        `${field} or at least one file is required`,
      );
    return `Review the attached ${files.length === 1 ? "file" : "files"}.`;
  }
  return requiredString(value, field, RUN_MESSAGE_MAX_LENGTH);
}

/**
 * The optional prompt cache of a new session. `prefixChars` is a JavaScript
 * string length: the number of UTF-16 code units at the start of the
 * submitted `initialMessage` that every session with the same key shares.
 * The upper bound on `prefixChars` depends on the target agent version's model
 * preset and is checked once that version is resolved.
 */
function parsePromptCache(
  value: unknown,
): { readonly key: string; readonly prefixChars: number } | undefined {
  if (value === undefined) return undefined;
  let promptCache: SessionPromptCache;
  try {
    promptCache = parseSessionPromptCache(value);
  } catch {
    throw new HttpApiError(
      "bad_request",
      "promptCache must be an object whose key is 1 to 64 printable ASCII characters without spaces and whose optional prefixChars is a non-negative integer",
    );
  }
  return { key: promptCache.key, prefixChars: promptCache.prefixChars ?? 0 };
}

/**
 * The first message of a new session. With a cached start (`prefixChars`
 * above 0) the start may hold up to the target model preset's
 * `maxPromptCachePrefixChars` (default 400,000) characters and the rest up to
 * RUN_MESSAGE_MAX_LENGTH, because the start is read from the provider's prompt
 * cache. Without one, the message has the limit and the error text of every
 * other run message; callers recognize an OAO without the longer limit by that
 * text.
 */
function parseInitialMessage(
  value: unknown,
  files: readonly ParsedRunFile[],
  prefixChars: number,
): string {
  if (prefixChars === 0 || typeof value !== "string" || value === "") {
    const message = parseRunMessage(value, "initialMessage", files);
    // A session made from files alone has no submitted text to share.
    if (prefixChars > 0)
      throw new HttpApiError(
        "bad_request",
        "promptCache.prefixChars must be at most the length of initialMessage (0)",
      );
    return message;
  }
  if (prefixChars > value.length)
    throw new HttpApiError(
      "bad_request",
      `promptCache.prefixChars must be at most the length of initialMessage (${value.length})`,
    );
  if (value.length - prefixChars > RUN_MESSAGE_MAX_LENGTH)
    throw new HttpApiError(
      "bad_request",
      `The rest of initialMessage after promptCache.prefixChars must be at most ${RUN_MESSAGE_MAX_LENGTH} characters`,
    );
  if (value.includes("\0"))
    throw new HttpApiError(
      "bad_request",
      "initialMessage must not contain NUL characters",
    );
  return value;
}

function publicRunFiles(files: readonly StoredRunFileManifest[]) {
  return files.map((file) => ({
    id: file.id,
    name: file.name,
    contentType: file.contentType,
    sizeBytes: file.sizeBytes,
    sha256: file.sha256,
    storageProviderId: file.storageProviderId,
    objectKey: file.objectKey,
  }));
}

async function storeRunFiles(
  resolver: ProjectArtifactStoreResolverPort | undefined,
  actor: Principal,
  runId: string,
  files: readonly ParsedRunFile[],
  steeringMessageId?: string,
): Promise<{
  readonly files: readonly StoredRunFileManifest[];
  cleanup(): Promise<void>;
}> {
  if (files.length === 0)
    return { files: [], cleanup: () => Promise.resolve() };
  if (!resolver)
    throw new HttpApiError(
      "conflict",
      "File attachments require configured project object storage",
    );
  const resolution = await resolver.resolve({ tenant: actor });
  if (!resolution)
    throw new HttpApiError(
      "conflict",
      "File attachments require a default project storage provider",
    );
  const stored: StoredRunFileManifest[] = [];
  const storedKeys: string[] = [];
  const cleanup = async (): Promise<void> => {
    await Promise.allSettled(
      storedKeys.map((key) => resolution.store.delete({ tenant: actor, key })),
    );
  };
  try {
    for (const file of files) {
      const objectKey = steeringMessageId
        ? `run-files/runs/${runId}/steering/${steeringMessageId}/${file.id}/${file.name}`
        : `run-files/runs/${runId}/${file.id}/${file.name}`;
      await resolution.store.put({
        tenant: actor,
        key: objectKey,
        bytes: file.bytes,
        contentType: file.contentType,
      });
      storedKeys.push(objectKey);
      stored.push({
        id: file.id,
        name: file.name,
        contentType: file.contentType,
        sizeBytes: file.sizeBytes,
        sha256: file.sha256,
        storageProviderId: resolution.providerId,
        objectKey,
      });
    }
  } catch (error) {
    await cleanup();
    throw error;
  }
  return { files: stored, cleanup };
}

const TERMINAL_RUN_STATES = new Set([
  "completed",
  "failed",
  "cancelled",
  "timed_out",
]);

function parseRunSubmissionMode(
  value: unknown,
): "reject" | "queue" | "steer" | "interrupt" {
  if (value === undefined) return "reject";
  if (
    value === "reject" ||
    value === "queue" ||
    value === "steer" ||
    value === "interrupt"
  )
    return value;
  throw new HttpApiError(
    "bad_request",
    "mode must be one of reject, queue, steer, or interrupt",
  );
}

function parseRunMessageMode(value: unknown): "steer" | "interrupt" {
  if (value === undefined) return "steer";
  if (value === "steer" || value === "interrupt") return value;
  throw new HttpApiError("bad_request", "mode must be steer or interrupt");
}

function parseRunMessageOnSettled(value: unknown): "reject" | "create_run" {
  if (value === undefined) return "reject";
  if (value === "reject" || value === "create_run") return value;
  throw new HttpApiError(
    "bad_request",
    "onSettled must be reject or create_run",
  );
}

function parseCancelPendingApprovals(value: unknown): boolean {
  if (value === undefined) return false;
  if (typeof value === "boolean") return value;
  throw new HttpApiError(
    "bad_request",
    "cancelPendingApprovals must be a boolean",
  );
}

async function detectRunWaitingOn(
  tx: Queryable,
  actor: Principal,
  runId: string,
  ignoreApprovals: boolean,
): Promise<"approval" | "tool_call" | "delegation" | null> {
  if (!ignoreApprovals) {
    const approval = await tx.query(
      `SELECT 1 FROM oao.approvals
        WHERE organization_id=$1 AND project_id=$2 AND run_id=$3
          AND status='pending'
          AND (expires_at IS NULL OR expires_at > clock_timestamp())
        LIMIT 1`,
      [actor.organizationId, actor.projectId, runId],
    );
    if (approval.rowCount) return "approval";
  }
  const callerTool = await tx.query(
    `SELECT 1 FROM oao.tool_calls
      WHERE organization_id=$1 AND project_id=$2 AND run_id=$3
        AND owner='caller' AND stage IN ('caller_pending','caller_claimed')
      LIMIT 1`,
    [actor.organizationId, actor.projectId, runId],
  );
  if (callerTool.rowCount) return "tool_call";
  const delegation = await tx.query(
    `SELECT 1 FROM oao.delegation_runs link
       JOIN oao.runs child
         ON child.organization_id=link.organization_id
        AND child.project_id=link.project_id
        AND child.id=link.child_run_id
      WHERE link.organization_id=$1 AND link.project_id=$2
        AND link.requested_by_run_id=$3
        AND child.state NOT IN ('completed','failed','cancelled','timed_out')
      LIMIT 1`,
    [actor.organizationId, actor.projectId, runId],
  );
  if (delegation.rowCount) return "delegation";
  return null;
}

const STEERING_MESSAGE_SELECT = `
  sm.id,sm.organization_id,sm.project_id,sm.run_id,sm.thread_id,sm.session_id,
  sm.message_id,sm.created_by_principal_id,sm.mode,sm.on_settled,
  sm.cancel_pending_approvals,sm.state,
  CASE
    WHEN sm.state NOT IN ('queued','dispatched') THEN NULL
    WHEN NOT sm.cancel_pending_approvals AND EXISTS (
      SELECT 1 FROM oao.approvals a
       WHERE a.organization_id=sm.organization_id
         AND a.project_id=sm.project_id
         AND a.run_id=sm.run_id
         AND a.status='pending'
         AND (a.expires_at IS NULL OR a.expires_at > clock_timestamp())
    ) THEN 'approval'
    WHEN EXISTS (
      SELECT 1 FROM oao.tool_calls tc
       WHERE tc.organization_id=sm.organization_id
         AND tc.project_id=sm.project_id
         AND tc.run_id=sm.run_id
         AND tc.owner='caller'
         AND tc.stage IN ('caller_pending','caller_claimed')
    ) THEN 'tool_call'
    WHEN EXISTS (
      SELECT 1 FROM oao.delegation_runs link
      JOIN oao.runs child
        ON child.organization_id=link.organization_id
       AND child.project_id=link.project_id
       AND child.id=link.child_run_id
      WHERE link.organization_id=sm.organization_id
        AND link.project_id=sm.project_id
        AND link.requested_by_run_id=sm.run_id
        AND child.state NOT IN ('completed','failed','cancelled','timed_out')
    ) THEN 'delegation'
    ELSE NULL
  END AS waiting_on,
  sm.promoted_run_id,
  COALESCE(sm.input_public->>'message','') AS redacted_content,
  COALESCE((
    SELECT jsonb_agg(jsonb_build_object(
      'id',f.value->>'id','organization_id',sm.organization_id,
      'project_id',sm.project_id,'run_id',sm.run_id,'message_id',sm.message_id,
      'name',f.value->>'name','content_type',f.value->>'contentType',
      'size_bytes',(f.value->>'sizeBytes')::int,
      'sha256',f.value->>'sha256',
      'storage_provider_id',f.value->>'storageProviderId',
      'object_key',f.value->>'objectKey','created_at',sm.created_at
    ) ORDER BY f.ordinality)
    FROM jsonb_array_elements(COALESCE(sm.input_public->'files','[]'::jsonb))
      WITH ORDINALITY AS f(value,ordinality)
  ),'[]'::jsonb) AS files,
  sm.created_at,sm.dispatched_at,sm.applied_at,sm.updated_at`;

async function publicWorkspaceBackups(
  resolver: ProjectArtifactStoreResolverPort | undefined,
  actor: Principal,
  backups: readonly WorkspaceBackupReadRow[],
): Promise<readonly Readonly<Record<string, unknown>>[]> {
  return Promise.all(
    backups.map(async (backup) => {
      const { archive_sha256: archiveSha256, ...publicBackup } = backup;
      const storageProviderId = backup.storage_provider_id;
      const base = publicValue(publicBackup) as Readonly<
        Record<string, unknown>
      >;
      if (!resolver)
        return { ...base, manifestState: "unavailable", files: [] };
      try {
        const resolution = await resolver.resolve({
          tenant: actor,
          providerId: storageProviderId,
        });
        if (!resolution)
          return { ...base, manifestState: "unavailable", files: [] };
        const stored = await resolution.store.get({
          tenant: actor,
          key: workspaceBackupManifestObjectKey(backup.object_key),
        });
        if (!stored) return { ...base, manifestState: "missing", files: [] };
        const manifest = parseWorkspaceBackupManifest(stored.bytes, {
          archiveSha256,
          archiveSizeBytes: Number(backup.content_length),
        });
        return {
          ...base,
          manifestState: "available",
          files: manifest.files,
        };
      } catch {
        return { ...base, manifestState: "invalid", files: [] };
      }
    }),
  );
}

interface SessionWorkspaceBackupRow {
  readonly storage_provider_id: string | null;
  readonly last_run_id: string | null;
  readonly object_key: string | null;
  readonly content_length: string | null;
  readonly archive_sha256: string | null;
  readonly generation: string | null;
  readonly backed_up_at: Date | string | null;
}

async function sessionWorkspaceBackup(
  transaction: Queryable,
  actor: Principal,
  sessionId: string,
): Promise<SessionWorkspaceBackupRow | undefined> {
  const result = await transaction.query(
    `SELECT backup.storage_provider_id,backup.last_run_id,backup.object_key,
            backup.content_length::text,
            encode(backup.content_sha256,'hex') AS archive_sha256,
            backup.generation::text,backup.backed_up_at
       FROM oao.sessions session
       LEFT JOIN oao.thread_workspace_bindings binding
         ON binding.organization_id=session.organization_id
        AND binding.project_id=session.project_id
        AND binding.thread_id=session.thread_id
       LEFT JOIN oao.agent_workspaces workspace
         ON workspace.organization_id=binding.organization_id
        AND workspace.project_id=binding.project_id
        AND workspace.id=binding.workspace_id
       LEFT JOIN oao.thread_workspace_backups backup
         ON backup.organization_id=workspace.organization_id
        AND backup.project_id=workspace.project_id
        AND backup.thread_id=workspace.owner_thread_id
      WHERE session.organization_id=$1 AND session.project_id=$2
        AND session.id=$3`,
    [actor.organizationId, actor.projectId, sessionId],
  );
  return result.rows[0] as SessionWorkspaceBackupRow | undefined;
}

function completeSessionWorkspaceBackup(
  row: SessionWorkspaceBackupRow,
): row is SessionWorkspaceBackupRow & {
  readonly storage_provider_id: string;
  readonly last_run_id: string;
  readonly object_key: string;
  readonly content_length: string;
  readonly archive_sha256: string;
  readonly generation: string;
  readonly backed_up_at: Date | string;
} {
  return (
    row.storage_provider_id !== null &&
    row.last_run_id !== null &&
    row.object_key !== null &&
    row.content_length !== null &&
    row.archive_sha256 !== null &&
    row.generation !== null &&
    row.backed_up_at !== null
  );
}

async function loadSessionWorkspaceManifest(
  dependencies: ApiDependencies,
  actor: Principal,
  backup: SessionWorkspaceBackupRow & {
    readonly storage_provider_id: string;
    readonly object_key: string;
    readonly content_length: string;
    readonly archive_sha256: string;
  },
) {
  if (!dependencies.runFileStorage)
    throw new HttpApiError(
      "conflict",
      "Project object storage is not configured",
    );
  const resolution = await dependencies.runFileStorage.resolve({
    tenant: actor,
    providerId: backup.storage_provider_id,
  });
  if (!resolution)
    throw new HttpApiError(
      "conflict",
      "The workspace backup storage provider is unavailable",
    );
  const stored = await resolution.store.get({
    tenant: actor,
    key: workspaceBackupManifestObjectKey(backup.object_key),
  });
  if (!stored)
    throw new HttpApiError(
      "conflict",
      "The workspace backup manifest is unavailable",
    );
  try {
    return {
      resolution,
      manifest: parseWorkspaceBackupManifest(stored.bytes, {
        archiveSha256: backup.archive_sha256,
        archiveSizeBytes: Number(backup.content_length),
      }),
    };
  } catch {
    throw new HttpApiError(
      "conflict",
      "The workspace backup manifest failed integrity validation",
    );
  }
}

function parseSessionWorkspaceFilePath(value: string | undefined): string {
  if (!value || value.length > 1_024 || value.startsWith("/"))
    throw new HttpApiError("bad_request", "file path is invalid");
  const segments = value.split("/");
  if (
    segments.some(
      (segment) =>
        !segment ||
        segment === "." ||
        segment === ".." ||
        [...segment].some((character) => {
          const codePoint = character.codePointAt(0) ?? 0;
          return codePoint < 32 || codePoint === 127;
        }),
    )
  )
    throw new HttpApiError("bad_request", "file path is invalid");
  return value;
}

function contentDisposition(name: string): string {
  const fallback = [...name]
    .map((character) => {
      const codePoint = character.codePointAt(0) ?? 0;
      return codePoint >= 32 &&
        codePoint <= 126 &&
        character !== '"' &&
        character !== "\\"
        ? character
        : "_";
    })
    .join("")
    .slice(0, 255);
  const encoded = [...Buffer.from(name, "utf8")]
    .map((byte) => `%${byte.toString(16).toUpperCase().padStart(2, "0")}`)
    .join("");
  return `attachment; filename="${fallback || "download"}"; filename*=UTF-8''${encoded}`;
}

async function assertAgentCanInspectRunFiles(
  transaction: Queryable,
  actor: Principal,
  agentVersionId: string,
  files: readonly ParsedRunFile[],
): Promise<void> {
  if (files.length === 0) return;
  const result = await transaction.query(
    `SELECT config FROM oao.agent_versions
     WHERE organization_id=$1 AND project_id=$2 AND id=$3`,
    [actor.organizationId, actor.projectId, agentVersionId],
  );
  const row = result.rows[0] as { config: unknown } | undefined;
  if (!row) throw new HttpApiError("not_found", "Agent version not found");
  const sandbox = parseManagedAgentSnapshotForPublication(row.config).sandbox;
  if (!sandbox.enabled)
    throw new HttpApiError(
      "conflict",
      "File attachments require a sandbox-enabled agent",
    );
  const capabilities = new Set(sandbox.capabilities);
  const requiresShell = files.some(
    (file) =>
      !file.contentType.startsWith("text/") &&
      !TEXT_CONTENT_TYPES.has(file.contentType),
  );
  if (requiresShell && !capabilities.has("shell"))
    throw new HttpApiError(
      "conflict",
      "Binary file attachments require the shell sandbox capability",
    );
  if (
    !requiresShell &&
    !capabilities.has("filesystem_read") &&
    !capabilities.has("shell")
  )
    throw new HttpApiError(
      "conflict",
      "Text file attachments require the filesystem_read or shell sandbox capability",
    );
}

function parseSkillFilePath(value: unknown): string {
  const path = requiredString(value, "files[].path", 240).normalize("NFC");
  const segments = path.split("/");
  if (
    path.toLocaleLowerCase("en-US") === "skill.md" ||
    path.startsWith("/") ||
    path.endsWith("/") ||
    path.includes("\\") ||
    path.includes("\0") ||
    segments.some(
      (segment) =>
        !segment ||
        segment === "." ||
        segment === ".." ||
        [...segment].some((character) => {
          const point = character.codePointAt(0) ?? 0;
          return point < 32 || point === 127;
        }),
    )
  )
    throw new HttpApiError(
      "bad_request",
      "Skill file paths must be safe relative paths and must not be SKILL.md",
    );
  return path;
}

function optionalUuid(value: unknown, name: string): string | undefined {
  if (value === undefined) return undefined;
  const parsed = requiredString(value, name, 36);
  if (
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(
      parsed,
    )
  )
    throw new HttpApiError("bad_request", `${name} must be a UUID`);
  return parsed;
}

function optionalDraftString(
  value: unknown,
  name: string,
  maximum: number,
): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.length > maximum)
    throw new HttpApiError(
      "bad_request",
      `${name} must be a string of at most ${maximum} characters`,
    );
  return value;
}

function parseSkillVersionInput(
  value: Readonly<Record<string, unknown>>,
): ParsedSkillVersionInput {
  const name = requiredString(value.name, "name", 64);
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(name))
    throw new HttpApiError(
      "bad_request",
      "Skill name must use lowercase letters, numbers, and single hyphens",
    );
  const description = requiredString(value.description, "description", 1_024);
  const instructions = requiredString(
    value.instructions,
    "instructions",
    200_000,
  );
  const license = optionalString(value.license, "license", 500);
  const compatibility = optionalString(
    value.compatibility,
    "compatibility",
    500,
  );
  const allowedTools = optionalString(
    value.allowedTools,
    "allowedTools",
    2_000,
  );
  const rawMetadata = value.metadata ?? {};
  if (
    !rawMetadata ||
    typeof rawMetadata !== "object" ||
    Array.isArray(rawMetadata)
  )
    throw new HttpApiError("bad_request", "metadata must be an object");
  const metadata: Record<string, string> = {};
  for (const [key, entry] of Object.entries(rawMetadata)) {
    if (!key || key.length > 120 || typeof entry !== "string")
      throw new HttpApiError(
        "bad_request",
        "Skill metadata must map bounded string keys to strings",
      );
    metadata[key] = requiredString(entry, `metadata.${key}`, 2_000);
  }
  assertPublicPayload(metadata);
  const rawFiles = value.files ?? [];
  if (!Array.isArray(rawFiles) || rawFiles.length > MAX_SKILL_FILES)
    throw new HttpApiError(
      "bad_request",
      `files must contain at most ${MAX_SKILL_FILES} entries`,
    );
  const files: ParsedSkillFile[] = [];
  const foldedPaths = new Set<string>();
  let totalBytes = Buffer.byteLength(instructions, "utf8");
  for (const raw of rawFiles) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw))
      throw new HttpApiError(
        "bad_request",
        "Each Skill file must be an object",
      );
    const file = raw as Readonly<Record<string, unknown>>;
    const path = parseSkillFilePath(file.path);
    const folded = path.toLocaleLowerCase("en-US");
    if (foldedPaths.has(folded))
      throw new HttpApiError(
        "bad_request",
        "Skill file paths must be unique after case folding",
      );
    foldedPaths.add(folded);
    const contentType = requiredString(
      file.contentType ?? "application/octet-stream",
      "files[].contentType",
      200,
    )
      .split(";", 1)[0]!
      .trim()
      .toLowerCase();
    const dataBase64 = requiredString(
      file.dataBase64,
      "files[].dataBase64",
      Math.ceil((MAX_SKILL_FILE_BYTES * 4) / 3) + 8,
    );
    const bytes = decodeCanonicalBase64(
      dataBase64,
      "Skill file data must be canonical base64",
    );
    if (bytes.byteLength < 1 || bytes.byteLength > MAX_SKILL_FILE_BYTES)
      throw new HttpApiError(
        "bad_request",
        `Each Skill file must contain from 1 through ${MAX_SKILL_FILE_BYTES} bytes`,
      );
    totalBytes += bytes.byteLength;
    if (totalBytes > MAX_SKILL_PACKAGE_BYTES)
      throw new HttpApiError(
        "bad_request",
        `Expanded Skill content must not exceed ${MAX_SKILL_PACKAGE_BYTES} bytes`,
      );
    files.push({
      path,
      contentType,
      bytes,
      sizeBytes: bytes.byteLength,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    });
  }
  files.sort((left, right) => left.path.localeCompare(right.path));
  const canonical = {
    name,
    description,
    instructions,
    ...(license ? { license } : {}),
    ...(compatibility ? { compatibility } : {}),
    metadata,
    ...(allowedTools ? { allowedTools } : {}),
    files: files.map(({ path, contentType, sizeBytes, sha256 }) => ({
      path,
      contentType,
      sizeBytes,
      sha256,
    })),
  };
  return {
    name,
    description,
    instructions,
    ...(license ? { license } : {}),
    ...(compatibility ? { compatibility } : {}),
    metadata,
    ...(allowedTools ? { allowedTools } : {}),
    files,
    totalBytes,
    contentHash: createHash("sha256")
      .update(serializeSkillPackageForHash(canonical))
      .digest("hex"),
  };
}

async function readSkillDraft(
  transaction: Queryable,
  actor: Principal,
  draftId: string,
): Promise<Readonly<Record<string, unknown>>> {
  const result = await transaction.query(
    `SELECT id,organization_id,project_id,skill_id,source_skill_version_id,
            skill_key AS key,display_name,skill_name AS name,description,
            instructions,license,compatibility,metadata,allowed_tools,revision,
            status,published_skill_version_id,created_by_principal_id,
            created_at,updated_at
       FROM oao.skill_package_drafts
      WHERE organization_id=$1 AND project_id=$2 AND id=$3`,
    [actor.organizationId, actor.projectId, draftId],
  );
  const draft = publicValue(result.rows[0]) as
    Readonly<Record<string, unknown>> | undefined;
  if (!draft) throw new HttpApiError("not_found", "Skill draft not found");
  const entries = await transaction.query(
    `SELECT entry_path,entry_kind,content_type,size_bytes,
            content_sha256,content_bytes
       FROM oao.skill_package_draft_entries
      WHERE organization_id=$1 AND project_id=$2 AND draft_id=$3
      ORDER BY entry_path`,
    [actor.organizationId, actor.projectId, draftId],
  );
  const entryRows = entries.rows as readonly {
    entry_path: string;
    entry_kind: "directory" | "file";
    content_type: string | null;
    size_bytes: number | null;
    content_sha256: Buffer | null;
    content_bytes: Buffer | null;
  }[];
  return {
    ...draft,
    entries: entryRows.map((entry) => ({
      path: entry.entry_path,
      kind: entry.entry_kind,
      contentType: entry.content_type,
      sizeBytes: entry.size_bytes,
      sha256: entry.content_sha256
        ? Buffer.from(entry.content_sha256).toString("hex")
        : null,
      ...(entry.content_bytes
        ? {
            dataBase64: Buffer.from(entry.content_bytes).toString("base64"),
          }
        : {}),
    })),
  };
}

async function assertEditingSkillDraft(
  transaction: Queryable,
  actor: Principal,
  draftId: string,
): Promise<void> {
  const result = await transaction.query(
    `SELECT id FROM oao.skill_package_drafts
      WHERE organization_id=$1 AND project_id=$2 AND id=$3
        AND status='editing' FOR UPDATE`,
    [actor.organizationId, actor.projectId, draftId],
  );
  if (!result.rowCount)
    throw new HttpApiError(
      "conflict",
      "Skill draft is missing or is no longer editable",
    );
}

function skillDraftParentPaths(path: string): readonly string[] {
  const segments = path.split("/");
  return segments
    .slice(0, -1)
    .map((_segment, index) => segments.slice(0, index + 1).join("/"));
}

function parseMarkdownSkillDraftFile(
  value: Readonly<Record<string, unknown>>,
): ParsedSkillFile {
  const path = parseSkillFilePath(value.path);
  if (!path.toLocaleLowerCase("en-US").endsWith(".md"))
    throw new HttpApiError(
      "bad_request",
      "Skill draft files must use the .md extension",
    );
  const contentType = requiredString(
    value.contentType ?? "text/markdown",
    "contentType",
    200,
  )
    .split(";", 1)[0]!
    .trim()
    .toLocaleLowerCase("en-US");
  if (contentType !== "text/markdown")
    throw new HttpApiError(
      "bad_request",
      "Skill draft files must use text/markdown",
    );
  const dataBase64 = requiredString(
    value.dataBase64,
    "dataBase64",
    Math.ceil((MAX_SKILL_FILE_BYTES * 4) / 3) + 8,
  );
  const bytes = decodeCanonicalBase64(
    dataBase64,
    "File data must be canonical base64",
  );
  if (bytes.byteLength < 1 || bytes.byteLength > MAX_SKILL_FILE_BYTES)
    throw new HttpApiError(
      "bad_request",
      `Each Skill file must contain from 1 through ${MAX_SKILL_FILE_BYTES} bytes`,
    );
  try {
    const markdown = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    if (markdown.includes("\0")) throw new Error("NUL");
  } catch {
    throw new HttpApiError(
      "bad_request",
      "Skill draft Markdown must be valid UTF-8 without NUL characters",
    );
  }
  return {
    path,
    contentType,
    bytes,
    sizeBytes: bytes.byteLength,
    sha256: createHash("sha256").update(bytes).digest("hex"),
  };
}

async function loadSkillDraftPublication(
  transaction: Queryable,
  actor: Principal,
  draftId: string,
): Promise<{
  readonly draft: Readonly<Record<string, unknown>>;
  readonly input: ParsedSkillVersionInput;
  readonly key: string;
  readonly displayName: string;
}> {
  const draftResult = await transaction.query(
    `SELECT id,skill_id,skill_key,display_name,skill_name,description,
            instructions,license,compatibility,metadata,allowed_tools,status
       FROM oao.skill_package_drafts
      WHERE organization_id=$1 AND project_id=$2 AND id=$3 FOR UPDATE`,
    [actor.organizationId, actor.projectId, draftId],
  );
  const draft = draftResult.rows[0] as
    Readonly<Record<string, unknown>> | undefined;
  if (!draft) throw new HttpApiError("not_found", "Skill draft not found");
  if (draft.status !== "editing")
    throw new HttpApiError("conflict", "Skill draft is no longer editable");
  const files = await transaction.query(
    `SELECT entry_path,content_type,content_bytes
       FROM oao.skill_package_draft_entries
      WHERE organization_id=$1 AND project_id=$2 AND draft_id=$3
        AND entry_kind='file'
      ORDER BY entry_path`,
    [actor.organizationId, actor.projectId, draftId],
  );
  const fileRows = files.rows as readonly {
    entry_path: string;
    content_type: string;
    content_bytes: Buffer;
  }[];
  const input = parseSkillVersionInput({
    name: draft.skill_name,
    description: draft.description,
    instructions: draft.instructions,
    ...(draft.license ? { license: draft.license } : {}),
    ...(draft.compatibility ? { compatibility: draft.compatibility } : {}),
    metadata: draft.metadata,
    ...(draft.allowed_tools ? { allowedTools: draft.allowed_tools } : {}),
    files: fileRows.map((file) => ({
      path: file.entry_path,
      contentType: file.content_type,
      dataBase64: Buffer.from(file.content_bytes).toString("base64"),
    })),
  });
  const key = requiredString(draft.skill_key, "key", 120);
  if (!/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u.test(key))
    throw new HttpApiError(
      "bad_request",
      "Skill key must use lowercase letters, numbers, and single hyphens",
    );
  return {
    draft,
    input,
    key,
    displayName: requiredString(draft.display_name, "displayName", 200),
  };
}

async function insertSkillVersion(
  transaction: Queryable,
  actor: Principal,
  skillId: string,
  input: ParsedSkillVersionInput,
): Promise<Readonly<Record<string, unknown>>> {
  const skill = await transaction.query(
    `SELECT id FROM oao.skills
     WHERE organization_id=$1 AND project_id=$2 AND id=$3
       AND archived_at IS NULL FOR UPDATE`,
    [actor.organizationId, actor.projectId, skillId],
  );
  if (!skill.rowCount) throw new HttpApiError("not_found", "Skill not found");
  const duplicate = await transaction.query(
    `SELECT id FROM oao.skill_versions
     WHERE organization_id=$1 AND project_id=$2 AND skill_id=$3
       AND content_hash=decode($4,'hex')`,
    [actor.organizationId, actor.projectId, skillId, input.contentHash],
  );
  if (duplicate.rowCount)
    throw new HttpApiError("conflict", "This Skill version already exists");
  const versionId = randomUUID();
  const result = await transaction.query(
    `INSERT INTO oao.skill_versions (
       organization_id,project_id,id,skill_id,version,skill_name,description,
       instructions,license,compatibility,metadata,allowed_tools,content_hash,
       total_bytes,created_by_principal_id
     )
     SELECT $1,$2,$3,$4,COALESCE(max(version),0)+1,$5,$6,$7,$8,$9,$10,$11,
            decode($12,'hex'),$13,$14
     FROM oao.skill_versions
     WHERE organization_id=$1 AND project_id=$2 AND skill_id=$4
     RETURNING id,organization_id,project_id,skill_id,version,
       skill_name AS name,description,instructions,license,compatibility,
       metadata,allowed_tools,encode(content_hash,'hex') AS content_hash,
       total_bytes,created_by_principal_id,created_at`,
    [
      actor.organizationId,
      actor.projectId,
      versionId,
      skillId,
      input.name,
      input.description,
      input.instructions,
      input.license ?? null,
      input.compatibility ?? null,
      input.metadata,
      input.allowedTools ?? null,
      input.contentHash,
      input.totalBytes,
      actor.id,
    ],
  );
  for (const file of input.files)
    await transaction.query(
      `INSERT INTO oao.skill_version_files (
         organization_id,project_id,skill_version_id,file_path,content_type,
         size_bytes,content_sha256,content_bytes
       ) VALUES ($1,$2,$3,$4,$5,$6,decode($7,'hex'),$8)`,
      [
        actor.organizationId,
        actor.projectId,
        versionId,
        file.path,
        file.contentType,
        file.sizeBytes,
        file.sha256,
        file.bytes,
      ],
    );
  await transaction.query(
    `INSERT INTO oao.skill_version_lifecycle (
       organization_id,project_id,skill_version_id,status,updated_by_principal_id
     ) VALUES ($1,$2,$3,'active',$4)`,
    [actor.organizationId, actor.projectId, versionId, actor.id],
  );
  await transaction.query(
    `UPDATE oao.skills SET latest_version_id=$4,updated_at=clock_timestamp()
     WHERE organization_id=$1 AND project_id=$2 AND id=$3`,
    [actor.organizationId, actor.projectId, skillId, versionId],
  );
  return {
    ...(publicValue(result.rows[0]) as Readonly<Record<string, unknown>>),
    status: "active",
    files: input.files.map(({ path, contentType, sizeBytes, sha256 }) => ({
      path,
      contentType,
      sizeBytes,
      sha256,
    })),
  };
}

function parseRole(value: unknown): "owner" | "admin" | "member" | "viewer" {
  if (
    value !== "owner" &&
    value !== "admin" &&
    value !== "member" &&
    value !== "viewer"
  )
    throw new HttpApiError(
      "bad_request",
      "role must be owner, admin, member, or viewer",
    );
  return value;
}

function parseFence(value: unknown): bigint {
  if (typeof value !== "string" || !/^[1-9]\d*$/u.test(value))
    throw new HttpApiError(
      "bad_request",
      "fence must be a positive integer string",
    );
  return BigInt(value);
}

function parseAgentConfig(value: unknown): ManagedAgentPublicationConfig {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const configValue = value as Record<string, unknown>;
    const tools = configValue.tools;
    if (Array.isArray(tools)) {
      for (const [index, tool] of tools.entries()) {
        if (!tool || typeof tool !== "object" || Array.isArray(tool)) continue;
        for (const field of ["inputSchema", "outputSchema"] as const) {
          const validation = validateToolJsonSchema(
            (tool as Record<string, unknown>)[field],
            { requireObjectRoot: true },
          );
          const first = validation.issues[0];
          if (first)
            throw new HttpApiError(
              "bad_request",
              `tools[${index}].${field}${first.path === "$" ? "" : first.path.slice(1)}: ${first.message}`,
              {
                path: `tools[${index}].${field}${first.path === "$" ? "" : first.path.slice(1)}`,
              },
            );
        }
      }
    }
    const operations = configValue.harnessOperations;
    if (Array.isArray(operations)) {
      for (const [index, operation] of operations.entries()) {
        if (
          !operation ||
          typeof operation !== "object" ||
          Array.isArray(operation)
        )
          continue;
        const validation = validateToolJsonSchema(
          (operation as Record<string, unknown>).resultSchema,
          { requireObjectRoot: true },
        );
        const first = validation.issues[0];
        if (first)
          throw new HttpApiError(
            "bad_request",
            `harnessOperations[${index}].resultSchema${first.path === "$" ? "" : first.path.slice(1)}: ${first.message}`,
            {
              path: `harnessOperations[${index}].resultSchema${first.path === "$" ? "" : first.path.slice(1)}`,
            },
          );
      }
    }
    const authoredNames = [
      ...(Array.isArray(tools)
        ? tools.flatMap((tool) =>
            tool &&
            typeof tool === "object" &&
            !Array.isArray(tool) &&
            typeof (tool as Record<string, unknown>).name === "string"
              ? [(tool as Record<string, unknown>).name as string]
              : [],
          )
        : []),
      ...(Array.isArray(operations)
        ? operations.flatMap((operation) =>
            operation &&
            typeof operation === "object" &&
            !Array.isArray(operation) &&
            typeof (operation as Record<string, unknown>).key === "string"
              ? [(operation as Record<string, unknown>).key as string]
              : [],
          )
        : []),
    ];
    const reserved = new Set<string>(MANAGED_AGENT_RESERVED_TOOL_NAMES);
    const seen = new Set<string>();
    for (const name of authoredNames) {
      if (reserved.has(name))
        throw new HttpApiError(
          "bad_request",
          `Tool name ${name} is reserved by the managed Agent runtime`,
        );
      if (seen.has(name))
        throw new HttpApiError(
          "bad_request",
          `Tool name ${name} collides with another Agent tool or Harness Operation`,
        );
      seen.add(name);
    }
  }
  let config: ManagedAgentPublicationConfig;
  try {
    config = parseManagedAgentSnapshotForPublication(value);
  } catch {
    throw new HttpApiError(
      "bad_request",
      "config must match the managed-agent publication contract",
    );
  }
  assertPublicPayload(config as Readonly<Record<string, PublicValue>>);
  return withStoredFollowedIds(config);
}

/**
 * Followed agent and Skill IDs in the lowercase form PostgreSQL returns, so
 * publication checks, the stored config, and the runtime's comparison with a
 * session's resolved versions all use one spelling.
 */
function withStoredFollowedIds(
  config: ManagedAgentPublicationConfig,
): ManagedAgentPublicationConfig {
  return {
    ...config,
    ...(config.skillIds
      ? { skillIds: config.skillIds.map((id) => id.toLowerCase()) }
      : {}),
    delegates: config.delegates.map((delegate) =>
      "agentId" in delegate
        ? { ...delegate, agentId: delegate.agentId.toLowerCase() }
        : delegate,
    ),
  };
}

async function assertAgentToolNamespaceAvailable(
  transaction: PgClient,
  actor: Principal,
  config: ManagedAgentPublicationConfig,
): Promise<void> {
  if (config.mcpBindings.length === 0) return;
  const result = await transaction.query<{ tool_name: string }>(
    `SELECT oao.mcp_tool_name(requested->>'namespace',selection.remote_tool_name) AS tool_name
       FROM jsonb_array_elements($3::jsonb) requested
       JOIN oao.mcp_toolset_version_tools selection
         ON selection.organization_id=$1 AND selection.project_id=$2
        AND selection.toolset_version_id=(requested->>'toolsetVersionId')::uuid`,
    [actor.organizationId, actor.projectId, JSON.stringify(config.mcpBindings)],
  );
  const mountedNames = [
    ...config.tools.map((tool) => tool.name),
    ...config.harnessOperations.map((operation) => operation.key),
  ];
  const seen = new Set(mountedNames);
  for (const { tool_name: toolName } of result.rows) {
    if (seen.has(toolName))
      throw new HttpApiError(
        "bad_request",
        `Tool name ${toolName} collides with another Agent tool or Harness Operation`,
      );
    seen.add(toolName);
  }
}

function sharedSandboxPolicy(
  sandbox: ManagedAgentPublicationConfig["sandbox"],
): string {
  return JSON.stringify({
    enabled: sandbox.enabled,
    provider: sandbox.provider,
    ...(sandbox.snapshotId === undefined
      ? {}
      : { snapshotId: sandbox.snapshotId }),
    retentionMinutes: sandbox.retentionMinutes,
    network: sandbox.network,
  });
}

/**
 * A delegate that follows an agent turns that agent's next publication into
 * a change of this roster, so two concurrent publications could each close
 * half of a cycle. Rosters are checked one at a time per project. Taken
 * before any agent row is locked: a followed delegate's foreign key waits on
 * the followed agent's row, which its own publication may hold.
 */
async function lockDelegateRosters(
  transaction: PgClient,
  actor: Principal,
  config: ManagedAgentPublicationConfig,
): Promise<void> {
  if (config.delegates.length === 0) return;
  await transaction.query(
    "SELECT pg_advisory_xact_lock(hashtextextended($1,0))",
    [`oao:agent-delegates:${actor.organizationId}:${actor.projectId}`],
  );
}

async function assertAgentDelegatesCompatible(
  transaction: PgClient,
  actor: Principal,
  agentDefinitionId: string | undefined,
  config: ManagedAgentPublicationConfig,
): Promise<void> {
  if (config.delegates.length === 0) return;
  const versionIds = config.delegates.flatMap((delegate) =>
    "agentVersionId" in delegate ? [delegate.agentVersionId] : [],
  );
  const followedIds = config.delegates.flatMap((delegate) =>
    "agentId" in delegate ? [delegate.agentId] : [],
  );
  const result = await transaction.query<{
    id: string;
    agent_definition_id: string;
    name: string;
    sandbox: ManagedAgentPublicationConfig["sandbox"];
  }>(
    `SELECT version.id,version.agent_definition_id,definition.name,
            version.config->'sandbox' AS sandbox
       FROM oao.agent_versions version
       JOIN oao.agent_definitions definition
         ON definition.organization_id=version.organization_id
        AND definition.project_id=version.project_id
        AND definition.id=version.agent_definition_id
      WHERE version.organization_id=$1 AND version.project_id=$2
        AND definition.archived_at IS NULL
        AND version.id=ANY($3::uuid[])`,
    [actor.organizationId, actor.projectId, versionIds],
  );
  const byId = new Map(result.rows.map((row) => [row.id, row]));
  const followed = await transaction.query<{
    id: string;
    name: string;
    latest_version_id: string | null;
    version: number | null;
    sandbox: ManagedAgentPublicationConfig["sandbox"] | null;
  }>(
    `SELECT definition.id,definition.name,definition.latest_version_id,
            latest.version,latest.config->'sandbox' AS sandbox
       FROM oao.agent_definitions definition
       LEFT JOIN oao.agent_versions latest
         ON latest.organization_id=definition.organization_id
        AND latest.project_id=definition.project_id
        AND latest.id=definition.latest_version_id
      WHERE definition.organization_id=$1 AND definition.project_id=$2
        AND definition.archived_at IS NULL
        AND definition.id=ANY($3::uuid[])`,
    [actor.organizationId, actor.projectId, followedIds],
  );
  const followedById = new Map(followed.rows.map((row) => [row.id, row]));
  for (const delegate of config.delegates) {
    if ("agentId" in delegate) {
      if (delegate.agentId === agentDefinitionId)
        throw new HttpApiError(
          "bad_request",
          `Delegate ${delegate.key} cannot follow the coordinator agent itself`,
        );
      const agent = followedById.get(delegate.agentId);
      if (!agent)
        throw new HttpApiError(
          "bad_request",
          `Delegate ${delegate.key} follows an agent that is not available in this project`,
        );
      if (agent.latest_version_id === null || agent.sandbox === null)
        throw new HttpApiError(
          "bad_request",
          `Delegate ${delegate.key} follows agent ${agent.name}, which has no published version`,
        );
      if (
        sharedSandboxPolicy(agent.sandbox) !==
        sharedSandboxPolicy(config.sandbox)
      )
        throw new HttpApiError(
          "bad_request",
          `Delegate ${agent.name} must use the same sandbox enabled state, provider, snapshot, and network policy as the coordinator. Sandbox retention must also match. Publish a compatible child version to replace version ${agent.version} first`,
        );
      continue;
    }
    const child = byId.get(delegate.agentVersionId);
    if (!child)
      throw new HttpApiError(
        "bad_request",
        `Delegate ${delegate.key} references an agent version that is not available in this project`,
      );
    if (child.agent_definition_id === agentDefinitionId)
      throw new HttpApiError(
        "bad_request",
        `Delegate ${delegate.key} cannot reference another version of the coordinator agent`,
      );
    if (
      sharedSandboxPolicy(child.sandbox) !== sharedSandboxPolicy(config.sandbox)
    )
      throw new HttpApiError(
        "bad_request",
        `Delegate ${child.name} must use the same sandbox enabled state, provider, snapshot, and network policy as the coordinator. Sandbox retention must also match. Publish a compatible child version first`,
      );
  }
  if (agentDefinitionId) {
    // Followed delegates are walked through their agent's latest version,
    // and an edge that follows the coordinator closes a cycle through the
    // version being published.
    const cycle = await transaction.query(
      `WITH RECURSIVE reachable(agent_definition_id,agent_version_id) AS (
         SELECT COALESCE(followed.id,child.agent_definition_id),
                COALESCE(child.id,followed.latest_version_id)
           FROM unnest($3::uuid[],$4::uuid[]) AS requested(version_id,agent_id)
           LEFT JOIN oao.agent_versions child
             ON child.organization_id=$1 AND child.project_id=$2
            AND child.id=requested.version_id
           LEFT JOIN oao.agent_definitions followed
             ON followed.organization_id=$1 AND followed.project_id=$2
            AND followed.id=requested.agent_id
         UNION
         SELECT COALESCE(edge.child_agent_definition_id,child.agent_definition_id),
                COALESCE(edge.child_agent_version_id,followed.latest_version_id)
           FROM reachable
           JOIN oao.agent_version_delegates edge
             ON edge.organization_id=$1 AND edge.project_id=$2
            AND edge.parent_agent_version_id=reachable.agent_version_id
           LEFT JOIN oao.agent_versions child
             ON child.organization_id=edge.organization_id
            AND child.project_id=edge.project_id
            AND child.id=edge.child_agent_version_id
           LEFT JOIN oao.agent_definitions followed
             ON followed.organization_id=edge.organization_id
            AND followed.project_id=edge.project_id
            AND followed.id=edge.child_agent_definition_id
       )
       SELECT 1 FROM reachable WHERE agent_definition_id=$5 LIMIT 1`,
      [
        actor.organizationId,
        actor.projectId,
        config.delegates.map((delegate) =>
          "agentVersionId" in delegate ? delegate.agentVersionId : null,
        ),
        config.delegates.map((delegate) =>
          "agentId" in delegate ? delegate.agentId : null,
        ),
        agentDefinitionId,
      ],
    );
    if (cycle.rowCount)
      throw new HttpApiError(
        "bad_request",
        "The delegate roster would create an agent cycle",
      );
  }
}

/**
 * Followed Skills must be usable now: present, enabled, with an active latest
 * version whose name no other bound Skill uses. A later Skill publication is
 * checked again when a session resolves it.
 */
async function assertFollowedSkillsAvailable(
  transaction: PgClient,
  actor: Principal,
  config: ManagedAgentPublicationConfig,
): Promise<void> {
  const skillIds = config.skillIds ?? [];
  if (skillIds.length === 0) return;
  const followed = await transaction.query<{
    id: string;
    display_name: string;
    disabled: boolean;
    version: number | null;
    skill_name: string | null;
    status: string | null;
  }>(
    `SELECT skill.id,skill.display_name,skill.disabled_at IS NOT NULL AS disabled,
            latest.version,latest.skill_name,lifecycle.status
       FROM oao.skills skill
       LEFT JOIN oao.skill_versions latest
         ON latest.organization_id=skill.organization_id
        AND latest.project_id=skill.project_id
        AND latest.id=skill.latest_version_id
       LEFT JOIN oao.skill_version_lifecycle lifecycle
         ON lifecycle.organization_id=latest.organization_id
        AND lifecycle.project_id=latest.project_id
        AND lifecycle.skill_version_id=latest.id
      WHERE skill.organization_id=$1 AND skill.project_id=$2
        AND skill.archived_at IS NULL AND skill.id=ANY($3::uuid[])`,
    [actor.organizationId, actor.projectId, skillIds],
  );
  const pinned = await transaction.query<{
    skill_id: string;
    skill_name: string;
  }>(
    `SELECT skill_id,skill_name FROM oao.skill_versions
      WHERE organization_id=$1 AND project_id=$2 AND id=ANY($3::uuid[])`,
    [actor.organizationId, actor.projectId, config.skillVersionIds],
  );
  const byId = new Map(followed.rows.map((row) => [row.id, row]));
  const pinnedSkills = new Set(pinned.rows.map((row) => row.skill_id));
  const names = new Set(pinned.rows.map((row) => row.skill_name));
  for (const skillId of skillIds) {
    const skill = byId.get(skillId);
    if (!skill)
      throw new HttpApiError(
        "bad_request",
        "config.skillIds names a Skill that is not available in this project",
      );
    if (skill.disabled)
      throw new HttpApiError(
        "bad_request",
        `Skill ${skill.display_name} is disabled and cannot be followed`,
      );
    if (skill.version === null || skill.skill_name === null)
      throw new HttpApiError(
        "bad_request",
        `Skill ${skill.display_name} has no published version to follow`,
      );
    if (skill.status !== "active")
      throw new HttpApiError(
        "bad_request",
        `Skill ${skill.display_name} cannot be followed while its latest version ${skill.version} is ${skill.status ?? "unavailable"}`,
      );
    if (pinnedSkills.has(skillId))
      throw new HttpApiError(
        "bad_request",
        `Skill ${skill.display_name} is both pinned and followed; choose one`,
      );
    if (names.has(skill.skill_name))
      throw new HttpApiError(
        "bad_request",
        `Two bound Skills are named ${skill.skill_name}`,
      );
    names.add(skill.skill_name);
  }
}

/** Publication may only name a durable preset scoped to the caller's project. */
async function assertModelPresetApproved(
  transaction: PgClient,
  actor: Principal,
  presetKey: string,
  activeModelPresetKeys: ReadonlySet<string>,
  projectModelsEnabled: boolean,
): Promise<void> {
  if (activeModelPresetKeys.has(presetKey)) return;
  const result = await transaction.query(
    `SELECT 1 FROM oao.project_model_presets p
     JOIN oao.project_model_providers c
       ON c.organization_id=p.organization_id
      AND c.id=p.provider_id
     WHERE p.organization_id=$1 AND p.project_id=$2 AND p.preset_key=$3
       AND p.archived_at IS NULL AND c.archived_at IS NULL`,
    [actor.organizationId, actor.projectId, presetKey],
  );
  if (!result.rowCount)
    throw new HttpApiError(
      "bad_request",
      "config.modelPreset is not an approved model preset for this project",
    );
  if (!projectModelsEnabled)
    throw new HttpApiError(
      "bad_request",
      "config.modelPreset is not available until credential encryption is configured",
    );
}

async function listProjectModelPresetKeys(
  transaction: PgClient,
  actor: Principal,
): Promise<string[]> {
  const result = await transaction.query<{ preset_key: string }>(
    `SELECT p.preset_key FROM oao.project_model_presets p
     JOIN oao.project_model_providers c
       ON c.organization_id=p.organization_id
      AND c.id=p.provider_id
     WHERE p.organization_id=$1 AND p.project_id=$2
       AND p.archived_at IS NULL AND c.archived_at IS NULL
     ORDER BY p.preset_key`,
    [actor.organizationId, actor.projectId],
  );
  return result.rows.map((row) => row.preset_key);
}

async function assertSandboxProviderApproved(
  transaction: PgClient,
  actor: Principal,
  config: ManagedAgentPublicationConfig["sandbox"],
  projectProvidersEnabled: boolean,
  credentialCipher: ProviderCredentialCipher | undefined,
  snapshotCatalog: SandboxSnapshotCatalogPort | undefined,
): Promise<void> {
  if (!config.enabled) return;
  if (!config.snapshotId)
    throw new HttpApiError(
      "bad_request",
      "config.sandbox.snapshotId is required when the sandbox is enabled",
    );
  if (config.retentionMinutes !== undefined) {
    const storage = await transaction.query(
      "SELECT 1 FROM oao.project_storage_providers WHERE organization_id=$1 AND is_default",
      [actor.organizationId],
    );
    if (!storage.rowCount)
      throw new HttpApiError(
        "bad_request",
        "Sandbox retention requires a default storage provider for workspace backups",
      );
  }
  if (!projectProvidersEnabled)
    throw new HttpApiError(
      "bad_request",
      "config.sandbox.provider is not available until credential encryption is configured",
    );
  const result = await transaction.query<{
    id: string;
    provider_type: SandboxProviderType;
    encrypted_api_key: Buffer;
    encryption_nonce: Buffer;
    encryption_tag: Buffer;
    encryption_key_version: number;
    target: string | null;
    restricted_egress: {
      allowedDomains?: readonly string[];
      allowedCidrs?: readonly string[];
    };
  }>(
    `SELECT id,provider_type,encrypted_api_key,encryption_nonce,
            encryption_tag,encryption_key_version,target,restricted_egress
       FROM oao.project_sandbox_providers
     WHERE organization_id=$1 AND provider_key=$2`,
    [actor.organizationId, config.provider],
  );
  const provider = result.rows[0];
  if (!provider)
    throw new HttpApiError(
      "bad_request",
      "config.sandbox.provider is not configured for this organization",
    );
  if (!credentialCipher || !snapshotCatalog)
    throw new HttpApiError(
      "internal_error",
      "Sandbox snapshot discovery is not configured",
    );
  const apiKey = decryptProviderCredential(() =>
    credentialCipher.decrypt(
      {
        ciphertext: provider.encrypted_api_key,
        nonce: provider.encryption_nonce,
        tag: provider.encryption_tag,
        keyVersion: provider.encryption_key_version,
      },
      {
        organizationId: actor.organizationId,
        providerId: provider.id,
        providerType: provider.provider_type,
      },
    ),
  );
  const snapshots = await snapshotCatalog.listSnapshots({
    providerType: provider.provider_type,
    apiKey,
    ...(provider.target ? { target: provider.target } : {}),
  });
  if (
    !snapshots.some(
      (snapshot) =>
        snapshot.providerType === provider.provider_type &&
        snapshot.id === config.snapshotId &&
        snapshot.available,
    )
  )
    throw new HttpApiError(
      "bad_request",
      provider.provider_type === "boxd"
        ? "Select an available boxd machine preset"
        : "config.sandbox.snapshotId is not an active snapshot for this Daytona connection",
    );
  if (
    config.network === "restricted" &&
    !provider.restricted_egress.allowedDomains?.length &&
    !provider.restricted_egress.allowedCidrs?.length
  )
    throw new HttpApiError(
      "bad_request",
      "Restricted sandbox networking requires a provider allowlist",
    );
}

function defaultAgentKey(name: string): string {
  const base = name
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-|-$/gu, "")
    .slice(0, 100);
  return `${base || "agent"}-${randomUUID().slice(0, 8)}`;
}

export function createApiApp(dependencies: ApiDependencies): Hono<{
  Variables: Variables;
}> {
  const app = new Hono<{ Variables: Variables }>();
  const authConfiguration =
    dependencies.authConfiguration ?? DEFAULT_AUTH_CONFIGURATION;
  const activeModelPresetKeys =
    dependencies.activeModelPresetKeys ?? new Set<string>();
  const mcp =
    dependencies.credentialCipher && dependencies.mcpRemote
      ? new McpAdminService(
          dependencies.credentialCipher,
          dependencies.mcpRemote,
        )
      : undefined;
  /** Organization-wide actions need an owner or admin; API keys need * or project:admin. */
  const assertOrganizationAdministrator = async (
    tx: PgClient,
    actor: Principal,
  ): Promise<void> => {
    if (actor.kind === "api_key") {
      if (!actor.scopes.has("*") && !actor.scopes.has("project:admin"))
        throw new HttpApiError(
          "forbidden",
          "Organization owner or admin role is required",
        );
      return;
    }
    const membership = await tx.query<{ role: string | null }>(
      authConfiguration.provider === "iap"
        ? "SELECT organization_role AS role FROM oao.principal_membership_roles($1,$2::uuid,$3::uuid)"
        : "SELECT oao.organization_role_for_subject($1,$2,$3) AS role",
      authConfiguration.provider === "iap"
        ? [actor.organizationId, actor.projectId, actor.id]
        : [actor.organizationId, actor.kind, actor.subject],
    );
    const role = membership.rows[0]?.role;
    if (role !== "owner" && role !== "admin")
      throw new HttpApiError(
        "forbidden",
        "Organization owner or admin role is required",
      );
  };

  app.use("*", async (c, next) => {
    const incoming = c.req.header("x-request-id");
    const requestId =
      incoming && incoming.length <= 200 ? incoming : randomUUID();
    c.set("requestId", requestId);
    c.header("x-request-id", requestId);
    c.header("x-content-type-options", "nosniff");
    c.header("cache-control", "no-store");
    const correlation = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/iu.test(
      requestId,
    )
      ? requestId
      : randomUUID();
    if (
      dependencies.credentialCipher &&
      !["GET", "HEAD", "OPTIONS"].includes(c.req.method)
    )
      await runRequest.run(correlation, next);
    else await next();
    if (
      c.res.status >= 500 &&
      !(isOpenAIPath(c.req.path) && [502, 504].includes(c.res.status)) &&
      !["/readyz", "/healthz"].includes(c.req.path)
    ) {
      const actor = c.get("principal");
      if (actor && dependencies.credentialCipher) {
        // Use the registered template, never the incoming URL or query.
        const template = routePath(c, -1);
        const diagnostic = safeDiagnostic(
          "api",
          template && template !== "*" ? template : "request",
          c.error,
        );
        diagnostic.status = c.res.status;
        if (diagnostic.cause === "unknown" && !diagnostic.frames?.length)
          diagnostic.cause = "http_" + c.res.status;
        void enqueueProblem(
          dependencies.store.pool,
          actor,
          "api.internal_error",
          diagnostic,
          actor.actingRunId,
          correlation,
        );
      } else dependencies.onSystemError?.("request", c.error);
    }
  });

  app.use("*", async (c, next) => {
    const request = c.req.raw;
    const pathname = new URL(request.url).pathname;
    const apiKeyBearer = /^Bearer\s+oao_/iu.test(
      request.headers.get("authorization") ?? "",
    );
    const apiKeyProtectedRoute =
      pathname === "/v1/projects" ||
      pathname.startsWith("/v1/projects/") ||
      pathname.startsWith("/v1/organizations");
    const cookieAuthenticated =
      readCookie(request, "oao_session") !== undefined ||
      readCookie(request, "oao_refresh") !== undefined;
    const iapBrowserAuthenticated =
      authConfiguration.provider === "iap" &&
      request.headers.has("x-goog-iap-jwt-assertion") &&
      !apiKeyBearer;
    const startsAuthentication = pathname === "/v1/auth/login";
    if (
      UNSAFE_METHODS.has(request.method) &&
      (cookieAuthenticated || iapBrowserAuthenticated) &&
      !(apiKeyBearer && apiKeyProtectedRoute) &&
      !startsAuthentication &&
      pathname !== "/v1/auth/workos/webhook"
    ) {
      const origin = request.headers.get("origin");
      if (!origin || !authConfiguration.appOrigins.includes(origin)) {
        throw new HttpApiError("forbidden", "Request origin is not allowed");
      }
    }
    await next();
  });

  const authenticate: MiddlewareHandler<{ Variables: Variables }> = async (
    c,
    next,
  ) => {
    const authorization = c.req.header("authorization");
    let authenticated: Principal | undefined;
    if (authorization?.startsWith("Bearer oao_run_")) {
      // An agent's OAO tool acts in its run's project, whatever the path.
      authenticated = await dependencies.store.authenticateRunToken(
        authorization.slice("Bearer ".length),
      );
    } else if (authorization?.startsWith("Bearer oao_")) {
      // Organization API keys act inside the project addressed by the URL,
      // falling back to the organization's earliest project.
      authenticated = await dependencies.store.authenticateApiKey(
        authorization.slice("Bearer ".length),
        addressedProject(c.req.method, c.req.url),
      );
    } else authenticated = await dependencies.auth.authenticate(c.req.raw);
    if (!authenticated)
      throw new HttpApiError("unauthenticated", "Authentication is required");
    authenticated = await applyAddressedProject(c.req.raw, authenticated);
    c.set("principal", authenticated);
    await next();
  };

  /**
   * A signed-in person acts in the project the URL addresses, or the
   * x-oao-project-id header names, so each console tab works in its own
   * project. Otherwise the oao_active_project cookie picks the project they
   * last opened.
   */
  const applyAddressedProject = async (
    request: Request,
    authenticated: Principal,
  ): Promise<Principal> => {
    if (authenticated.kind !== "human" || authenticated.projectRestricted)
      return authenticated;
    const addressed =
      addressedProject(request.method, request.url) ?? actingProject(request);
    if (!addressed) return applyActiveProjectCookie(request, authenticated);
    if (addressed === authenticated.projectId) return authenticated;
    const resolved = await dependencies.store.resolveProjectPrincipal(
      authenticated.organizationId,
      addressed,
      authenticated.subject,
      authConfiguration.provider === "iap" ? authenticated : undefined,
    );
    if (!resolved)
      throw new HttpApiError("forbidden", PROJECT_MEMBERSHIP_REQUIRED);
    return authenticated.displayName === undefined
      ? resolved
      : { ...resolved, displayName: authenticated.displayName };
  };

  /**
   * The oao_active_project cookie re-homes a human session into another
   * project of its organization. The override resolves a provisioned
   * principal on every request, so revoked membership or a deleted project
   * silently falls back to the session's own project.
   */
  const applyActiveProjectCookie = async (
    request: Request,
    authenticated: Principal,
  ): Promise<Principal> => {
    if (authenticated.kind !== "human" || authenticated.projectRestricted)
      return authenticated;
    const requested = readCookie(request, "oao_active_project");
    if (
      !requested ||
      requested === authenticated.projectId ||
      !/^[0-9a-f-]{36}$/iu.test(requested)
    )
      return authenticated;
    const resolved = await dependencies.store.resolveProjectPrincipal(
      authenticated.organizationId,
      requested,
      authenticated.subject,
      authConfiguration.provider === "iap" ? authenticated : undefined,
    );
    if (!resolved) return authenticated;
    return authenticated.displayName === undefined
      ? resolved
      : { ...resolved, displayName: authenticated.displayName };
  };

  app.get("/healthz", (c) => c.json({ status: "ok" }));
  app.get("/readyz", async (c) => {
    const ready = await dependencies.store.ready();
    return c.json({ status: ready ? "ready" : "not_ready" }, ready ? 200 : 503);
  });
  app.get("/v1/auth/provider", (c) =>
    c.json({ authProvider: authConfiguration.provider }),
  );

  const startAuthentication = async (
    c: ApiContext,
    organizationHint?: string,
  ) => {
    const state = randomUUID();
    const result = await dependencies.auth.login({
      redirectUri: authConfiguration.callbackUri,
      state,
      ...(organizationHint === undefined ? {} : { organizationHint }),
    });
    appendCookie(
      c,
      "oao_auth_state",
      state,
      "/v1/auth/callback",
      "Lax",
      600,
      authConfiguration.cookieSecure,
    );
    return result;
  };

  app.post("/v1/auth/login", async (c) => {
    const body = await readJsonObject(c.req.raw);
    if (
      body.redirectUri !== undefined ||
      body.returnTo !== undefined ||
      body.state !== undefined
    ) {
      throw new HttpApiError(
        "bad_request",
        "Authentication redirect parameters are server configured",
      );
    }
    const result = await startAuthentication(
      c,
      body.organizationHint === undefined
        ? undefined
        : requiredString(body.organizationHint, "organizationHint", 500),
    );
    return c.json(result);
  });

  app.get("/v1/auth/callback", async (c) => {
    const expectedState = readCookie(c.req.raw, "oao_auth_state");
    const returnedState = c.req.query("state");
    if (
      expectedState === undefined ||
      returnedState === undefined ||
      !safeStringEqual(expectedState, returnedState)
    ) {
      if (authConfiguration.provider === "workos") {
        const result = await startAuthentication(c);
        if (!result.redirectUrl.startsWith("https://"))
          throw new HttpApiError(
            "internal_error",
            "Authentication provider returned an invalid redirect",
          );
        return c.redirect(result.redirectUrl, 303);
      }
      clearCookie(
        c,
        "oao_auth_state",
        "/v1/auth/callback",
        "Lax",
        authConfiguration.cookieSecure,
      );
      throw new HttpApiError("bad_request", "Invalid authentication state");
    }
    clearCookie(
      c,
      "oao_auth_state",
      "/v1/auth/callback",
      "Lax",
      authConfiguration.cookieSecure,
    );
    const session = await dependencies.auth.callback({
      code: requiredString(c.req.query("code"), "code", 2_000),
      redirectUri: authConfiguration.callbackUri,
    });
    setSessionCookies(
      c,
      session,
      authConfiguration.cookieSecure,
      authConfiguration.refreshCookieMaxAgeSeconds,
    );
    return c.redirect(authConfiguration.appOrigin, 303);
  });

  app.post("/v1/auth/refresh", async (c) => {
    const refreshToken = readCookie(c.req.raw, "oao_refresh");
    if (!refreshToken)
      throw new HttpApiError("unauthenticated", "Refresh session is required");
    const session = await dependencies.auth.refresh({ refreshToken });
    setSessionCookies(
      c,
      session,
      authConfiguration.cookieSecure,
      authConfiguration.refreshCookieMaxAgeSeconds,
    );
    return c.json({
      expiresAt: session.expiresAt.toISOString(),
      principal: publicPrincipal(session.principal),
    });
  });

  app.post("/v1/auth/logout", async (c) => {
    const sessionToken =
      readCookie(c.req.raw, "oao_session") ??
      c.req.header("authorization")?.replace(/^Bearer\s+/iu, "");
    if (!sessionToken)
      throw new HttpApiError("unauthenticated", "Session is required");
    const result = await dependencies.auth.logout({
      sessionToken,
      returnTo: authConfiguration.appOrigin,
    });
    clearCookie(c, "oao_session", "/", "Lax", authConfiguration.cookieSecure);
    clearCookie(
      c,
      "oao_refresh",
      "/v1/auth",
      "Strict",
      authConfiguration.cookieSecure,
    );
    clearCookie(
      c,
      "oao_active_project",
      "/",
      "Lax",
      authConfiguration.cookieSecure,
    );
    return c.json(result);
  });

  app.post("/v1/auth/workos/webhook", async (c) => {
    if (!dependencies.webhookAuth)
      throw new HttpApiError(
        "not_found",
        "Webhook authentication is not configured",
      );
    const signature = c.req.header("workos-signature");
    if (!signature)
      throw new HttpApiError(
        "unauthenticated",
        "Webhook signature is required",
      );
    const rawBody = new Uint8Array(await c.req.raw.arrayBuffer());
    const result = await dependencies.webhookAuth.handleWebhook({
      rawBody,
      signature,
    });
    return c.json(result, result.status === "duplicate" ? 200 : 202);
  });

  app.post("/v1/auth/development/login", async (c) => {
    if (authConfiguration.provider !== "development")
      throw new HttpApiError("not_found", "Route not found");
    const session = await dependencies.auth.callback({
      code: "development",
      redirectUri: authConfiguration.callbackUri,
    });
    setSessionCookies(
      c,
      session,
      authConfiguration.cookieSecure,
      authConfiguration.refreshCookieMaxAgeSeconds,
    );
    return c.json({
      expiresAt: session.expiresAt.toISOString(),
      principal: publicPrincipal(session.principal),
    });
  });

  app.post("/v1/auth/switch-project", authenticate, async (c) => {
    const actor = principal(c);
    if (actor.kind !== "human")
      throw new HttpApiError(
        "forbidden",
        "Only signed-in sessions can switch the active project",
      );
    const body = await readJsonObject(c.req.raw);
    const projectId = requiredString(body.projectId, "projectId", 36);
    if (!/^[0-9a-f-]{36}$/iu.test(projectId))
      throw new HttpApiError("bad_request", "projectId must be a project id");
    const resolved = await dependencies.store.resolveProjectPrincipal(
      actor.organizationId,
      projectId,
      actor.subject,
      authConfiguration.provider === "iap" ? actor : undefined,
    );
    if (!resolved)
      throw new HttpApiError("forbidden", PROJECT_MEMBERSHIP_REQUIRED);
    appendCookie(
      c,
      "oao_active_project",
      projectId,
      "/",
      "Lax",
      authConfiguration.refreshCookieMaxAgeSeconds ?? 604_800,
      authConfiguration.cookieSecure,
    );
    return c.json({ projectId });
  });

  // Server-to-server MCP transport. User sessions and API keys cannot
  // redeem a reference, even if they can read the entire workspace backup.
  app.get("/mcp/file-references/:fileId/content", async (c) => {
    const token = c.req.header(FILE_DELIVERY_HEADER);
    const fileId = c.req.param("fileId");
    if (!token || !/^[a-f0-9]{64}$/u.test(token))
      throw new HttpApiError(
        "unauthenticated",
        "An MCP file delivery credential is required",
      );
    const bytes = FILE_REFERENCE_ID.test(fileId)
      ? await downloadFileReference(dependencies.store.pool, fileId, token)
      : undefined;
    if (!bytes)
      throw new HttpApiError(
        "not_found",
        "File unavailable. Register it again and retry the tool call.",
      );
    return c.body(new Uint8Array(bytes), 200, {
      "content-type": "application/octet-stream",
      "content-disposition": "attachment",
    });
  });

  app.use("/v1/projects/*", authenticate);
  app.use("/v1/projects", authenticate);
  app.use("/v1/organizations", authenticate);
  app.use("/v1/organizations/*", authenticate);
  app.use("/v1/context", authenticate);

  // A principal restricted to one project never reaches the organization
  // around it: no other project, no project lifecycle, no organization
  // backup, and no change to a connection or membership every project shares.
  const restrictToProject: MiddlewareHandler<{ Variables: Variables }> = async (
    c,
    next,
  ) => {
    const actor = c.get("principal");
    if (actor.projectRestricted) {
      const pathname = new URL(c.req.url).pathname.replace(/\/+$/u, "");
      const project = /^\/v1\/projects\/([^/]+)(?:\/([^/]+))?/u.exec(pathname);
      const read = c.req.method === "GET" || c.req.method === "HEAD";
      const outside =
        /^\/v1\/organizations\/[^/]+\/.+/u.test(pathname) ||
        (pathname === "/v1/projects" && !read) ||
        (project !== null && project[1] !== actor.projectId) ||
        (project !== null &&
          project[2] === undefined &&
          c.req.method === "DELETE") ||
        (project?.[2] !== undefined &&
          ORGANIZATION_SHARED_RESOURCES.has(project[2]) &&
          !read);
      if (outside)
        throw new HttpApiError(
          "forbidden",
          "This credential is restricted to its project",
        );
    }
    await next();
  };
  app.use("/v1/projects/*", restrictToProject);
  app.use("/v1/projects", restrictToProject);
  app.use("/v1/organizations/*", restrictToProject);

  const context = async (c: ApiContext) => {
    const actor = principal(c);
    return dependencies.store.transaction(actor, undefined, async (tx) => {
      const organizationResult = await tx.query(
        "SELECT id,slug,name,created_at FROM oao.organizations WHERE id=$1",
        [actor.organizationId],
      );
      const projectsResult = await tx.query(
        `SELECT id,organization_id,slug,name,created_at FROM oao.projects
         WHERE organization_id=$1 AND ($2::uuid IS NULL OR id=$2)
         ORDER BY created_at,id`,
        [actor.organizationId, visibleProject(actor)],
      );
      const organization = publicValue(organizationResult.rows[0]);
      const projects = rows(projectsResult) as Readonly<
        Record<string, unknown>
      >[];
      const project = projects.find((entry) => entry.id === actor.projectId);
      if (!organization || !project)
        throw new HttpApiError("not_found", "Authenticated project not found");
      return c.json({
        principal: {
          ...publicPrincipal(actor),
          ...(publicValue(
            (
              await tx.query(
                "SELECT * FROM oao.principal_membership_roles($1,$2,$3)",
                [actor.organizationId, actor.projectId, actor.id],
              )
            ).rows[0],
          ) as Record<string, unknown>),
        },
        organization,
        project,
        organizations: [organization],
        projects,
        activeModelPresets: [
          ...new Set([
            ...activeModelPresetKeys,
            ...(dependencies.credentialCipher
              ? await listProjectModelPresetKeys(tx, actor)
              : []),
          ]),
        ].sort(),
        authProvider: authConfiguration.provider,
        isIapDefaultProject:
          authConfiguration.provider === "iap" &&
          (await tx.query("SELECT oao.is_iap_default_project() AS value"))
            .rows[0]?.value === true,
      });
    });
  };
  app.get("/v1/context", context);
  // The console reads its context in the project its URL names.
  app.get("/v1/projects/:projectId/context", (c) => {
    assertProject(c);
    return context(c);
  });

  app.get("/v1/organizations", async (c) => {
    const actor = principal(c);
    return dependencies.store.transaction(
      actor,
      "project:admin",
      async (tx) => {
        const result = await tx.query(
          "SELECT id,slug,name,created_at FROM oao.organizations WHERE id=$1",
          [actor.organizationId],
        );
        return c.json({
          data: rows(result),
          pageInfo: { hasMore: false, nextCursor: null },
        });
      },
    );
  });

  app.get("/v1/organizations/:organizationId", async (c) => {
    const actor = principal(c);
    if (actor.organizationId !== c.req.param("organizationId"))
      throw new HttpApiError(
        "forbidden",
        "Organization is outside the principal scope",
      );
    return dependencies.store.transaction(
      actor,
      "project:admin",
      async (tx) => {
        const result = await tx.query(
          "SELECT id,slug,name,created_at FROM oao.organizations WHERE id=$1",
          [actor.organizationId],
        );
        const organization = publicValue(result.rows[0]);
        if (!organization)
          throw new HttpApiError("not_found", "Organization not found");
        return c.json(organization);
      },
    );
  });

  app.get("/v1/projects", async (c) => {
    const actor = principal(c);
    return dependencies.store.transaction(
      actor,
      "project:admin",
      async (tx) => {
        const result = await tx.query(
          `SELECT id,organization_id,slug,name,created_at FROM oao.projects
         WHERE organization_id=$1 AND ($2::uuid IS NULL OR id=$2)
         ORDER BY created_at,id`,
          [actor.organizationId, visibleProject(actor)],
        );
        return c.json({
          data: rows(result),
          pageInfo: { hasMore: false, nextCursor: null },
        });
      },
    );
  });

  app.post("/v1/projects", async (c) => {
    const actor = principal(c);
    const body = await readJsonObject(c.req.raw);
    const key = idempotencyKey(c.req.raw);
    let slug: string;
    let name: string;
    try {
      ({ slug, name } = parseCreateProjectInput(body));
    } catch {
      throw new HttpApiError(
        "bad_request",
        "Request must contain a kebab-case slug and a project name",
      );
    }
    return dependencies.store.transaction(
      actor,
      "project:admin",
      async (tx) => {
        const response = await dependencies.store.idempotent(tx, actor, {
          scope: "POST:/projects",
          key,
          hash: requestHash(body),
          status: 201,
          execute: async () => {
            if (authConfiguration.provider === "iap") {
              await tx.query(
                "SELECT pg_advisory_xact_lock(hashtextextended($1,0))",
                [`iap-members/${actor.organizationId}`],
              );
              const current =
                actor.kind === "api_key"
                  ? await tx.query<{ scopes: string[] }>(
                      "SELECT scopes FROM oao.api_keys WHERE organization_id=$1 AND 'api-key:' || id::text=$2 AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at>clock_timestamp())",
                      [actor.organizationId, actor.subject],
                    )
                  : await tx.query<{ scopes: string[] }>(
                      "SELECT p.scopes FROM oao.principals p JOIN oao.project_members pm ON pm.organization_id=p.organization_id AND pm.project_id=p.project_id AND pm.principal_id=p.id WHERE p.organization_id=$1 AND p.project_id=$2 AND p.id=$3",
                      [actor.organizationId, actor.projectId, actor.id],
                    );
              if (
                !current.rows[0]?.scopes.some(
                  (scope) => scope === "*" || scope === "project:admin",
                )
              )
                throw new HttpApiError(
                  "forbidden",
                  "Current permissions do not allow project creation",
                );
            }
            const projectId = randomUUID();
            const result = await tx
              .query(
                "SELECT * FROM oao.create_organization_project($1,$2,$3,$4,$5)",
                [actor.organizationId, projectId, slug, name, actor.id],
              )
              .catch(rethrowProjectLifecycleError);
            const project = publicValue(result.rows[0]) as Readonly<
              Record<string, unknown>
            >;
            await dependencies.store.appendAudit(tx, actor, {
              action: "project.created",
              resourceType: "project",
              resourceId: projectId,
              detail: { slug, name },
            });
            return project;
          },
        });
        c.header("idempotency-replayed", String(response.replayed));
        return c.json(response.body, 201);
      },
    );
  });

  app.delete("/v1/projects/:projectId", async (c) => {
    const actor = principal(c);
    const targetProjectId = c.req.param("projectId");
    const idem = idempotencyKey(c.req.raw);
    return dependencies.store.transaction(
      actor,
      "project:admin",
      async (tx) => {
        const response = await dependencies.store.idempotent(tx, actor, {
          scope: `DELETE:/projects/${targetProjectId}`,
          method: "DELETE",
          key: idem,
          hash: requestHash({ projectId: targetProjectId }),
          status: 200,
          execute: async () => {
            await tx
              .query("SELECT oao.delete_organization_project($1,$2,$3)", [
                actor.organizationId,
                targetProjectId,
                actor.id,
              ])
              .catch(rethrowProjectLifecycleError);
            await dependencies.store.appendAudit(tx, actor, {
              action: "project.deleted",
              resourceType: "project",
              resourceId: targetProjectId,
            });
            return { id: targetProjectId, deleted: true };
          },
        });
        c.header("idempotency-replayed", String(response.replayed));
        return c.json(response.body);
      },
    );
  });

  app.get("/v1/projects/:projectId", async (c) => {
    const actor = assertProject(c);
    return dependencies.store.transaction(
      actor,
      "project:admin",
      async (tx) => {
        const result = await tx.query(
          `SELECT p.id,p.organization_id,p.slug,p.name,p.created_at,
                o.slug AS organization_slug,o.name AS organization_name
         FROM oao.projects p JOIN oao.organizations o ON o.id=p.organization_id
         WHERE p.organization_id=$1 AND p.id=$2`,
          [actor.organizationId, actor.projectId],
        );
        const project = publicValue(result.rows[0]);
        if (!project) throw new HttpApiError("not_found", "Project not found");
        return c.json(project);
      },
    );
  });

  app.get("/v1/projects/:projectId/members", async (c) => {
    const actor = assertProject(c);
    const limit = parseLimit(c.req.query("limit"));
    const cursor = decodeListCursor(c.req.query("cursor"));
    return dependencies.store.transaction(
      actor,
      "project:admin",
      async (tx) => {
        const condition = dependencies.store.cursorCondition(
          cursor,
          "pm.created_at",
          3,
          "p.id",
        );
        const result = await tx.query(
          `SELECT p.id,pm.organization_id,pm.project_id,pm.principal_id,
                  p.kind,p.subject,p.scopes,identity.display_name,identity.email,
                  pm.role,pm.created_at,
                  (SELECT organization_role FROM oao.principal_membership_roles(pm.organization_id,pm.project_id,p.id)) AS organization_role
         FROM oao.project_members pm JOIN oao.principals p
           ON p.organization_id=pm.organization_id AND p.project_id=pm.project_id AND p.id=pm.principal_id
         LEFT JOIN LATERAL (
           SELECT ai.display_name,ai.email
           FROM oao.auth_identities ai
           WHERE ai.organization_id=pm.organization_id
             AND ai.project_id=pm.project_id
             AND ai.principal_id=pm.principal_id
           ORDER BY (ai.provider='workos') DESC,ai.updated_at DESC
           LIMIT 1
         ) identity ON true
         WHERE pm.organization_id=$1 AND pm.project_id=$2${condition.sql}
         ORDER BY pm.created_at DESC,pm.principal_id DESC LIMIT $${3 + condition.values.length}`,
          [
            actor.organizationId,
            actor.projectId,
            ...condition.values,
            limit + 1,
          ],
        );
        return c.json(pagination(rows(result), limit, "createdAt"));
      },
    );
  });

  app.post("/v1/projects/:projectId/members", async (c) => {
    const actor = assertProject(c);
    const body = await readJsonObject(c.req.raw);
    const key = idempotencyKey(c.req.raw);
    const iap = authConfiguration.provider === "iap";
    let email: string | undefined;
    let subject: string | undefined;
    let role: ReturnType<typeof parseRole> | undefined;
    let scopes: readonly string[] | undefined;
    if (iap) {
      try {
        const input = parseCreateProjectMemberInput(body);
        if (!("email" in input)) throw new TypeError("email is required");
        email = input.email;
      } catch {
        throw new HttpApiError(
          "bad_request",
          "IAP project access requires the verified user's email",
        );
      }
    } else {
      subject = requiredString(body.subject, "subject", 500);
      role = parseRole(body.role);
      scopes = parseScopes(body.scopes);
    }
    return dependencies.store.transaction(
      actor,
      "project:admin",
      async (tx) => {
        const response = await dependencies.store.idempotent(tx, actor, {
          scope: "POST:/members",
          key,
          hash: requestHash(body),
          status: 201,
          execute: async () => {
            let result;
            if (iap) {
              const created = await tx
                .query<{ id: string }>(
                  "SELECT oao.add_iap_project_member($1,$2,$3,$4) AS id",
                  [actor.organizationId, actor.projectId, actor.id, email],
                )
                .catch(rethrowIapMembershipError);
              result = await tx.query(
                `SELECT p.id,pm.organization_id,pm.project_id,pm.principal_id,
                        p.kind,p.subject,p.scopes,identity.display_name,identity.email,
                        pm.role,pm.created_at,
                        (SELECT organization_role FROM oao.principal_membership_roles(pm.organization_id,pm.project_id,p.id)) AS organization_role
                 FROM oao.project_members pm JOIN oao.principals p
                   ON p.organization_id=pm.organization_id
                  AND p.project_id=pm.project_id AND p.id=pm.principal_id
                 LEFT JOIN LATERAL (
                   SELECT ai.display_name,ai.email FROM oao.auth_identities ai
                   WHERE ai.organization_id=pm.organization_id
                     AND ai.project_id=pm.project_id AND ai.principal_id=pm.principal_id
                   ORDER BY ai.updated_at DESC LIMIT 1
                 ) identity ON true
                 WHERE pm.organization_id=$1 AND pm.project_id=$2 AND pm.principal_id=$3`,
                [actor.organizationId, actor.projectId, created.rows[0]?.id],
              );
            } else {
              const id = randomUUID();
              result = await tx.query(
                `WITH principal AS (
               INSERT INTO oao.principals (organization_id,project_id,id,kind,subject,scopes)
               VALUES ($1,$2,$3,'human',$4,$5)
               ON CONFLICT (organization_id,project_id,kind,subject)
               DO UPDATE SET scopes=EXCLUDED.scopes RETURNING id,kind,subject,scopes
             ), membership AS (
               INSERT INTO oao.project_members (
                 organization_id,project_id,principal_id,role,created_by_principal_id
               )
               SELECT $1,$2,id,$6,$7 FROM principal
               ON CONFLICT (organization_id,project_id,principal_id)
               DO UPDATE SET role=EXCLUDED.role,updated_at=clock_timestamp()
               RETURNING organization_id,project_id,principal_id,role,created_at
             )
             SELECT p.id,pm.organization_id,pm.project_id,pm.principal_id,
                    p.kind,p.subject,p.scopes,identity.display_name,identity.email,
                    pm.role,pm.created_at,
                  (SELECT organization_role FROM oao.principal_membership_roles(pm.organization_id,pm.project_id,p.id)) AS organization_role
             FROM membership pm JOIN principal p ON p.id=pm.principal_id
             LEFT JOIN LATERAL (
               SELECT ai.display_name,ai.email
               FROM oao.auth_identities ai
               WHERE ai.organization_id=pm.organization_id
                 AND ai.project_id=pm.project_id
                 AND ai.principal_id=pm.principal_id
               ORDER BY (ai.provider='workos') DESC,ai.updated_at DESC
               LIMIT 1
             ) identity ON true`,
                [
                  actor.organizationId,
                  actor.projectId,
                  id,
                  subject!,
                  scopes!,
                  role!,
                  actor.id,
                ],
              );
            }
            const member = publicValue(result.rows[0]) as Readonly<
              Record<string, unknown>
            >;
            await dependencies.store.appendAudit(tx, actor, {
              action: iap ? "member.project_access_granted" : "member.upserted",
              resourceType: "member",
              resourceId: String(member.id),
              detail: iap
                ? { email: email!, role: String(member.role) }
                : { role: role! },
            });
            return member;
          },
        });
        c.header("idempotency-replayed", String(response.replayed));
        return c.json(response.body, 201);
      },
    );
  });

  app.delete(
    "/v1/projects/:projectId/members/:memberId/project-access",
    async (c) => {
      const actor = assertProject(c);
      if (authConfiguration.provider !== "iap")
        throw new HttpApiError(
          "bad_request",
          "Project-only membership removal is available only with IAP",
        );
      const memberId = c.req.param("memberId");
      if (actor.id === memberId)
        throw new HttpApiError(
          "conflict",
          "The active principal cannot remove its own project access",
        );
      const idem = idempotencyKey(c.req.raw);
      return dependencies.store.transaction(
        actor,
        "project:admin",
        async (tx) => {
          const response = await dependencies.store.idempotent(tx, actor, {
            scope: `DELETE:/members/${memberId}/project-access`,
            method: "DELETE",
            key: idem,
            hash: requestHash({ memberId, scope: "project" }),
            status: 200,
            execute: async () => {
              await tx
                .query("SELECT oao.remove_iap_project_member($1,$2,$3,$4)", [
                  actor.organizationId,
                  actor.projectId,
                  actor.id,
                  memberId,
                ])
                .catch(rethrowIapMembershipError);
              await dependencies.store.appendAudit(tx, actor, {
                action: "member.project_access_removed",
                resourceType: "member",
                resourceId: memberId,
              });
              return { id: memberId, removed: true, scope: "project" };
            },
          });
          c.header("idempotency-replayed", String(response.replayed));
          return c.json(response.body);
        },
      );
    },
  );

  app.patch("/v1/projects/:projectId/members/:memberId", async (c) => {
    const actor = assertProject(c);
    const body = await readJsonObject(c.req.raw);
    const idem = idempotencyKey(c.req.raw);
    const role = parseRole(body.role);
    return dependencies.store.transaction(
      actor,
      "project:admin",
      async (tx) => {
        const response = await dependencies.store.idempotent(tx, actor, {
          scope: `PATCH:/members/${c.req.param("memberId")}`,
          method: "PATCH",
          key: idem,
          hash: requestHash(body),
          status: 200,
          execute: async () => {
            const iap = authConfiguration.provider === "iap";
            if (iap)
              await tx
                .query("SELECT oao.change_iap_member_role($1,$2,$3,$4,$5)", [
                  actor.organizationId,
                  actor.projectId,
                  actor.id,
                  c.req.param("memberId"),
                  role,
                ])
                .catch(rethrowIapMembershipError);
            const result = await tx.query(
              `WITH membership AS (
               ${
                 iap
                   ? `SELECT organization_id,project_id,principal_id,role,created_at FROM oao.project_members
                    WHERE organization_id=$1 AND project_id=$2 AND principal_id=$3 AND role=$4::oao.project_role`
                   : `UPDATE oao.project_members SET role=$4,updated_at=clock_timestamp()
                    WHERE organization_id=$1 AND project_id=$2 AND principal_id=$3
                    RETURNING organization_id,project_id,principal_id,role,created_at`
               }
             )
             SELECT p.id,pm.organization_id,pm.project_id,pm.principal_id,
                    p.kind,p.subject,p.scopes,identity.display_name,identity.email,
                    pm.role,pm.created_at,
                  (SELECT organization_role FROM oao.principal_membership_roles(pm.organization_id,pm.project_id,p.id)) AS organization_role
             FROM membership pm JOIN oao.principals p
               ON p.organization_id=pm.organization_id
              AND p.project_id=pm.project_id
              AND p.id=pm.principal_id
             LEFT JOIN LATERAL (
               SELECT ai.display_name,ai.email
               FROM oao.auth_identities ai
               WHERE ai.organization_id=pm.organization_id
                 AND ai.project_id=pm.project_id
                 AND ai.principal_id=pm.principal_id
               ORDER BY (ai.provider='workos') DESC,ai.updated_at DESC
               LIMIT 1
             ) identity ON true`,
              [
                actor.organizationId,
                actor.projectId,
                c.req.param("memberId"),
                role,
              ],
            );
            const member = publicValue(result.rows[0]);
            if (!member)
              throw new HttpApiError("not_found", "Member not found");
            await dependencies.store.appendAudit(tx, actor, {
              action:
                authConfiguration.provider === "iap"
                  ? "member.organization_role_changed"
                  : "member.role_changed",
              resourceType: "member",
              resourceId: c.req.param("memberId"),
              detail: {
                role,
                ...(iap
                  ? { scope: "organization", permissionsUpdated: true }
                  : {}),
              },
            });
            return member as Readonly<Record<string, unknown>>;
          },
        });
        c.header("idempotency-replayed", String(response.replayed));
        return c.json(response.body);
      },
    );
  });

  app.delete("/v1/projects/:projectId/members/:memberId", async (c) => {
    const actor = assertProject(c);
    if (actor.id === c.req.param("memberId"))
      throw new HttpApiError(
        "conflict",
        "The active principal cannot remove itself",
      );
    const idem = idempotencyKey(c.req.raw);
    return dependencies.store.transaction(
      actor,
      "project:admin",
      async (tx) => {
        const response = await dependencies.store.idempotent(tx, actor, {
          scope: `DELETE:/members/${c.req.param("memberId")}`,
          method: "DELETE",
          key: idem,
          hash: requestHash({ memberId: c.req.param("memberId") }),
          status: 200,
          execute: async () => {
            const result =
              authConfiguration.provider === "iap"
                ? await tx
                    .query(
                      "SELECT oao.change_iap_member_role($1,$2,$3,$4,'removed')",
                      [
                        actor.organizationId,
                        actor.projectId,
                        actor.id,
                        c.req.param("memberId"),
                      ],
                    )
                    .catch(rethrowIapMembershipError)
                : await tx.query(
                    `DELETE FROM oao.project_members
                   WHERE organization_id=$1 AND project_id=$2 AND principal_id=$3 RETURNING principal_id`,
                    [
                      actor.organizationId,
                      actor.projectId,
                      c.req.param("memberId"),
                    ],
                  );
            if (!result.rowCount)
              throw new HttpApiError("not_found", "Member not found");
            await dependencies.store.appendAudit(tx, actor, {
              action: "member.removed",
              resourceType: "member",
              resourceId: c.req.param("memberId"),
            });
            return { id: c.req.param("memberId"), removed: true };
          },
        });
        c.header("idempotency-replayed", String(response.replayed));
        return c.json(response.body);
      },
    );
  });

  app.get("/v1/projects/:projectId/api-keys", async (c) => {
    const actor = assertProject(c);
    const limit = parseLimit(c.req.query("limit"));
    const cursor = decodeListCursor(c.req.query("cursor"));
    return dependencies.store.transaction(
      actor,
      "project:admin",
      async (tx) => {
        const condition = dependencies.store.cursorCondition(
          cursor,
          "created_at",
          3,
        );
        const result = await tx.query(
          `SELECT id,organization_id,name,key_prefix AS prefix,scopes,
                CASE WHEN project_id IS NULL THEN 'organization' ELSE 'project' END AS access,
                project_id,expires_at,revoked_at,last_used_at,created_at
         FROM oao.api_keys
         WHERE organization_id=$1 AND ($2::uuid IS NULL OR project_id=$2)${condition.sql}
         ORDER BY created_at DESC,id DESC LIMIT $${3 + condition.values.length}`,
          [
            actor.organizationId,
            visibleProject(actor),
            ...condition.values,
            limit + 1,
          ],
        );
        return c.json(pagination(rows(result), limit, "createdAt"));
      },
    );
  });

  app.post("/v1/projects/:projectId/api-keys", async (c) => {
    const actor = assertProject(c);
    const body = await readJsonObject(c.req.raw);
    const key = idempotencyKey(c.req.raw);
    const name = requiredString(body.name, "name", 200);
    const scopes = parseScopes(body.scopes);
    if (
      body.access !== undefined &&
      body.access !== "organization" &&
      body.access !== "project"
    )
      throw new HttpApiError(
        "bad_request",
        "access must be organization or project",
      );
    // A key created by a project-restricted principal stays inside that
    // project; it cannot widen into the organization.
    const access: "organization" | "project" =
      (body.access as "organization" | "project" | undefined) ??
      (actor.projectRestricted ? "project" : "organization");
    if (actor.projectRestricted && access !== "project")
      throw new HttpApiError(
        "forbidden",
        "This credential can create keys only for its own project",
      );
    const expiresAt = body.expiresAt
      ? new Date(requiredString(body.expiresAt, "expiresAt", 50))
      : undefined;
    if (
      expiresAt &&
      (!Number.isFinite(expiresAt.getTime()) || expiresAt <= new Date())
    )
      throw new HttpApiError("bad_request", "expiresAt must be in the future");
    // Organization keys act across every project, so creating one demands
    // organization owner/admin authority and a key may only carry scopes the
    // creator already holds.
    const heldScopes = actor.scopes as ReadonlySet<string>;
    if (!heldScopes.has("*") && scopes.some((scope) => !heldScopes.has(scope)))
      throw new HttpApiError(
        "forbidden",
        "API key scopes exceed the creator's scopes",
      );
    return dependencies.store.transaction(
      actor,
      "project:admin",
      async (tx) => {
        if (authConfiguration.provider === "iap") {
          // Serialize issuance with role changes, then re-read authorization:
          // an in-flight request must not mint a key after its creator is demoted.
          await tx.query(
            "SELECT pg_advisory_xact_lock(hashtextextended($1,0))",
            [`iap-members/${actor.organizationId}`],
          );
          const current =
            actor.kind === "api_key"
              ? await tx.query<{ scopes: string[] }>(
                  "SELECT scopes FROM oao.api_keys WHERE organization_id=$1 AND 'api-key:' || id::text=$2 AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at>clock_timestamp())",
                  [actor.organizationId, actor.subject],
                )
              : await tx.query<{ scopes: string[] }>(
                  "SELECT p.scopes FROM oao.principals p JOIN oao.project_members pm ON pm.organization_id=p.organization_id AND pm.project_id=p.project_id AND pm.principal_id=p.id WHERE p.organization_id=$1 AND p.project_id=$2 AND p.id=$3",
                  [actor.organizationId, actor.projectId, actor.id],
                );
          const currentScopes = current.rows[0]?.scopes;
          if (
            !currentScopes ||
            (!currentScopes.includes("*") &&
              (!currentScopes.includes("project:admin") ||
                scopes.some((scope) => !currentScopes.includes(scope))))
          )
            throw new HttpApiError(
              "forbidden",
              "Current permissions do not allow creating this API key",
            );
        }
        await assertOrganizationAdministrator(tx, actor);
        const hash = requestHash(body);
        const claim = await tx.query<{ outcome: "claimed" | "replayed" }>(
          "SELECT oao.claim_api_request_idempotency($1,$2,$3,'POST','POST:/api-keys',$4,$5,clock_timestamp() + interval '24 hours') AS outcome",
          [actor.organizationId, actor.projectId, actor.id, key, hash],
        );
        if (claim.rows[0]?.outcome === "replayed") {
          const replay = await tx.query<{
            response_public: Readonly<Record<string, unknown>>;
          }>(
            `SELECT response_public FROM oao.api_request_idempotency
           WHERE organization_id=$1 AND project_id=$2 AND principal_id=$3 AND http_method='POST'
             AND route_key='POST:/api-keys' AND idempotency_key=$4`,
            [actor.organizationId, actor.projectId, actor.id, key],
          );
          c.header("idempotency-replayed", "true");
          return c.json(replay.rows[0]?.response_public ?? null, 201);
        }
        const apiKey = await dependencies.store.createApiKey(tx, actor, {
          name,
          scopes,
          ...(expiresAt ? { expiresAt } : {}),
          projectRestricted: access === "project",
        });
        await dependencies.store.appendAudit(tx, actor, {
          action: "api_key.created",
          resourceType: "api_key",
          resourceId: apiKey.id,
          detail: { name, prefix: apiKey.prefix, access },
        });
        const storedResponse = {
          id: apiKey.id,
          organizationId: apiKey.organizationId,
          name: apiKey.name,
          prefix: apiKey.prefix,
          scopes: apiKey.scopes,
          access,
          projectId: apiKey.projectId ?? null,
          ...(apiKey.expiresAt ? { expiresAt: apiKey.expiresAt } : {}),
          createdAt: apiKey.createdAt,
          shown: false,
        };
        await tx.query(
          "SELECT oao.complete_api_request_idempotency($1,$2,$3,'POST','POST:/api-keys',$4,$5,201,$6::jsonb,$7)",
          [
            actor.organizationId,
            actor.projectId,
            actor.id,
            key,
            hash,
            storedResponse,
            apiKey.id,
          ],
        );
        c.header("idempotency-replayed", "false");
        return c.json(
          {
            ...storedResponse,
            secret: apiKey.secret,
            shown: true,
          },
          201,
        );
      },
    );
  });

  app.delete("/v1/projects/:projectId/api-keys/:apiKeyId", async (c) => {
    const actor = assertProject(c);
    const idem = idempotencyKey(c.req.raw);
    return dependencies.store.transaction(
      actor,
      "project:admin",
      async (tx) => {
        const response = await dependencies.store.idempotent(tx, actor, {
          scope: `DELETE:/api-keys/${c.req.param("apiKeyId")}`,
          method: "DELETE",
          key: idem,
          hash: requestHash({ apiKeyId: c.req.param("apiKeyId") }),
          status: 200,
          execute: async () => {
            const result = await tx.query(
              `UPDATE oao.api_keys SET revoked_at=COALESCE(revoked_at,clock_timestamp())
             WHERE organization_id=$1 AND id=$2 AND ($3::uuid IS NULL OR project_id=$3)
             RETURNING id`,
              [
                actor.organizationId,
                c.req.param("apiKeyId"),
                visibleProject(actor),
              ],
            );
            if (!result.rowCount)
              throw new HttpApiError("not_found", "API key not found");
            await dependencies.store.appendAudit(tx, actor, {
              action: "api_key.revoked",
              resourceType: "api_key",
              resourceId: c.req.param("apiKeyId"),
            });
            return { id: c.req.param("apiKeyId"), revoked: true };
          },
        });
        c.header("idempotency-replayed", String(response.replayed));
        return c.json(response.body);
      },
    );
  });

  registerModelPresetRoutes(app, dependencies);
  registerMcpRoutes(app, dependencies, mcp);
  registerSandboxProviderRoutes(app, dependencies);
  registerSentry(app, dependencies, assertProject);
  registerEventWebhookRoutes(app, dependencies);
  registerStorageProviderRoutes(app, dependencies);
  registerSkillRoutes(app, dependencies);
  registerAgentRoutes(app, dependencies);
  registerConfigurationBackupRoutes(app, {
    store: dependencies.store,
    credentialCipher: dependencies.credentialCipher,
    allowPrivateWebhookEndpoints:
      dependencies.eventWebhooks?.allowPrivateNetwork === true,
    deploymentModelPresetKeys: activeModelPresetKeys,
    promptCacheTtls: (providerType, model, settings) =>
      dependencies.modelCatalog?.promptCacheTtls?.(
        providerType,
        model,
        settings,
      ) ?? [],
    assertOrganizationAdministrator,
    parseSkillVersionInput,
  });
  registerCompletionRoutes(app, dependencies, assertProject, pagination);
  registerRunRoutes(app, dependencies);
  registerEventRoutes(app, dependencies);
  registerOaoMcpRoute(
    app,
    dependencies.onError ? { onError: dependencies.onError } : {},
  );

  app.notFound((c) => {
    if (isOpenAIPath(c.req.path))
      return openAIError(404, "not_found", "Route not found");
    const requestId = c.get("requestId") ?? randomUUID();
    return c.json(
      {
        error: { code: "not_found", message: "Route not found", requestId },
      },
      404,
    );
  });
  app.onError((error, c) => {
    const requestId = c.get("requestId") ?? randomUUID();
    const envelope = errorEnvelope(error, requestId);
    if (isOpenAIPath(c.req.path))
      return openAIError(
        envelope.status,
        envelope.body.error.code,
        envelope.body.error.message,
      );
    dependencies.onError?.({ requestId, error });
    return new Response(JSON.stringify(envelope.body), {
      status: envelope.status,
      headers: {
        "content-type": "application/json; charset=UTF-8",
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
        "x-request-id": requestId,
      },
    });
  });
  return app;
}

function publicPrincipal(value: Principal) {
  return {
    id: value.id,
    organizationId: value.organizationId,
    projectId: value.projectId,
    kind: value.kind,
    subject: value.subject,
    ...(value.displayName ? { displayName: value.displayName } : {}),
    scopes: [...value.scopes],
    ...(value.projectRestricted ? { projectRestricted: true } : {}),
  };
}

function setSessionCookies(
  c: ApiContext,
  session: AuthSession,
  secure: boolean,
  refreshCookieMaxAgeSeconds?: number,
): void {
  const maxAge = Math.max(
    0,
    Math.floor((session.expiresAt.getTime() - Date.now()) / 1_000),
  );
  appendCookie(
    c,
    "oao_session",
    session.sessionToken,
    "/",
    "Lax",
    maxAge,
    secure,
  );
  if (session.refreshToken) {
    appendCookie(
      c,
      "oao_refresh",
      session.refreshToken,
      "/v1/auth",
      "Strict",
      Math.max(maxAge, refreshCookieMaxAgeSeconds ?? maxAge),
      secure,
    );
  }
}

function appendCookie(
  c: ApiContext,
  name: string,
  value: string,
  path: string,
  sameSite: "Lax" | "Strict",
  maxAge: number,
  secure: boolean,
): void {
  c.header(
    "set-cookie",
    `${name}=${encodeURIComponent(value)}; Path=${path}; HttpOnly${secure ? "; Secure" : ""}; SameSite=${sameSite}; Max-Age=${maxAge}`,
    { append: true },
  );
}

function clearCookie(
  c: ApiContext,
  name: string,
  path: string,
  sameSite: "Lax" | "Strict",
  secure: boolean,
): void {
  appendCookie(c, name, "", path, sameSite, 0, secure);
}

function safeStringEqual(left: string, right: string): boolean {
  const leftBytes = Buffer.from(left);
  const rightBytes = Buffer.from(right);
  return (
    leftBytes.length === rightBytes.length &&
    timingSafeEqual(leftBytes, rightBytes)
  );
}

function registerMcpRoutes(
  app: Hono<{ Variables: Variables }>,
  dependencies: ApiDependencies,
  mcp: McpAdminService | undefined,
): void {
  const requiredService = (): McpAdminService => {
    if (!mcp)
      throw new HttpApiError(
        "internal_error",
        "MCP credential encryption or remote client support is not configured",
      );
    return mcp;
  };

  app.get("/v1/projects/:projectId/mcp-servers", async (c) => {
    const actor = assertProject(c);
    return dependencies.store.transaction(actor, "mcp:read", async (tx) =>
      c.json({
        data: mcp ? await mcp.listServers(tx, actor) : [],
        credentialEncryptionConfigured:
          dependencies.credentialCipher !== undefined,
      }),
    );
  });

  app.post("/v1/projects/:projectId/mcp-servers", async (c) => {
    const actor = assertProject(c);
    const body = await readJsonObject(c.req.raw);
    const input = parseCreateMcpServerInput(body);
    const key = idempotencyKey(c.req.raw);
    const service = requiredService();
    return dependencies.store.transaction(actor, "mcp:write", async (tx) => {
      const response = await dependencies.store.idempotent(tx, actor, {
        scope: "POST:/mcp-servers",
        key,
        hash: requestHash(body),
        status: 201,
        execute: async () => {
          const created = await service.createServer(tx, actor, input);
          await dependencies.store.appendAudit(tx, actor, {
            action: "mcp.server_created",
            resourceType: "mcp_server",
            resourceId: created.id,
            detail: {
              key: created.key,
              serverVersionId: created.latestVersionId,
              origin: new URL(created.endpointUrl).origin,
              transport: created.transport,
            },
          });
          await dependencies.store.appendEvent(tx, actor, {
            aggregateType: "mcp_server",
            aggregateId: created.id,
            kind: "mcp.server_created",
            payload: {
              key: created.key,
              serverVersionId: created.latestVersionId,
              origin: new URL(created.endpointUrl).origin,
              transport: created.transport,
            },
          });
          await dependencies.store.appendEvent(tx, actor, {
            aggregateType: "mcp_server",
            aggregateId: created.id,
            kind: "mcp.server_version_published",
            payload: {
              serverVersionId: created.latestVersionId,
              version: created.version,
            },
          });
          return created;
        },
      });
      return c.json(response.body, response.status as 201);
    });
  });

  app.get("/v1/projects/:projectId/mcp-servers/:serverId/usage", async (c) => {
    const actor = assertProject(c);
    const service = requiredService();
    return dependencies.store.transaction(actor, "mcp:read", async (tx) =>
      c.json(await service.serverUsage(tx, actor, c.req.param("serverId"))),
    );
  });

  // Retires a server instead of deleting it: versions are immutable and
  // sessions, call attempts, and audit history keep referring to them.
  app.delete("/v1/projects/:projectId/mcp-servers/:serverId", async (c) => {
    const actor = assertProject(c);
    const serverId = c.req.param("serverId");
    const keepCredentials = c.req.query("keepCredentials") === "true";
    const key = idempotencyKey(c.req.raw);
    const service = requiredService();
    return dependencies.store.transaction(
      actor,
      keepCredentials ? "mcp:write" : ["mcp:write", "credential:revoke"],
      async (tx) => {
        const response = await dependencies.store.idempotent(tx, actor, {
          scope: `DELETE:/mcp-servers/${serverId}`,
          method: "DELETE",
          key,
          hash: requestHash({ serverId, keepCredentials }),
          status: 200,
          execute: async () => {
            const removed = await service.removeServer(tx, actor, serverId, {
              keepCredentials,
            });
            await dependencies.store.appendAudit(tx, actor, {
              action: "mcp.server_revoked",
              resourceType: "mcp_server",
              resourceId: serverId,
              detail: {
                toolsetIds: removed.revokedToolsetIds,
                credentialPolicyIds: removed.revokedCredentialPolicyIds,
                credentialIds: removed.revokedCredentialIds,
              },
            });
            for (const credentialId of removed.revokedCredentialIds) {
              await dependencies.store.appendAudit(tx, actor, {
                action: "mcp.credential_revoked",
                resourceType: "mcp_credential",
                resourceId: credentialId,
                detail: { reason: "mcp_server_removed", serverId },
              });
              await dependencies.store.appendEvent(tx, actor, {
                aggregateType: "mcp_credential",
                aggregateId: credentialId,
                kind: "mcp.credential_revoked",
              });
            }
            return removed;
          },
        });
        return c.json(response.body);
      },
    );
  });

  app.post(
    "/v1/projects/:projectId/mcp-servers/:serverId/discover",
    async (c) => {
      const actor = assertProject(c);
      const body = await readJsonObject(c.req.raw);
      const input = parseDiscoverMcpServerInput(body);
      const service = requiredService();
      const loaded = await dependencies.store.transaction(
        actor,
        "mcp:discover",
        (tx) =>
          service.loadConnection(
            tx,
            actor,
            c.req.param("serverId"),
            input.credentialPolicyVersionId,
          ),
      );
      let tools;
      try {
        tools = await service.discover(loaded.connection, c.req.raw.signal);
      } catch (error) {
        const errorCode =
          error instanceof McpRemoteError
            ? error.code
            : "remote_discovery_failed";
        await dependencies.store.transaction(
          actor,
          "mcp:discover",
          async (tx) => {
            await dependencies.store.appendEvent(tx, actor, {
              aggregateType: "mcp_server",
              aggregateId: c.req.param("serverId"),
              kind: "mcp.discovery_failed",
              payload: {
                serverVersionId: loaded.serverVersionId,
                errorCode,
              },
            });
          },
        );
        throw new HttpApiError(
          "bad_request",
          `MCP discovery failed (${errorCode}); inspect the redacted discovery event and server configuration`,
        );
      }
      return dependencies.store.transaction(
        actor,
        "mcp:discover",
        async (tx) => {
          const updated = await service.storeDiscovery(
            tx,
            actor,
            loaded.serverVersionId,
            tools,
          );
          const publishedNewVersion =
            updated.latestVersionId !== loaded.serverVersionId;
          if (publishedNewVersion) {
            await dependencies.store.appendAudit(tx, actor, {
              action: "mcp.server_version_published",
              resourceType: "mcp_server_version",
              resourceId: updated.latestVersionId,
              detail: {
                serverId: updated.id,
                previousServerVersionId: loaded.serverVersionId,
                version: updated.version,
                reason: "discovery_drift",
              },
            });
            await dependencies.store.appendEvent(tx, actor, {
              aggregateType: "mcp_server",
              aggregateId: updated.id,
              kind: "mcp.server_version_published",
              payload: {
                serverVersionId: updated.latestVersionId,
                previousServerVersionId: loaded.serverVersionId,
                version: updated.version,
                reason: "discovery_drift",
              },
            });
          }
          await dependencies.store.appendAudit(tx, actor, {
            action: "mcp.discovery_completed",
            resourceType: "mcp_server_version",
            resourceId: updated.latestVersionId,
            detail: { toolCount: tools.length, serverId: updated.id },
          });
          await dependencies.store.appendEvent(tx, actor, {
            aggregateType: "mcp_server",
            aggregateId: updated.id,
            kind: "mcp.discovery_completed",
            payload: {
              serverVersionId: updated.latestVersionId,
              toolCount: tools.length,
            },
          });
          return c.json(updated);
        },
      );
    },
  );

  app.get("/v1/projects/:projectId/mcp-credentials", async (c) => {
    const actor = assertProject(c);
    return dependencies.store.transaction(
      actor,
      "credential:read_metadata",
      async (tx) =>
        c.json({
          data: mcp ? await mcp.listCredentials(tx, actor) : [],
          credentialEncryptionConfigured:
            dependencies.credentialCipher !== undefined,
        }),
    );
  });

  // Credential-free: reads only public authorization metadata. It needs no
  // Idempotency-Key and holds no transaction during the network requests.
  app.post("/v1/projects/:projectId/mcp-authorization-discovery", async (c) => {
    const actor = assertProject(c);
    const input = parseDiscoverMcpAuthorizationInput(
      await readJsonObject(c.req.raw),
    );
    const service = requiredService();
    await dependencies.store.transaction(actor, "mcp:discover", () =>
      Promise.resolve(),
    );
    try {
      return c.json(
        await service.discoverAuthorization(
          input.endpointUrl,
          c.req.raw.signal,
        ),
      );
    } catch (error) {
      if (error instanceof McpRemoteError)
        throw new HttpApiError(
          "bad_request",
          `MCP authorization discovery failed (${error.code}): ${error.message}`,
        );
      throw new HttpApiError(
        "bad_request",
        "MCP authorization discovery failed",
      );
    }
  });

  app.post("/v1/projects/:projectId/mcp-credentials", async (c) => {
    const actor = assertProject(c);
    const body = await readJsonObject(c.req.raw);
    const input = parseCreateMcpCredentialInput(body);
    const key = idempotencyKey(c.req.raw);
    const service = requiredService();
    // OAO pins only an authorization configuration that live discovery
    // confirms, checked before the write transaction opens. A retry of a
    // request that already completed replays without new network work.
    if (input.kind === "oauth_client_credentials") {
      const completed = await dependencies.store.transaction(
        actor,
        "credential:write",
        (tx) =>
          dependencies.store.completedIdempotentResponse<McpCredential>(
            tx,
            actor,
            { scope: "POST:/mcp-credentials", key, hash: requestHash(body) },
          ),
      );
      if (completed) return c.json(completed.body, completed.status as 201);
      await service.confirmOAuthConfiguration(input.oauth, c.req.raw.signal);
    }
    return dependencies.store.transaction(
      actor,
      "credential:write",
      async (tx) => {
        const response = await dependencies.store.idempotent(tx, actor, {
          scope: "POST:/mcp-credentials",
          key,
          hash: requestHash(body),
          status: 201,
          execute: async () => {
            const created = await service.createCredential(tx, actor, input);
            await dependencies.store.appendAudit(tx, actor, {
              action: "mcp.credential_created",
              resourceType: "mcp_credential",
              resourceId: created.id,
              detail: {
                key: created.key,
                kind: created.kind,
                fingerprint: created.credentialFingerprint,
                credentialVersion: created.credentialVersion,
                destination: created.destination
                  ? `${created.destination.origin}${created.destination.pathPrefix}`
                  : null,
                ...(created.oauth
                  ? {
                      issuer: created.oauth.issuer,
                      tokenEndpoint: created.oauth.tokenEndpoint,
                      scope: created.oauth.scope,
                    }
                  : {}),
              },
            });
            await dependencies.store.appendEvent(tx, actor, {
              aggregateType: "mcp_credential",
              aggregateId: created.id,
              kind: "mcp.credential_created",
              payload: {
                kind: created.kind,
                fingerprint: created.credentialFingerprint,
                credentialVersion: created.credentialVersion,
              },
            });
            return created;
          },
        });
        return c.json(response.body, response.status as 201);
      },
    );
  });

  app.post(
    "/v1/projects/:projectId/mcp-credentials/:credentialId/rotate",
    async (c) => {
      const actor = assertProject(c);
      const body = await readJsonObject(c.req.raw);
      const input = parseRotateMcpCredentialInput(body);
      const key = idempotencyKey(c.req.raw);
      const service = requiredService();
      const scope = `POST:/mcp-credentials/${c.req.param("credentialId")}/rotate`;
      const prior = await dependencies.store.transaction(
        actor,
        "credential:rotate",
        async (tx) => ({
          completed:
            await dependencies.store.completedIdempotentResponse<McpCredential>(
              tx,
              actor,
              { scope, key, hash: requestHash(body) },
            ),
          base: await service.rotationBase(
            tx,
            actor,
            c.req.param("credentialId"),
          ),
        }),
      );
      // A completed rotation replays before any discovery or version check.
      if (prior.completed) return c.json(prior.completed.body);
      const base = prior.base;
      const rotated = service.rotatedOAuth(base, input);
      if (rotated.oauth && rotated.authorizationChanged)
        await service.confirmOAuthConfiguration(
          rotated.oauth,
          c.req.raw.signal,
        );
      return dependencies.store.transaction(
        actor,
        "credential:rotate",
        async (tx) => {
          const response = await dependencies.store.idempotent(tx, actor, {
            scope,
            key,
            hash: requestHash(body),
            status: 200,
            execute: async () => {
              const updated = await service.rotateCredential(
                tx,
                actor,
                c.req.param("credentialId"),
                input,
                { activeVersionId: base.activeVersionId, oauth: rotated.oauth },
              );
              await dependencies.store.appendAudit(tx, actor, {
                action: "mcp.credential_rotated",
                resourceType: "mcp_credential",
                resourceId: updated.id,
                detail: {
                  fingerprint: updated.credentialFingerprint,
                  credentialVersion: updated.credentialVersion,
                  destination: updated.destination
                    ? `${updated.destination.origin}${updated.destination.pathPrefix}`
                    : null,
                  ...(updated.oauth
                    ? {
                        issuer: updated.oauth.issuer,
                        tokenEndpoint: updated.oauth.tokenEndpoint,
                        scope: updated.oauth.scope,
                      }
                    : {}),
                },
              });
              await dependencies.store.appendEvent(tx, actor, {
                aggregateType: "mcp_credential",
                aggregateId: updated.id,
                kind: "mcp.credential_rotated",
                payload: {
                  fingerprint: updated.credentialFingerprint,
                  credentialVersion: updated.credentialVersion,
                },
              });
              return updated;
            },
          });
          return c.json(response.body);
        },
      );
    },
  );

  // Requests a fresh token from the pinned token endpoint, after re-checking
  // the pinned authorization metadata. Returns only its lifetime and granted
  // scope, or a safe error code; the token never leaves the API process.
  app.post(
    "/v1/projects/:projectId/mcp-credentials/:credentialId/test",
    async (c) => {
      const actor = assertProject(c);
      const service = requiredService();
      const credentialId = c.req.param("credentialId");
      const material = await dependencies.store.transaction(
        actor,
        "mcp:discover",
        (tx) => service.loadOAuthCredential(tx, actor, credentialId),
      );
      let result: McpCredentialTestResult;
      try {
        result = {
          ok: true,
          ...(await service.testCredential(material, c.req.raw.signal)),
        };
      } catch (error) {
        if (!(error instanceof McpRemoteError)) throw error;
        result = { ok: false, errorCode: error.code };
      }
      await dependencies.store.transaction(actor, "mcp:discover", (tx) =>
        dependencies.store.appendAudit(tx, actor, {
          action: "mcp.credential_tested",
          resourceType: "mcp_credential",
          resourceId: credentialId,
          detail: result.ok
            ? { ok: true, expiresIn: result.expiresIn }
            : { ok: false, errorCode: result.errorCode },
        }),
      );
      return c.json(result);
    },
  );

  app.delete(
    "/v1/projects/:projectId/mcp-credentials/:credentialId",
    async (c) => {
      const actor = assertProject(c);
      const key = idempotencyKey(c.req.raw);
      const service = requiredService();
      return dependencies.store.transaction(
        actor,
        "credential:revoke",
        async (tx) => {
          const response = await dependencies.store.idempotent(tx, actor, {
            scope: `DELETE:/mcp-credentials/${c.req.param("credentialId")}`,
            method: "DELETE",
            key,
            hash: requestHash({ credentialId: c.req.param("credentialId") }),
            status: 200,
            execute: async () => {
              const revoked = await service.revokeCredential(
                tx,
                actor,
                c.req.param("credentialId"),
              );
              await dependencies.store.appendAudit(tx, actor, {
                action: "mcp.credential_revoked",
                resourceType: "mcp_credential",
                resourceId: c.req.param("credentialId"),
              });
              await dependencies.store.appendEvent(tx, actor, {
                aggregateType: "mcp_credential",
                aggregateId: c.req.param("credentialId"),
                kind: "mcp.credential_revoked",
              });
              return revoked;
            },
          });
          return c.json(response.body);
        },
      );
    },
  );

  app.get("/v1/projects/:projectId/mcp-credential-policies", async (c) => {
    const actor = assertProject(c);
    return dependencies.store.transaction(actor, "mcp:read", async (tx) =>
      c.json({ data: mcp ? await mcp.listPolicies(tx, actor) : [] }),
    );
  });

  app.post("/v1/projects/:projectId/mcp-credential-policies", async (c) => {
    const actor = assertProject(c);
    const body = await readJsonObject(c.req.raw);
    const input = parseCreateMcpCredentialPolicyInput(body);
    const key = idempotencyKey(c.req.raw);
    const service = requiredService();
    return dependencies.store.transaction(actor, "mcp:write", async (tx) => {
      const response = await dependencies.store.idempotent(tx, actor, {
        scope: "POST:/mcp-credential-policies",
        key,
        hash: requestHash(body),
        status: 201,
        execute: async () => {
          const created = await service.createPolicy(tx, actor, input);
          await dependencies.store.appendAudit(tx, actor, {
            action: "mcp.credential_policy_created",
            resourceType: "mcp_credential_policy",
            resourceId: created.id,
            detail: {
              credentialId: created.credentialId,
              exactOrigin: created.exactOrigin,
              pathPrefix: created.pathPrefix,
              forwardCallContext: created.forwardCallContext,
            },
          });
          return created;
        },
      });
      return c.json(response.body, response.status as 201);
    });
  });

  app.get("/v1/projects/:projectId/mcp-toolsets", async (c) => {
    const actor = assertProject(c);
    return dependencies.store.transaction(actor, "mcp:read", async (tx) =>
      c.json({ data: mcp ? await mcp.listToolsets(tx, actor) : [] }),
    );
  });

  app.post("/v1/projects/:projectId/mcp-toolsets", async (c) => {
    const actor = assertProject(c);
    const body = await readJsonObject(c.req.raw);
    const input = parseCreateMcpToolsetInput(body);
    const key = idempotencyKey(c.req.raw);
    const service = requiredService();
    return dependencies.store.transaction(actor, "mcp:write", async (tx) => {
      const response = await dependencies.store.idempotent(tx, actor, {
        scope: "POST:/mcp-toolsets",
        key,
        hash: requestHash(body),
        status: 201,
        execute: async () => {
          const created = await service.createToolset(tx, actor, input);
          await dependencies.store.appendAudit(tx, actor, {
            action: "mcp.toolset_published",
            resourceType: "mcp_toolset",
            resourceId: created.id,
            detail: {
              toolsetVersionId: created.latestVersionId,
              serverVersionId: created.serverVersionId,
              toolCount: created.tools.length,
            },
          });
          await dependencies.store.appendEvent(tx, actor, {
            aggregateType: "mcp_toolset",
            aggregateId: created.id,
            kind: "mcp.toolset_published",
            payload: {
              toolsetVersionId: created.latestVersionId,
              serverVersionId: created.serverVersionId,
              toolCount: created.tools.length,
            },
          });
          return created;
        },
      });
      return c.json(response.body, response.status as 201);
    });
  });
}

function registerSandboxProviderRoutes(
  app: Hono<{ Variables: Variables }>,
  dependencies: ApiDependencies,
): void {
  const providerViewSql = `id,organization_id,provider_key AS key,
    display_name,provider_type,true AS credential_configured,
    left(credential_fingerprint,12) AS credential_fingerprint,
    encryption_key_version AS credential_version,target,restricted_egress,
    created_by_principal_id,created_at,updated_at`;

  app.get(
    "/v1/projects/:projectId/sandbox-providers/:providerId/snapshots",
    async (c) => {
      const actor = assertProject(c);
      if (!dependencies.credentialCipher)
        throw new HttpApiError(
          "internal_error",
          "Provider credential encryption is not configured",
        );
      if (!dependencies.sandboxSnapshotCatalog)
        throw new HttpApiError(
          "internal_error",
          "Sandbox snapshot discovery is not configured",
        );
      return dependencies.store.transaction(actor, "agent:read", async (tx) => {
        const result = await tx.query<{
          readonly id: string;
          readonly provider_type: SandboxProviderType;
          readonly encrypted_api_key: Buffer;
          readonly encryption_nonce: Buffer;
          readonly encryption_tag: Buffer;
          readonly encryption_key_version: number;
          readonly target: string | null;
        }>(
          `SELECT id,provider_type,encrypted_api_key,encryption_nonce,
                  encryption_tag,encryption_key_version,target
             FROM oao.project_sandbox_providers
            WHERE organization_id=$1 AND id=$2`,
          [actor.organizationId, c.req.param("providerId")],
        );
        const provider = result.rows[0];
        if (!provider)
          throw new HttpApiError("not_found", "Sandbox provider not found");
        const apiKey = decryptProviderCredential(() =>
          dependencies.credentialCipher!.decrypt(
            {
              ciphertext: provider.encrypted_api_key,
              nonce: provider.encryption_nonce,
              tag: provider.encryption_tag,
              keyVersion: provider.encryption_key_version,
            },
            {
              organizationId: actor.organizationId,
              providerId: provider.id,
              providerType: provider.provider_type,
            },
          ),
        );
        const snapshots =
          await dependencies.sandboxSnapshotCatalog!.listSnapshots({
            providerType: provider.provider_type,
            apiKey,
            ...(provider.target ? { target: provider.target } : {}),
          });
        return c.json({
          data: snapshots,
          providerId: provider.id,
          providerType: provider.provider_type,
        });
      });
    },
  );

  app.get("/v1/projects/:projectId/sandbox-providers", async (c) => {
    const actor = assertProject(c);
    const limit = parseLimit(c.req.query("limit"));
    const cursor = decodeListCursor(c.req.query("cursor"));
    return dependencies.store.transaction(actor, "agent:read", async (tx) => {
      const condition = dependencies.store.cursorCondition(
        cursor,
        "p.created_at",
        3,
        "p.id",
      );
      const result = await tx.query(
        `SELECT ${providerViewSql}
         FROM oao.project_sandbox_providers p
         WHERE organization_id=$1${condition.sql}
         ORDER BY created_at DESC,id DESC LIMIT $${2 + condition.values.length}`,
        [actor.organizationId, ...condition.values, limit + 1],
      );
      return c.json({
        ...pagination(rows(result), limit, "createdAt"),
        credentialEncryptionConfigured:
          dependencies.credentialCipher !== undefined,
      });
    });
  });

  app.post("/v1/projects/:projectId/sandbox-providers", async (c) => {
    const actor = assertProject(c);
    if (!dependencies.credentialCipher)
      throw new HttpApiError(
        "internal_error",
        "Provider credential encryption is not configured",
      );
    const body = await readJsonObject(c.req.raw);
    const idem = idempotencyKey(c.req.raw);
    let input: CreateProjectSandboxProviderInput;
    try {
      input = parseCreateProjectSandboxProviderInput(body);
    } catch {
      throw new HttpApiError(
        "bad_request",
        "Check the sandbox provider type, connection key, display name, API key, target, and restricted egress policy",
      );
    }
    if (input.key === "local-fake")
      throw new HttpApiError(
        "bad_request",
        "local-fake is a reserved provider key",
      );
    const providerId = randomUUID();
    const encrypted = dependencies.credentialCipher.encrypt(input.apiKey, {
      organizationId: actor.organizationId,
      providerId,
      providerType: input.providerType,
      keyVersion: 1,
    });
    return dependencies.store.transaction(
      actor,
      "project:admin",
      async (tx) => {
        const response = await dependencies.store.idempotent(tx, actor, {
          scope: "POST:/sandbox-providers",
          key: idem,
          hash: requestHash(body),
          status: 201,
          execute: async () => {
            const result = await tx.query(
              `INSERT INTO oao.project_sandbox_providers
                 (organization_id,id,provider_key,display_name,provider_type,
                  encrypted_api_key,encryption_nonce,encryption_tag,encryption_key_version,
                  credential_fingerprint,target,restricted_egress,created_by_principal_id)
               VALUES ($1,$2,$3,$4,$13,$5,$6,$7,$8,$9,$10,$11,$12)
               RETURNING ${providerViewSql}`,
              [
                actor.organizationId,
                providerId,
                input.key,
                input.displayName,
                encrypted.ciphertext,
                encrypted.nonce,
                encrypted.tag,
                encrypted.keyVersion,
                encrypted.fingerprint,
                input.target,
                input.restrictedEgress,
                actor.id,
                input.providerType,
              ],
            );
            await dependencies.store.appendAudit(tx, actor, {
              action: "sandbox_provider.created",
              resourceType: "sandbox_provider",
              resourceId: providerId,
              detail: {
                key: input.key,
                providerType: input.providerType,
                credentialFingerprint: encrypted.fingerprint.slice(0, 12),
              },
            });
            return publicValue(result.rows[0]) as Readonly<
              Record<string, unknown>
            >;
          },
        });
        c.header("idempotency-replayed", String(response.replayed));
        return c.json(response.body, 201);
      },
    );
  });

  app.put(
    "/v1/projects/:projectId/sandbox-providers/:providerId/credential",
    async (c) => {
      const actor = assertProject(c);
      if (!dependencies.credentialCipher)
        throw new HttpApiError(
          "internal_error",
          "Provider credential encryption is not configured",
        );
      const body = await readJsonObject(c.req.raw);
      const idem = idempotencyKey(c.req.raw);
      let apiKey: string;
      try {
        apiKey = parseRotateProjectSandboxProviderCredentialInput(body).apiKey;
      } catch {
        throw new HttpApiError(
          "bad_request",
          "Request must contain an API key",
        );
      }
      return dependencies.store.transaction(
        actor,
        "project:admin",
        async (tx) => {
          const response = await dependencies.store.idempotent(tx, actor, {
            scope: `PUT:/sandbox-providers/${c.req.param("providerId")}/credential`,
            key: idem,
            hash: requestHash(body),
            status: 200,
            execute: async () => {
              const current = await tx.query<{
                encryption_key_version: number;
                provider_type: SandboxProviderType;
              }>(
                `SELECT encryption_key_version,provider_type FROM oao.project_sandbox_providers
                 WHERE organization_id=$1 AND id=$2 FOR UPDATE`,
                [actor.organizationId, c.req.param("providerId")],
              );
              const provider = current.rows[0];
              if (!provider)
                throw new HttpApiError(
                  "not_found",
                  "Sandbox provider not found",
                );
              const encrypted = dependencies.credentialCipher!.encrypt(apiKey, {
                organizationId: actor.organizationId,
                providerId: c.req.param("providerId"),
                providerType: provider.provider_type,
                keyVersion: provider.encryption_key_version + 1,
              });
              const result = await tx.query(
                `UPDATE oao.project_sandbox_providers
                 SET encrypted_api_key=$3,encryption_nonce=$4,encryption_tag=$5,
                     encryption_key_version=$6,credential_fingerprint=$7
                 WHERE organization_id=$1 AND id=$2
                 RETURNING ${providerViewSql}`,
                [
                  actor.organizationId,
                  c.req.param("providerId"),
                  encrypted.ciphertext,
                  encrypted.nonce,
                  encrypted.tag,
                  encrypted.keyVersion,
                  encrypted.fingerprint,
                ],
              );
              await dependencies.store.appendAudit(tx, actor, {
                action: "sandbox_provider.credential_rotated",
                resourceType: "sandbox_provider",
                resourceId: c.req.param("providerId"),
                detail: {
                  providerType: provider.provider_type,
                  credentialVersion: encrypted.keyVersion,
                  credentialFingerprint: encrypted.fingerprint.slice(0, 12),
                },
              });
              return publicValue(result.rows[0]) as Readonly<
                Record<string, unknown>
              >;
            },
          });
          c.header("idempotency-replayed", String(response.replayed));
          return c.json(response.body);
        },
      );
    },
  );

  app.put(
    "/v1/projects/:projectId/sandbox-providers/:providerId/configuration",
    async (c) => {
      const actor = assertProject(c);
      const body = await readJsonObject(c.req.raw);
      const idem = idempotencyKey(c.req.raw);
      let input: UpdateProjectSandboxProviderConfigurationInput;
      try {
        input = parseUpdateProjectSandboxProviderConfigurationInput(body);
      } catch {
        throw new HttpApiError(
          "bad_request",
          "Request must contain a target and restricted egress policy",
        );
      }
      return dependencies.store.transaction(
        actor,
        "project:admin",
        async (tx) => {
          const response = await dependencies.store.idempotent(tx, actor, {
            scope: `PUT:/sandbox-providers/${c.req.param("providerId")}/configuration`,
            key: idem,
            hash: requestHash(body),
            status: 200,
            execute: async () => {
              const current = await tx.query<{
                provider_type: SandboxProviderType;
              }>(
                `SELECT provider_type FROM oao.project_sandbox_providers
                  WHERE organization_id=$1 AND id=$2 FOR UPDATE`,
                [actor.organizationId, c.req.param("providerId")],
              );
              const provider = current.rows[0];
              if (!provider)
                throw new HttpApiError(
                  "not_found",
                  "Sandbox provider not found",
                );
              let target = input.target;
              if (provider.provider_type === "boxd") {
                const issue = boxdConfigurationError(
                  target,
                  input.restrictedEgress,
                );
                if (issue) throw new HttpApiError("bad_request", issue);
                target ??= DEFAULT_BOXD_REGION;
              }
              const result = await tx.query(
                `UPDATE oao.project_sandbox_providers
                 SET target=$3,restricted_egress=$4
                 WHERE organization_id=$1 AND id=$2
                 RETURNING ${providerViewSql}`,
                [
                  actor.organizationId,
                  c.req.param("providerId"),
                  target,
                  input.restrictedEgress,
                ],
              );
              if (!result.rowCount)
                throw new HttpApiError(
                  "not_found",
                  "Sandbox provider not found",
                );
              await dependencies.store.appendAudit(tx, actor, {
                action: "sandbox_provider.configuration_updated",
                resourceType: "sandbox_provider",
                resourceId: c.req.param("providerId"),
                detail: {
                  targetConfigured: target !== null,
                  allowedDomainCount:
                    input.restrictedEgress.allowedDomains.length,
                  allowedCidrCount: input.restrictedEgress.allowedCidrs.length,
                },
              });
              return publicValue(result.rows[0]) as Readonly<
                Record<string, unknown>
              >;
            },
          });
          c.header("idempotency-replayed", String(response.replayed));
          return c.json(response.body);
        },
      );
    },
  );
}

const MAX_EVENT_WEBHOOKS_PER_PROJECT = 20;
const EVENT_WEBHOOK_VIEW_SQL = `w.id,w.organization_id,w.project_id,w.display_name,w.endpoint_url,
  w.enabled,w.disabled_reason,w.event_kinds,w.include_message_content,
  true AS credential_configured,left(w.credential_fingerprint,12) AS credential_fingerprint,
  w.encryption_key_version AS credential_version,
  CASE WHEN w.previous_credential_expires_at>clock_timestamp()
       THEN w.previous_credential_expires_at END AS previous_credential_expires_at,
  CASE WHEN NOT w.enabled THEN 'disabled'
       WHEN w.consecutive_failures>0 THEN 'failing'
       ELSE 'active' END AS status,
  w.delivered_position::text AS delivered_position,
  LEAST(GREATEST(COALESCE(p.committed_position,0)-w.delivered_position,0),2147483647)::int
    AS pending_events,
  w.consecutive_failures,w.next_attempt_at,w.last_attempt_at,w.last_success_at,
  w.last_failure_at,w.last_response_status,w.last_error_code,
  w.created_by_principal_id,w.created_at,w.updated_at
  FROM oao.event_webhooks w
  LEFT JOIN oao.project_event_positions p
    ON p.organization_id=w.organization_id AND p.project_id=w.project_id`;

function eventWebhookView(row: unknown): Record<string, unknown> {
  const view = publicValue(row) as Record<string, unknown>;
  return {
    ...view,
    cursor: encodeEventCursor(BigInt(String(view.deliveredPosition ?? "0"))),
  };
}

async function selectEventWebhook(
  tx: PgClient,
  actor: Principal,
  webhookId: string,
): Promise<Record<string, unknown>> {
  const result = await tx.query(
    `SELECT ${EVENT_WEBHOOK_VIEW_SQL}
      WHERE w.organization_id=$1 AND w.project_id=$2 AND w.id=$3`,
    [actor.organizationId, actor.projectId, webhookId],
  );
  if (!result.rows[0])
    throw new HttpApiError("not_found", "Event webhook not found");
  return eventWebhookView(result.rows[0]);
}

function registerEventWebhookRoutes(
  app: Hono<{ Variables: Variables }>,
  dependencies: ApiDependencies,
): void {
  const endpointOptions = {
    allowPrivateNetwork:
      dependencies.eventWebhooks?.allowPrivateNetwork === true,
  };
  const checkedEndpoint = (value: string): URL => {
    try {
      return validateWebhookEndpoint(value, endpointOptions);
    } catch (error) {
      throw new HttpApiError(
        "bad_request",
        error instanceof Error ? error.message : "Webhook endpoint is invalid",
      );
    }
  };
  const requireCipher = (): ProviderCredentialCipher => {
    if (!dependencies.credentialCipher)
      throw new HttpApiError(
        "internal_error",
        "Provider credential encryption is not configured",
      );
    return dependencies.credentialCipher;
  };
  const webhookIdParam = (c: ApiContext): string => {
    const value = c.req.param("webhookId") ?? "";
    if (
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(
        value,
      )
    )
      throw new HttpApiError("not_found", "Event webhook not found");
    return value;
  };

  app.get("/v1/projects/:projectId/event-webhooks", async (c) => {
    const actor = assertProject(c);
    const limit = parseLimit(c.req.query("limit"));
    const cursor = decodeListCursor(c.req.query("cursor"));
    return dependencies.store.transaction(
      actor,
      "project:admin",
      async (tx) => {
        const condition = dependencies.store.cursorCondition(
          cursor,
          "w.created_at",
          3,
          "w.id",
        );
        const result = await tx.query(
          `SELECT ${EVENT_WEBHOOK_VIEW_SQL}
          WHERE w.organization_id=$1 AND w.project_id=$2${condition.sql}
          ORDER BY w.created_at DESC,w.id DESC LIMIT $${3 + condition.values.length}`,
          [
            actor.organizationId,
            actor.projectId,
            ...condition.values,
            limit + 1,
          ],
        );
        return c.json({
          ...pagination(result.rows.map(eventWebhookView), limit, "createdAt"),
          credentialEncryptionConfigured:
            dependencies.credentialCipher !== undefined,
          // Lets clients mirror the endpoint check: plain HTTP and private
          // destinations are accepted only in development deployments.
          privateNetworkEndpointsAllowed: endpointOptions.allowPrivateNetwork,
        });
      },
    );
  });

  app.post("/v1/projects/:projectId/event-webhooks", async (c) => {
    const actor = assertProject(c);
    const cipher = requireCipher();
    const body = await readJsonObject(c.req.raw);
    const idem = idempotencyKey(c.req.raw);
    let input: CreateEventWebhookInput;
    try {
      input = parseCreateEventWebhookInput(body);
    } catch {
      throw new HttpApiError(
        "bad_request",
        "Request must contain a display name, HTTPS endpoint URL, whsec_ signing secret, and valid event kinds",
      );
    }
    const endpoint = checkedEndpoint(input.endpointUrl);
    const webhookId = randomUUID();
    const encrypted = cipher.encrypt(input.signingSecret, {
      organizationId: actor.organizationId,
      providerId: webhookId,
      providerType: "event_webhook",
      keyVersion: 1,
    });
    return dependencies.store.transaction(
      actor,
      "project:admin",
      async (tx) => {
        const response = await dependencies.store.idempotent(tx, actor, {
          scope: "POST:/event-webhooks",
          key: idem,
          hash: requestHash(body),
          status: 201,
          execute: async () => {
            // Concurrent creates would otherwise each count below the limit.
            await tx.query(
              "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
              [`event_webhooks:${actor.organizationId}:${actor.projectId}`],
            );
            const existing = await tx.query<{ count: number }>(
              `SELECT count(*)::int AS count FROM oao.event_webhooks
              WHERE organization_id=$1 AND project_id=$2`,
              [actor.organizationId, actor.projectId],
            );
            if (
              (existing.rows[0]?.count ?? 0) >= MAX_EVENT_WEBHOOKS_PER_PROJECT
            )
              throw new HttpApiError(
                "conflict",
                `A project can have at most ${MAX_EVENT_WEBHOOKS_PER_PROJECT} event webhooks`,
              );
            const position = await tx.query<{ committed_position: string }>(
              `SELECT committed_position::text FROM oao.project_event_positions
              WHERE organization_id=$1 AND project_id=$2`,
              [actor.organizationId, actor.projectId],
            );
            const deliveredPosition =
              input.deliverFrom === "now"
                ? (position.rows[0]?.committed_position ?? "0")
                : "0";
            await tx.query(
              `INSERT INTO oao.event_webhooks
               (organization_id,project_id,id,display_name,endpoint_url,enabled,disabled_reason,
                event_kinds,include_message_content,encrypted_signing_key,encryption_nonce,
                encryption_tag,encryption_key_version,credential_fingerprint,
                delivered_position,created_by_principal_id)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
              [
                actor.organizationId,
                actor.projectId,
                webhookId,
                input.displayName,
                endpoint.href,
                input.enabled,
                input.enabled ? null : "user",
                input.eventKinds,
                input.includeMessageContent,
                encrypted.ciphertext,
                encrypted.nonce,
                encrypted.tag,
                encrypted.keyVersion,
                encrypted.fingerprint,
                deliveredPosition,
                actor.id,
              ],
            );
            await dependencies.store.appendAudit(tx, actor, {
              action: "event_webhook.created",
              resourceType: "event_webhook",
              resourceId: webhookId,
              detail: {
                endpointOrigin: endpoint.origin,
                enabled: input.enabled,
                includeMessageContent: input.includeMessageContent,
                eventKindCount: input.eventKinds?.length ?? 0,
                deliverFrom: input.deliverFrom,
                credentialFingerprint: encrypted.fingerprint.slice(0, 12),
              },
            });
            return selectEventWebhook(tx, actor, webhookId);
          },
        });
        c.header("idempotency-replayed", String(response.replayed));
        return c.json(response.body, 201);
      },
    );
  });

  app.get("/v1/projects/:projectId/event-webhooks/:webhookId", async (c) => {
    const actor = assertProject(c);
    const webhookId = webhookIdParam(c);
    return dependencies.store.transaction(actor, "project:admin", async (tx) =>
      c.json(await selectEventWebhook(tx, actor, webhookId)),
    );
  });

  app.patch("/v1/projects/:projectId/event-webhooks/:webhookId", async (c) => {
    const actor = assertProject(c);
    const webhookId = webhookIdParam(c);
    const body = await readJsonObject(c.req.raw);
    const idem = idempotencyKey(c.req.raw);
    let input: UpdateEventWebhookInput;
    try {
      input = parseUpdateEventWebhookInput(body);
    } catch {
      throw new HttpApiError(
        "bad_request",
        "Request must change at least one of displayName, endpointUrl, eventKinds, includeMessageContent, or enabled",
      );
    }
    const endpoint =
      input.endpointUrl === undefined
        ? undefined
        : checkedEndpoint(input.endpointUrl);
    return dependencies.store.transaction(
      actor,
      "project:admin",
      async (tx) => {
        const response = await dependencies.store.idempotent(tx, actor, {
          scope: `PATCH:/event-webhooks/${webhookId}`,
          key: idem,
          hash: requestHash(body),
          status: 200,
          execute: async () => {
            const current = await tx.query<{
              endpoint_url: string;
              event_kinds: string[] | null;
              include_message_content: boolean;
              enabled: boolean;
            }>(
              `SELECT endpoint_url,event_kinds,include_message_content,enabled
               FROM oao.event_webhooks
              WHERE organization_id=$1 AND project_id=$2 AND id=$3 FOR UPDATE`,
              [actor.organizationId, actor.projectId, webhookId],
            );
            const row = current.rows[0];
            if (!row)
              throw new HttpApiError("not_found", "Event webhook not found");
            const sameKinds =
              input.eventKinds === undefined ||
              JSON.stringify(input.eventKinds) ===
                JSON.stringify(row.event_kinds);
            // A pending batch was formed for the old destination or filter; form
            // a new one under the new configuration instead of resending it.
            const reshape =
              (endpoint !== undefined && endpoint.href !== row.endpoint_url) ||
              !sameKinds ||
              (input.includeMessageContent !== undefined &&
                input.includeMessageContent !== row.include_message_content);
            const reenable = input.enabled === true && !row.enabled;
            // A worker may hold the lease with the old settings loaded. Bumping the
            // fence makes its batch, cursor, and disable writes fail, so nothing
            // formed or answered under the old configuration can land. The lease
            // itself is kept, capped to a short drain, because that worker's
            // request may still be in flight and batches must never overlap.
            const invalidateLease =
              reshape ||
              (input.enabled !== undefined && input.enabled !== row.enabled);
            await tx.query(
              `UPDATE oao.event_webhooks SET
               display_name=COALESCE($4,display_name),
               endpoint_url=COALESCE($5,endpoint_url),
               event_kinds=CASE WHEN $6 THEN $7::text[] ELSE event_kinds END,
               include_message_content=COALESCE($8,include_message_content),
               enabled=COALESCE($9,enabled),
               disabled_reason=CASE WHEN $9 IS NULL THEN disabled_reason
                                    WHEN $9 THEN NULL
                                    WHEN enabled THEN 'user'
                                    ELSE disabled_reason END,
               batch_id=CASE WHEN $10 THEN NULL ELSE batch_id END,
               batch_through_position=CASE WHEN $10 THEN NULL ELSE batch_through_position END,
               consecutive_failures=CASE WHEN $10 OR $11 THEN 0 ELSE consecutive_failures END,
               next_attempt_at=CASE WHEN $10 OR $11 THEN clock_timestamp() ELSE next_attempt_at END,
               lease_fence=CASE WHEN $12 THEN lease_fence+1 ELSE lease_fence END,
               lease_expires_at=CASE WHEN $12 AND lease_owner IS NOT NULL
                 THEN LEAST(lease_expires_at,clock_timestamp()+make_interval(secs => $13))
                 ELSE lease_expires_at END
             WHERE organization_id=$1 AND project_id=$2 AND id=$3`,
              [
                actor.organizationId,
                actor.projectId,
                webhookId,
                input.displayName ?? null,
                endpoint?.href ?? null,
                input.eventKinds !== undefined,
                input.eventKinds ?? null,
                input.includeMessageContent ?? null,
                input.enabled ?? null,
                reshape,
                reenable,
                invalidateLease,
                WEBHOOK_RECONFIGURE_DRAIN_MS / 1000,
              ],
            );
            await dependencies.store.appendAudit(tx, actor, {
              action: "event_webhook.updated",
              resourceType: "event_webhook",
              resourceId: webhookId,
              detail: {
                changedFields: Object.keys(input)
                  .filter(
                    (key) =>
                      input[key as keyof UpdateEventWebhookInput] !== undefined,
                  )
                  .sort(),
                ...(endpoint ? { endpointOrigin: endpoint.origin } : {}),
                ...(input.enabled === undefined
                  ? {}
                  : { enabled: input.enabled }),
                ...(input.includeMessageContent === undefined
                  ? {}
                  : { includeMessageContent: input.includeMessageContent }),
              },
            });
            return selectEventWebhook(tx, actor, webhookId);
          },
        });
        c.header("idempotency-replayed", String(response.replayed));
        return c.json(response.body);
      },
    );
  });

  app.put(
    "/v1/projects/:projectId/event-webhooks/:webhookId/credential",
    async (c) => {
      const actor = assertProject(c);
      const webhookId = webhookIdParam(c);
      const cipher = requireCipher();
      const body = await readJsonObject(c.req.raw);
      const idem = idempotencyKey(c.req.raw);
      let signingSecret: string;
      let previousTtlSeconds: number;
      try {
        const input = parseRotateEventWebhookCredentialInput(body);
        signingSecret = input.signingSecret;
        previousTtlSeconds = input.previousCredentialTtlSeconds;
      } catch {
        throw new HttpApiError(
          "bad_request",
          "Request must contain a whsec_ signing secret and an optional previousCredentialTtlSeconds from 0 to 604800",
        );
      }
      return dependencies.store.transaction(
        actor,
        "project:admin",
        async (tx) => {
          const response = await dependencies.store.idempotent(tx, actor, {
            scope: `PUT:/event-webhooks/${webhookId}/credential`,
            key: idem,
            hash: requestHash(body),
            status: 200,
            execute: async () => {
              const current = await tx.query<{
                encryption_key_version: number;
              }>(
                `SELECT encryption_key_version FROM oao.event_webhooks
                WHERE organization_id=$1 AND project_id=$2 AND id=$3 FOR UPDATE`,
                [actor.organizationId, actor.projectId, webhookId],
              );
              const row = current.rows[0];
              if (!row)
                throw new HttpApiError("not_found", "Event webhook not found");
              const encrypted = cipher.encrypt(signingSecret, {
                organizationId: actor.organizationId,
                providerId: webhookId,
                providerType: "event_webhook",
                keyVersion: row.encryption_key_version + 1,
              });
              // The replaced key keeps signing during the rotation window so the
              // receiver can switch secrets without rejecting deliveries.
              await tx.query(
                `UPDATE oao.event_webhooks SET
                 previous_encrypted_signing_key=CASE WHEN $9>0 THEN encrypted_signing_key END,
                 previous_encryption_nonce=CASE WHEN $9>0 THEN encryption_nonce END,
                 previous_encryption_tag=CASE WHEN $9>0 THEN encryption_tag END,
                 previous_encryption_key_version=CASE WHEN $9>0 THEN encryption_key_version END,
                 previous_credential_expires_at=CASE WHEN $9>0
                   THEN clock_timestamp()+make_interval(secs => $9) END,
                 encrypted_signing_key=$4,encryption_nonce=$5,encryption_tag=$6,
                 encryption_key_version=$7,credential_fingerprint=$8,
                 consecutive_failures=0,next_attempt_at=clock_timestamp()
               WHERE organization_id=$1 AND project_id=$2 AND id=$3`,
                [
                  actor.organizationId,
                  actor.projectId,
                  webhookId,
                  encrypted.ciphertext,
                  encrypted.nonce,
                  encrypted.tag,
                  encrypted.keyVersion,
                  encrypted.fingerprint,
                  previousTtlSeconds,
                ],
              );
              await dependencies.store.appendAudit(tx, actor, {
                action: "event_webhook.credential_rotated",
                resourceType: "event_webhook",
                resourceId: webhookId,
                detail: {
                  credentialVersion: encrypted.keyVersion,
                  credentialFingerprint: encrypted.fingerprint.slice(0, 12),
                  previousCredentialTtlSeconds: previousTtlSeconds,
                },
              });
              return selectEventWebhook(tx, actor, webhookId);
            },
          });
          c.header("idempotency-replayed", String(response.replayed));
          return c.json(response.body);
        },
      );
    },
  );

  app.delete("/v1/projects/:projectId/event-webhooks/:webhookId", async (c) => {
    const actor = assertProject(c);
    const webhookId = webhookIdParam(c);
    const idem = idempotencyKey(c.req.raw);
    return dependencies.store.transaction(
      actor,
      "project:admin",
      async (tx) => {
        const response = await dependencies.store.idempotent(tx, actor, {
          scope: `DELETE:/event-webhooks/${webhookId}`,
          method: "DELETE",
          key: idem,
          hash: requestHash({ webhookId }),
          status: 200,
          execute: async () => {
            // Deleting the row erases the encrypted signing keys with it.
            const deleted = await tx.query(
              `DELETE FROM oao.event_webhooks
              WHERE organization_id=$1 AND project_id=$2 AND id=$3
              RETURNING left(credential_fingerprint,12) AS fingerprint,endpoint_url`,
              [actor.organizationId, actor.projectId, webhookId],
            );
            const row = deleted.rows[0] as
              { fingerprint: string; endpoint_url: string } | undefined;
            if (!row)
              throw new HttpApiError("not_found", "Event webhook not found");
            await dependencies.store.appendAudit(tx, actor, {
              action: "event_webhook.deleted",
              resourceType: "event_webhook",
              resourceId: webhookId,
              detail: {
                endpointOrigin: new URL(row.endpoint_url).origin,
                credentialFingerprint: row.fingerprint,
              },
            });
            return { id: webhookId, deleted: true };
          },
        });
        c.header("idempotency-replayed", String(response.replayed));
        return c.json(response.body);
      },
    );
  });
}

function registerStorageProviderRoutes(
  app: Hono<{ Variables: Variables }>,
  dependencies: ApiDependencies,
): void {
  const providerViewSql = `id,organization_id,provider_key AS key,
    display_name,provider_type,endpoint,region,bucket,object_prefix AS prefix,
    force_path_style,is_default AS "default",true AS credential_configured,
    left(credential_fingerprint,12) AS credential_fingerprint,
    encryption_key_version AS credential_version,created_by_principal_id,
    created_at,updated_at`;

  app.get("/v1/projects/:projectId/storage-providers", async (c) => {
    const actor = assertProject(c);
    return dependencies.store.transaction(actor, "agent:read", async (tx) => {
      const result = await tx.query(
        `SELECT ${providerViewSql} FROM oao.project_storage_providers
          WHERE organization_id=$1
          ORDER BY is_default DESC,created_at DESC,id DESC`,
        [actor.organizationId],
      );
      return c.json({
        data: rows(result),
        credentialEncryptionConfigured:
          dependencies.credentialCipher !== undefined,
      });
    });
  });

  app.post("/v1/projects/:projectId/storage-providers", async (c) => {
    const actor = assertProject(c);
    if (!dependencies.credentialCipher)
      throw new HttpApiError(
        "internal_error",
        "Provider credential encryption is not configured",
      );
    const body = await readJsonObject(c.req.raw);
    const idem = idempotencyKey(c.req.raw);
    let input: CreateProjectStorageProviderInput;
    try {
      input = parseCreateProjectStorageProviderInput(body);
    } catch {
      throw new HttpApiError(
        "bad_request",
        "Request must contain valid S3-compatible storage configuration and credentials",
      );
    }
    const providerId = randomUUID();
    const encrypted = dependencies.credentialCipher.encrypt(
      JSON.stringify({
        accessKeyId: input.accessKeyId,
        secretAccessKey: input.secretAccessKey,
        ...(input.sessionToken ? { sessionToken: input.sessionToken } : {}),
      }),
      {
        organizationId: actor.organizationId,
        providerId,
        providerType: "s3",
        keyVersion: 1,
      },
    );
    return dependencies.store.transaction(
      actor,
      "project:admin",
      async (tx) => {
        const response = await dependencies.store.idempotent(tx, actor, {
          scope: "POST:/storage-providers",
          key: idem,
          hash: requestHash(body),
          status: 201,
          execute: async () => {
            const existingDefault = await tx.query(
              `SELECT 1 FROM oao.project_storage_providers
                WHERE organization_id=$1 AND is_default`,
              [actor.organizationId],
            );
            const makeDefault = input.setDefault || !existingDefault.rowCount;
            if (makeDefault)
              await tx.query(
                `UPDATE oao.project_storage_providers SET is_default=false
                  WHERE organization_id=$1 AND is_default`,
                [actor.organizationId],
              );
            const result = await tx.query(
              `INSERT INTO oao.project_storage_providers (
                 organization_id,id,provider_key,display_name,provider_type,
                 endpoint,region,bucket,object_prefix,force_path_style,is_default,
                 encrypted_credential,encryption_nonce,encryption_tag,
                 encryption_key_version,credential_fingerprint,created_by_principal_id
               ) VALUES ($1,$2,$3,$4,'s3',$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
               RETURNING ${providerViewSql}`,
              [
                actor.organizationId,
                providerId,
                input.key,
                input.displayName,
                input.endpoint,
                input.region,
                input.bucket,
                input.prefix,
                input.forcePathStyle,
                makeDefault,
                encrypted.ciphertext,
                encrypted.nonce,
                encrypted.tag,
                encrypted.keyVersion,
                encrypted.fingerprint,
                actor.id,
              ],
            );
            await dependencies.store.appendAudit(tx, actor, {
              action: "storage_provider.created",
              resourceType: "storage_provider",
              resourceId: providerId,
              detail: {
                key: input.key,
                providerType: "s3",
                bucket: input.bucket,
                default: makeDefault,
                credentialFingerprint: encrypted.fingerprint.slice(0, 12),
              },
            });
            return publicValue(result.rows[0]) as Readonly<
              Record<string, unknown>
            >;
          },
        });
        c.header("idempotency-replayed", String(response.replayed));
        return c.json(response.body, 201);
      },
    );
  });

  app.put(
    "/v1/projects/:projectId/storage-providers/:providerId/credential",
    async (c) => {
      const actor = assertProject(c);
      if (!dependencies.credentialCipher)
        throw new HttpApiError(
          "internal_error",
          "Provider credential encryption is not configured",
        );
      const body = await readJsonObject(c.req.raw);
      const idem = idempotencyKey(c.req.raw);
      let credential: ReturnType<
        typeof parseRotateProjectStorageProviderCredentialInput
      >;
      try {
        credential = parseRotateProjectStorageProviderCredentialInput(body);
      } catch {
        throw new HttpApiError(
          "bad_request",
          "Request must contain valid S3-compatible credentials",
        );
      }
      return dependencies.store.transaction(
        actor,
        "project:admin",
        async (tx) => {
          const response = await dependencies.store.idempotent(tx, actor, {
            scope: `PUT:/storage-providers/${c.req.param("providerId")}/credential`,
            key: idem,
            hash: requestHash(body),
            status: 200,
            execute: async () => {
              const current = await tx.query<{
                encryption_key_version: number;
              }>(
                `SELECT encryption_key_version FROM oao.project_storage_providers
                  WHERE organization_id=$1 AND id=$2 FOR UPDATE`,
                [actor.organizationId, c.req.param("providerId")],
              );
              const provider = current.rows[0];
              if (!provider)
                throw new HttpApiError(
                  "not_found",
                  "Storage provider not found",
                );
              const encrypted = dependencies.credentialCipher!.encrypt(
                JSON.stringify(credential),
                {
                  organizationId: actor.organizationId,
                  providerId: c.req.param("providerId"),
                  providerType: "s3",
                  keyVersion: provider.encryption_key_version + 1,
                },
              );
              const result = await tx.query(
                `UPDATE oao.project_storage_providers
                    SET encrypted_credential=$3,encryption_nonce=$4,encryption_tag=$5,
                        encryption_key_version=$6,credential_fingerprint=$7
                  WHERE organization_id=$1 AND id=$2
                  RETURNING ${providerViewSql}`,
                [
                  actor.organizationId,
                  c.req.param("providerId"),
                  encrypted.ciphertext,
                  encrypted.nonce,
                  encrypted.tag,
                  encrypted.keyVersion,
                  encrypted.fingerprint,
                ],
              );
              await dependencies.store.appendAudit(tx, actor, {
                action: "storage_provider.credential_rotated",
                resourceType: "storage_provider",
                resourceId: c.req.param("providerId"),
                detail: {
                  credentialVersion: encrypted.keyVersion,
                  credentialFingerprint: encrypted.fingerprint.slice(0, 12),
                },
              });
              return publicValue(result.rows[0]) as Readonly<
                Record<string, unknown>
              >;
            },
          });
          c.header("idempotency-replayed", String(response.replayed));
          return c.json(response.body);
        },
      );
    },
  );

  app.put(
    "/v1/projects/:projectId/storage-providers/:providerId/default",
    async (c) => {
      const actor = assertProject(c);
      const body = await readJsonObject(c.req.raw);
      const idem = idempotencyKey(c.req.raw);
      if (Object.keys(body).length !== 0)
        throw new HttpApiError("bad_request", "Request body must be empty");
      return dependencies.store.transaction(
        actor,
        "project:admin",
        async (tx) => {
          const response = await dependencies.store.idempotent(tx, actor, {
            scope: `PUT:/storage-providers/${c.req.param("providerId")}/default`,
            key: idem,
            hash: requestHash(body),
            status: 200,
            execute: async () => {
              const exists = await tx.query(
                `SELECT 1 FROM oao.project_storage_providers
                  WHERE organization_id=$1 AND id=$2 FOR UPDATE`,
                [actor.organizationId, c.req.param("providerId")],
              );
              if (!exists.rowCount)
                throw new HttpApiError(
                  "not_found",
                  "Storage provider not found",
                );
              await tx.query(
                `UPDATE oao.project_storage_providers SET is_default=false
                  WHERE organization_id=$1 AND is_default`,
                [actor.organizationId],
              );
              const result = await tx.query(
                `UPDATE oao.project_storage_providers SET is_default=true
                  WHERE organization_id=$1 AND id=$2
                  RETURNING ${providerViewSql}`,
                [actor.organizationId, c.req.param("providerId")],
              );
              await dependencies.store.appendAudit(tx, actor, {
                action: "storage_provider.default_changed",
                resourceType: "storage_provider",
                resourceId: c.req.param("providerId"),
                detail: { default: true },
              });
              return publicValue(result.rows[0]) as Readonly<
                Record<string, unknown>
              >;
            },
          });
          c.header("idempotency-replayed", String(response.replayed));
          return c.json(response.body);
        },
      );
    },
  );

  app.get(
    "/v1/projects/:projectId/storage-providers/:providerId/objects",
    async (c) => {
      const actor = assertProject(c);
      const prefix = parseStorageObjectPrefix(c.req.query("prefix"));
      const cursor = c.req.query("cursor");
      if (cursor !== undefined && (cursor.length < 1 || cursor.length > 2_048))
        throw new HttpApiError("bad_request", "cursor is invalid");
      const rawLimit = c.req.query("limit");
      const limit = rawLimit === undefined ? undefined : Number(rawLimit);
      if (
        limit !== undefined &&
        (!Number.isSafeInteger(limit) || limit < 1 || limit > 1_000)
      )
        throw new HttpApiError(
          "bad_request",
          "limit must be an integer from 1 through 1000",
        );
      return dependencies.store.transaction(actor, "agent:read", async () => {
        if (!dependencies.runFileStorage)
          throw new HttpApiError(
            "conflict",
            "Project object storage is not configured",
          );
        const resolution = await dependencies.runFileStorage.resolve({
          tenant: actor,
          providerId: c.req.param("providerId"),
        });
        if (!resolution)
          throw new HttpApiError("not_found", "Storage provider not found");
        const listing = await resolution.store.list({
          tenant: actor,
          ...(prefix ? { prefix } : {}),
          ...(cursor ? { cursor } : {}),
          ...(limit === undefined ? {} : { limit }),
        });
        return c.json({
          providerId: resolution.providerId,
          prefix: listing.prefix,
          folders: listing.folders,
          objects: listing.objects,
          truncated: listing.truncated,
          ...(listing.cursor ? { cursor: listing.cursor } : {}),
        });
      });
    },
  );
}

function parseStorageObjectPrefix(value: string | undefined): string {
  if (value === undefined || value === "") return "";
  if (value.length > 1_024 || value.startsWith("/") || value.includes("\\"))
    throw new HttpApiError("bad_request", "prefix is not a safe folder path");
  const withoutSlash = value.endsWith("/") ? value.slice(0, -1) : value;
  const segments = withoutSlash.split("/");
  if (
    segments.some(
      (segment) =>
        !segment ||
        segment === "." ||
        segment === ".." ||
        [...segment].some((character) => {
          const codePoint = character.codePointAt(0) ?? 0;
          return codePoint < 32 || codePoint === 127;
        }),
    )
  )
    throw new HttpApiError("bad_request", "prefix is not a safe folder path");
  return `${withoutSlash}/`;
}

function registerModelPresetRoutes(
  app: Hono<{ Variables: Variables }>,
  dependencies: ApiDependencies,
): void {
  const catalog = dependencies.modelCatalog ?? EMPTY_MODEL_CATALOG;
  const deploymentPresets = new Map(
    catalog.deploymentPresets.map((preset) => [preset.key, preset.model]),
  );
  const activeModelPresetKeys =
    dependencies.activeModelPresetKeys ?? new Set(deploymentPresets.keys());

  const deploymentPresetViews = () =>
    [...activeModelPresetKeys].sort().map((key) => {
      const model = deploymentPresets.get(key);
      if (!model) throw new Error(`Deployment preset is unavailable: ${key}`);
      return {
        id: null,
        organizationId: null,
        projectId: null,
        key,
        displayName: key,
        origin: "deployment" as const,
        providerId: null,
        providerType: null,
        model,
        routing: {},
        settings: null,
        hosted: true,
        available: true,
        createdByPrincipalId: null,
        createdAt: null,
      };
    });

  const providerViewSql = `id,organization_id,provider_key AS key,
    display_name,provider_type,true AS credential_configured,
    left(credential_fingerprint,12) AS credential_fingerprint,
    encryption_key_version AS credential_version,
    created_by_principal_id,created_at,updated_at`;
  type ProviderCredentialRow = {
    readonly id: string;
    readonly provider_type: ModelProviderType;
    readonly encrypted_api_key: Buffer;
    readonly encryption_nonce: Buffer;
    readonly encryption_tag: Buffer;
    readonly encryption_key_version: number;
  };
  const providerApiKey = (
    actor: Principal,
    provider: ProviderCredentialRow,
  ): string | undefined => {
    if (
      !Buffer.isBuffer(provider.encrypted_api_key) ||
      !Buffer.isBuffer(provider.encryption_nonce) ||
      !Buffer.isBuffer(provider.encryption_tag)
    )
      return undefined;
    if (!dependencies.credentialCipher)
      throw new HttpApiError(
        "internal_error",
        "Provider credential encryption is not configured",
      );
    return decryptProviderCredential(() =>
      dependencies.credentialCipher!.decrypt(
        {
          ciphertext: provider.encrypted_api_key,
          nonce: provider.encryption_nonce,
          tag: provider.encryption_tag,
          keyVersion: provider.encryption_key_version,
        },
        {
          organizationId: actor.organizationId,
          providerId: provider.id,
          providerType: provider.provider_type,
        },
      ),
    );
  };

  app.get("/v1/projects/:projectId/model-providers", async (c) => {
    const actor = assertProject(c);
    const limit = parseLimit(c.req.query("limit"));
    const cursor = decodeListCursor(c.req.query("cursor"));
    return dependencies.store.transaction(actor, "agent:read", async (tx) => {
      const condition = dependencies.store.cursorCondition(
        cursor,
        "p.created_at",
        3,
        "p.id",
      );
      const result = await tx.query(
        `SELECT ${providerViewSql}
         FROM oao.project_model_providers
         WHERE organization_id=$1 AND archived_at IS NULL${condition.sql}
         ORDER BY created_at DESC,id DESC LIMIT $${2 + condition.values.length}`,
        [actor.organizationId, ...condition.values, limit + 1],
      );
      return c.json(pagination(rows(result), limit, "createdAt"));
    });
  });

  app.post("/v1/projects/:projectId/model-providers", async (c) => {
    const actor = assertProject(c);
    if (!dependencies.credentialCipher)
      throw new HttpApiError(
        "internal_error",
        "Provider credential encryption is not configured",
      );
    const body = await readJsonObject(c.req.raw);
    const idem = idempotencyKey(c.req.raw);
    let input: CreateProjectModelProviderInput;
    try {
      input = parseCreateProjectModelProviderInput(body);
    } catch {
      throw new HttpApiError(
        "bad_request",
        "Request must contain a key, display name, supported provider type, and API key",
      );
    }
    const providerId = randomUUID();
    const encrypted = dependencies.credentialCipher.encrypt(input.apiKey, {
      organizationId: actor.organizationId,
      providerId,
      providerType: input.providerType,
      keyVersion: 1,
    });
    return dependencies.store.transaction(
      actor,
      "project:admin",
      async (tx) => {
        const response = await dependencies.store.idempotent(tx, actor, {
          scope: "POST:/model-providers",
          key: idem,
          hash: requestHash(body),
          status: 201,
          execute: async () => {
            const result = await tx.query(
              `INSERT INTO oao.project_model_providers
                 (organization_id,id,provider_key,display_name,provider_type,
                  encrypted_api_key,encryption_nonce,encryption_tag,encryption_key_version,
                  credential_fingerprint,created_by_principal_id)
               VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
               RETURNING ${providerViewSql}`,
              [
                actor.organizationId,
                providerId,
                input.key,
                input.displayName,
                input.providerType,
                encrypted.ciphertext,
                encrypted.nonce,
                encrypted.tag,
                encrypted.keyVersion,
                encrypted.fingerprint,
                actor.id,
              ],
            );
            await dependencies.store.appendAudit(tx, actor, {
              action: "model_provider.created",
              resourceType: "model_provider",
              resourceId: providerId,
              detail: {
                key: input.key,
                providerType: input.providerType,
                credentialFingerprint: encrypted.fingerprint.slice(0, 12),
              },
            });
            return publicValue(result.rows[0]) as Readonly<
              Record<string, unknown>
            >;
          },
        });
        c.header("idempotency-replayed", String(response.replayed));
        return c.json(response.body, 201);
      },
    );
  });

  app.put(
    "/v1/projects/:projectId/model-providers/:providerId/credential",
    async (c) => {
      const actor = assertProject(c);
      if (!dependencies.credentialCipher)
        throw new HttpApiError(
          "internal_error",
          "Provider credential encryption is not configured",
        );
      const body = await readJsonObject(c.req.raw);
      const idem = idempotencyKey(c.req.raw);
      let apiKey: string;
      try {
        apiKey = parseRotateProjectModelProviderCredentialInput(body).apiKey;
      } catch {
        throw new HttpApiError(
          "bad_request",
          "Request must contain an API key",
        );
      }
      return dependencies.store.transaction(
        actor,
        "project:admin",
        async (tx) => {
          const response = await dependencies.store.idempotent(tx, actor, {
            scope: `PUT:/model-providers/${c.req.param("providerId")}/credential`,
            key: idem,
            hash: requestHash(body),
            status: 200,
            execute: async () => {
              const current = await tx.query<{
                provider_type: ModelProviderType;
                encryption_key_version: number;
              }>(
                `SELECT provider_type,encryption_key_version
                 FROM oao.project_model_providers
                 WHERE organization_id=$1 AND id=$2
                   AND archived_at IS NULL
                 FOR UPDATE`,
                [actor.organizationId, c.req.param("providerId")],
              );
              const provider = current.rows[0];
              if (!provider)
                throw new HttpApiError("not_found", "Model provider not found");
              const encrypted = dependencies.credentialCipher!.encrypt(apiKey, {
                organizationId: actor.organizationId,
                providerId: c.req.param("providerId"),
                providerType: provider.provider_type,
                keyVersion: provider.encryption_key_version + 1,
              });
              const result = await tx.query(
                `UPDATE oao.project_model_providers
                 SET encrypted_api_key=$3,encryption_nonce=$4,encryption_tag=$5,
                     encryption_key_version=$6,credential_fingerprint=$7
                 WHERE organization_id=$1 AND id=$2
                 RETURNING ${providerViewSql}`,
                [
                  actor.organizationId,
                  c.req.param("providerId"),
                  encrypted.ciphertext,
                  encrypted.nonce,
                  encrypted.tag,
                  encrypted.keyVersion,
                  encrypted.fingerprint,
                ],
              );
              await dependencies.store.appendAudit(tx, actor, {
                action: "model_provider.credential_rotated",
                resourceType: "model_provider",
                resourceId: c.req.param("providerId"),
                detail: {
                  providerType: provider.provider_type,
                  credentialVersion: encrypted.keyVersion,
                  credentialFingerprint: encrypted.fingerprint.slice(0, 12),
                },
              });
              return publicValue(result.rows[0]) as Readonly<
                Record<string, unknown>
              >;
            },
          });
          c.header("idempotency-replayed", String(response.replayed));
          return c.json(response.body);
        },
      );
    },
  );

  app.delete(
    "/v1/projects/:projectId/model-providers/:providerId",
    async (c) => {
      const actor = assertProject(c);
      const providerId = c.req.param("providerId");
      const idem = idempotencyKey(c.req.raw);
      return dependencies.store.transaction(
        actor,
        "project:admin",
        async (tx) => {
          const response = await dependencies.store.idempotent(tx, actor, {
            scope: `DELETE:/model-providers/${providerId}`,
            method: "DELETE",
            key: idem,
            hash: requestHash({ providerId }),
            status: 200,
            execute: async () => {
              const current = await tx.query<{
                provider_type: ModelProviderType;
                encryption_key_version: number;
                live_presets: number;
              }>(
                `SELECT c.provider_type,c.encryption_key_version,
                      (SELECT count(*)::int FROM oao.project_model_presets p
                        WHERE p.organization_id=c.organization_id
                          AND p.provider_id=c.id AND p.archived_at IS NULL) AS live_presets
               FROM oao.project_model_providers c
               WHERE c.organization_id=$1 AND c.id=$2
                 AND c.archived_at IS NULL
               FOR UPDATE`,
                [actor.organizationId, providerId],
              );
              const provider = current.rows[0];
              if (!provider)
                throw new HttpApiError("not_found", "Model provider not found");
              if (provider.live_presets > 0)
                throw new HttpApiError(
                  "conflict",
                  `${provider.live_presets} model ${provider.live_presets === 1 ? "preset still routes" : "presets still route"} through this connection. Archive ${provider.live_presets === 1 ? "it" : "them"} first.`,
                );
              // The row keeps its identity for archived presets that pinned it,
              // but the credential is wiped so the key can never be used again.
              await tx.query(
                `UPDATE oao.project_model_providers
               SET archived_at=clock_timestamp(),
                   encrypted_api_key=decode('00','hex'),
                   encryption_nonce=decode(repeat('00',12),'hex'),
                   encryption_tag=decode(repeat('00',16),'hex'),
                   encryption_key_version=$3,
                   credential_fingerprint=repeat('0',64)
               WHERE organization_id=$1 AND id=$2`,
                [
                  actor.organizationId,
                  providerId,
                  provider.encryption_key_version + 1,
                ],
              );
              await dependencies.store.appendAudit(tx, actor, {
                action: "model_provider.removed",
                resourceType: "model_provider",
                resourceId: providerId,
                detail: { providerType: provider.provider_type },
              });
              return { id: providerId, removed: true };
            },
          });
          c.header("idempotency-replayed", String(response.replayed));
          return c.json(response.body);
        },
      );
    },
  );

  app.delete("/v1/projects/:projectId/model-presets/:presetId", async (c) => {
    const actor = assertProject(c);
    const presetId = c.req.param("presetId");
    const idem = idempotencyKey(c.req.raw);
    return dependencies.store.transaction(
      actor,
      "project:admin",
      async (tx) => {
        const response = await dependencies.store.idempotent(tx, actor, {
          scope: `DELETE:/model-presets/${presetId}`,
          method: "DELETE",
          key: idem,
          hash: requestHash({ presetId }),
          status: 200,
          execute: async () => {
            // Archiving only: agent versions pin the key, so the row and its
            // meaning survive for sessions that already run on it.
            const result = await tx.query<{ preset_key: string }>(
              `UPDATE oao.project_model_presets SET archived_at=clock_timestamp()
               WHERE organization_id=$1 AND project_id=$2 AND id=$3 AND archived_at IS NULL
               RETURNING preset_key`,
              [actor.organizationId, actor.projectId, presetId],
            );
            const preset = result.rows[0];
            if (!preset)
              throw new HttpApiError("not_found", "Model preset not found");
            await dependencies.store.appendAudit(tx, actor, {
              action: "model_preset.archived",
              resourceType: "model_preset",
              resourceId: presetId,
              detail: { key: preset.preset_key },
            });
            return { id: presetId, key: preset.preset_key, archived: true };
          },
        });
        c.header("idempotency-replayed", String(response.replayed));
        return c.json(response.body);
      },
    );
  });

  app.get("/v1/projects/:projectId/model-catalog", async (c) => {
    const actor = assertProject(c);
    const limit = parseLimit(c.req.query("limit"));
    const search = (c.req.query("search") ?? "").trim().toLowerCase();
    const providerId = requiredString(c.req.query("providerId"), "providerId");
    return dependencies.store.transaction(actor, "agent:read", async (tx) => {
      const providerResult = await tx.query<ProviderCredentialRow>(
        `SELECT id,provider_type,encrypted_api_key,encryption_nonce,
                encryption_tag,encryption_key_version
         FROM oao.project_model_providers
         WHERE organization_id=$1 AND id=$2
           AND archived_at IS NULL`,
        [actor.organizationId, providerId],
      );
      const provider = providerResult.rows[0];
      if (!provider)
        throw new HttpApiError("not_found", "Model provider not found");
      const providerType = provider.provider_type;
      // Bedrock's catalog is static; don't decrypt a key it never uses.
      const apiKey =
        providerType === "bedrock"
          ? undefined
          : providerApiKey(actor, provider);
      const entries = (
        await catalog.listCatalog({
          providerType,
          ...(apiKey ? { apiKey } : {}),
          search,
          limit,
        })
      ).filter(
        (entry) =>
          !search ||
          entry.catalogId.toLowerCase().includes(search) ||
          entry.name.toLowerCase().includes(search),
      );
      return c.json({
        data: entries.slice(0, limit),
        pageInfo: { hasMore: entries.length > limit, nextCursor: null },
        providerId,
        providerType,
      });
    });
  });

  app.get("/v1/projects/:projectId/model-presets", async (c) => {
    const actor = assertProject(c);
    const limit = parseLimit(c.req.query("limit"));
    const cursor = decodeListCursor(c.req.query("cursor"));
    return dependencies.store.transaction(actor, "agent:read", async (tx) => {
      const condition = dependencies.store.cursorCondition(
        cursor,
        "created_at",
        3,
      );
      const result = await tx.query(
        `SELECT p.id,p.organization_id,p.project_id,p.preset_key AS key,p.display_name,
                'project'::text AS origin,p.provider_id,c.provider_type,p.model,p.routing,p.settings,
                true AS hosted,
                (c.id IS NOT NULL AND c.archived_at IS NULL AND $3::boolean) AS available,
                p.created_by_principal_id,p.created_at
         FROM oao.project_model_presets p
         LEFT JOIN oao.project_model_providers c
           ON c.organization_id=p.organization_id
          AND c.id=p.provider_id
         WHERE p.organization_id=$1 AND p.project_id=$2 AND p.archived_at IS NULL${condition.sql}
         ORDER BY p.created_at DESC,p.id DESC LIMIT $${4 + condition.values.length}`,
        [
          actor.organizationId,
          actor.projectId,
          dependencies.credentialCipher !== undefined,
          ...condition.values,
          limit + 1,
        ],
      );
      const presetIds = result.rows.map(
        (row) => (row as { readonly id: string }).id,
      );
      const prices = await currentModelPresetPrices(tx, actor, presetIds);
      const limits = await currentModelPresetLimits(tx, actor, presetIds);
      const project = (rows(result) as Readonly<Record<string, unknown>>[]).map(
        (preset) => {
          const providerType = preset.providerType as ModelProviderType | null;
          const model = String(preset.model);
          const settings =
            (preset.settings as ModelGenerationSettings | null) ?? null;
          return {
            ...preset,
            price: prices.get(String(preset.id)) ?? null,
            limits: limits.get(String(preset.id)) ?? null,
            promptCacheTtls: providerType
              ? [
                  ...(catalog.promptCacheTtls?.(
                    providerType,
                    model,
                    settings,
                  ) ?? []),
                ]
              : [],
          };
        },
      );
      const page = pagination(project, limit, "createdAt");
      const projectKeys = new Set(await listProjectModelPresetKeys(tx, actor));
      return c.json({
        ...page,
        data: cursor
          ? page.data
          : [
              ...deploymentPresetViews().filter(
                (preset) => !projectKeys.has(preset.key),
              ),
              ...page.data,
            ],
        credentialEncryptionConfigured:
          dependencies.credentialCipher !== undefined,
      });
    });
  });

  app.post("/v1/projects/:projectId/model-presets", async (c) => {
    const actor = assertProject(c);
    const body = await readJsonObject(c.req.raw);
    const idem = idempotencyKey(c.req.raw);
    let input: CreateModelPresetInput;
    try {
      input = parseCreateModelPresetInput(body);
    } catch {
      throw new HttpApiError(
        "bad_request",
        "Request must contain a versioned key, display name, approved model, supported model settings, a complete price if one is given, and limits within range if given",
      );
    }
    if (activeModelPresetKeys.has(input.key))
      throw new HttpApiError(
        "conflict",
        "Model preset key is already used by a deployment preset",
      );
    if (!dependencies.credentialCipher)
      throw new HttpApiError(
        "internal_error",
        "Provider credential encryption is not configured",
      );
    return dependencies.store.transaction(
      actor,
      "project:admin",
      async (tx) => {
        const response = await dependencies.store.idempotent(tx, actor, {
          scope: "POST:/model-presets",
          key: idem,
          hash: requestHash(body),
          status: 201,
          execute: async () => {
            const presetId = randomUUID();
            const providerResult = await tx.query<ProviderCredentialRow>(
              `SELECT id,provider_type,encrypted_api_key,encryption_nonce,
                      encryption_tag,encryption_key_version
               FROM oao.project_model_providers
               WHERE organization_id=$1 AND id=$2
                 AND archived_at IS NULL
               FOR SHARE`,
              [actor.organizationId, input.providerId],
            );
            const provider = providerResult.rows[0];
            if (!provider)
              throw new HttpApiError("not_found", "Model provider not found");
            const providerType = provider.provider_type;
            const apiKey = providerApiKey(actor, provider);
            const directCatalogEntry =
              providerType === "openai" ||
              providerType === "anthropic" ||
              providerType === "xai"
                ? (
                    await catalog.listCatalog({
                      providerType,
                      ...(apiKey ? { apiKey } : {}),
                      search: input.model,
                    })
                  ).find((entry) => entry.model === input.model)
                : undefined;
            const approved =
              providerType === "openai" ||
              providerType === "anthropic" ||
              providerType === "xai"
                ? directCatalogEntry !== undefined
                : await catalog.isApprovedModel(input.model, providerType, {
                    ...(apiKey ? { apiKey } : {}),
                  });
            if (!approved)
              throw new HttpApiError(
                "bad_request",
                "model is not present in the provider catalog",
              );
            if (directCatalogEntry?.runtimeSupported === false)
              throw new HttpApiError(
                "bad_request",
                "Selected model requires verified runtime metadata before creating a preset",
              );
            if (
              !isOpenRouterProviderType(providerType) &&
              Object.keys(input.routing).length > 0
            )
              throw new HttpApiError(
                "bad_request",
                "Direct provider model presets do not support OpenRouter routing policy",
              );
            if (
              isOpenRouterProviderType(providerType) &&
              input.settings !== null
            ) {
              if (!("apiFormat" in input.settings))
                throw new HttpApiError(
                  "bad_request",
                  "OpenRouter model presets do not support direct generation settings",
                );
              if (!input.model.startsWith(`${providerType}/@preset/`))
                throw new HttpApiError(
                  "bad_request",
                  "OpenRouter API format settings are only supported on saved @preset models",
                );
            }
            const settings =
              providerType === "openai"
                ? (input.settings ?? DEFAULT_OPENAI_MODEL_GENERATION_SETTINGS)
                : providerType === "anthropic"
                  ? (input.settings ??
                    DEFAULT_ANTHROPIC_MODEL_GENERATION_SETTINGS)
                  : providerType === "xai" &&
                      (directCatalogEntry?.effortLevels?.length ?? 0) > 0
                    ? (input.settings ?? DEFAULT_XAI_MODEL_GENERATION_SETTINGS)
                    : input.settings;
            if (
              providerType === "openai" &&
              (settings === null || !("mode" in settings))
            )
              throw new HttpApiError(
                "bad_request",
                "OpenAI model presets require OpenAI generation settings",
              );
            if (
              providerType === "openai" &&
              settings !== null &&
              "mode" in settings &&
              settings.effort === "none" &&
              directCatalogEntry?.thinkingCanBeDisabled === false
            )
              throw new HttpApiError(
                "bad_request",
                "Selected OpenAI model requires reasoning effort low or higher",
              );
            if (
              providerType === "anthropic" &&
              (settings === null || !("thinking" in settings))
            )
              throw new HttpApiError(
                "bad_request",
                "Anthropic model presets require Anthropic generation settings",
              );
            if (providerType === "bedrock" && settings !== null)
              throw new HttpApiError(
                "bad_request",
                "Bedrock model presets do not support direct generation settings",
              );
            if (providerType === "xai" && settings !== null) {
              if (
                "thinking" in settings ||
                "mode" in settings ||
                "apiFormat" in settings
              )
                throw new HttpApiError(
                  "bad_request",
                  "xAI model presets require xAI generation settings",
                );
              if ((directCatalogEntry?.effortLevels?.length ?? 0) === 0)
                throw new HttpApiError(
                  "bad_request",
                  "Selected xAI model does not support reasoning effort settings",
                );
              if (!directCatalogEntry?.effortLevels?.includes(settings.effort))
                throw new HttpApiError(
                  "bad_request",
                  "Selected xAI model does not support this reasoning effort",
                );
            }
            if (
              providerType === "anthropic" &&
              settings !== null &&
              "thinking" in settings
            ) {
              if (
                settings.thinking === "adaptive" &&
                directCatalogEntry?.adaptiveThinking === false
              )
                throw new HttpApiError(
                  "bad_request",
                  "Selected Anthropic model does not support adaptive thinking",
                );
              if (
                settings.thinking === "disabled" &&
                directCatalogEntry?.thinkingCanBeDisabled === false
              )
                throw new HttpApiError(
                  "bad_request",
                  "Selected Anthropic model requires thinking",
                );
              if (
                directCatalogEntry?.maxOutputTokens !== null &&
                directCatalogEntry?.maxOutputTokens !== undefined &&
                settings.maxTokens > directCatalogEntry.maxOutputTokens
              )
                throw new HttpApiError(
                  "bad_request",
                  "Anthropic max tokens exceeds the selected model limit",
                );
              if (
                (directCatalogEntry?.effortLevels?.length ?? 0) > 0 &&
                !directCatalogEntry?.effortLevels?.includes(settings.effort)
              )
                throw new HttpApiError(
                  "bad_request",
                  "Selected Anthropic model does not support this effort level",
                );
              if (
                /^claude-opus-5(?:-|$)/u.test(
                  directCatalogEntry?.catalogId ?? "",
                ) &&
                settings.thinking === "disabled" &&
                (settings.effort === "xhigh" || settings.effort === "max")
              )
                throw new HttpApiError(
                  "bad_request",
                  "Claude Opus 5 cannot disable thinking at xhigh or max effort",
                );
            }
            const supportedTtls = [
              ...(catalog.promptCacheTtls?.(
                providerType,
                input.model,
                settings,
              ) ?? []),
            ];
            if (
              input.limits?.promptCacheTtl != null &&
              !supportedTtls.includes(input.limits.promptCacheTtl)
            )
              throw new HttpApiError(
                "bad_request",
                `Selected model does not support prompt cache lifetime ${input.limits.promptCacheTtl}`,
              );
            assertPublicPayload({
              key: input.key,
              displayName: input.displayName,
              providerId: input.providerId,
              model: input.model,
              routing: input.routing,
              settings,
            } as Readonly<Record<string, PublicValue>>);
            const existing = await tx.query(
              `SELECT 1 FROM oao.project_model_presets
               WHERE organization_id=$1 AND project_id=$2 AND preset_key=$3`,
              [actor.organizationId, actor.projectId, input.key],
            );
            if (existing.rowCount)
              throw new HttpApiError(
                "conflict",
                "Model preset key already exists in this project",
              );
            const result = await tx.query(
              `INSERT INTO oao.project_model_presets
                 (organization_id,project_id,id,preset_key,display_name,provider_id,model,routing,settings,created_by_principal_id)
               VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
               RETURNING id,organization_id,project_id,preset_key AS key,display_name,
                         'project'::text AS origin,provider_id,$11::text AS provider_type,
                         model,routing,settings,true AS hosted,true AS available,
                         created_by_principal_id,created_at`,
              [
                actor.organizationId,
                actor.projectId,
                presetId,
                input.key,
                input.displayName,
                input.providerId,
                input.model,
                input.routing,
                settings,
                actor.id,
                providerType,
              ],
            );
            const preset = publicValue(result.rows[0]) as Readonly<
              Record<string, unknown>
            >;
            const price = input.price
              ? await insertModelPresetPrice(tx, {
                  tenant: actor,
                  presetId,
                  rates: input.price,
                  createdByPrincipalId: actor.id,
                })
              : null;
            // A preset without limits keeps no row, so it behaves as before.
            const limits =
              input.limits &&
              (input.limits.contextWindow !== null ||
                input.limits.maxOutputTokens !== null ||
                input.limits.maxPromptCachePrefixChars !== null ||
                input.limits.promptCacheTtl !== null)
                ? await insertModelPresetLimits(tx, {
                    tenant: actor,
                    presetId,
                    limits: input.limits,
                    createdByPrincipalId: actor.id,
                  })
                : null;
            await dependencies.store.appendAudit(tx, actor, {
              action: "model_preset.created",
              resourceType: "model_preset",
              resourceId: presetId,
              detail: { key: input.key, model: input.model },
            });
            return {
              ...preset,
              price,
              limits,
              promptCacheTtls: supportedTtls,
            };
          },
        });
        c.header("idempotency-replayed", String(response.replayed));
        return c.json(response.body, 201);
      },
    );
  });

  app.get(
    "/v1/projects/:projectId/model-presets/:presetId/prices",
    async (c) => {
      const actor = assertProject(c);
      const presetId = c.req.param("presetId");
      const limit = parseLimit(c.req.query("limit"));
      const cursor = decodeListCursor(c.req.query("cursor"));
      return dependencies.store.transaction(actor, "agent:read", async (tx) => {
        const preset = await tx.query(
          `SELECT 1 FROM oao.project_model_presets
          WHERE organization_id=$1 AND project_id=$2 AND id=$3`,
          [actor.organizationId, actor.projectId, presetId],
        );
        if (!preset.rowCount)
          throw new HttpApiError("not_found", "Model preset not found");
        const condition = dependencies.store.cursorCondition(
          cursor,
          "valid_from",
          4,
        );
        const result = await tx.query<ModelPresetPriceRow>(
          `SELECT ${MODEL_PRESET_PRICE_COLUMNS} FROM oao.model_preset_prices
          WHERE organization_id=$1 AND project_id=$2 AND preset_id=$3${condition.sql}
          ORDER BY valid_from DESC,id DESC LIMIT $${4 + condition.values.length}`,
          [
            actor.organizationId,
            actor.projectId,
            presetId,
            ...condition.values,
            limit + 1,
          ],
        );
        return c.json(
          pagination(result.rows.map(modelPresetPriceView), limit, "validFrom"),
        );
      });
    },
  );

  app.post(
    "/v1/projects/:projectId/model-presets/:presetId/prices",
    async (c) => {
      const actor = assertProject(c);
      const presetId = c.req.param("presetId");
      const body = await readJsonObject(c.req.raw);
      const idem = idempotencyKey(c.req.raw);
      let input: SetModelPresetPriceInput;
      try {
        input = parseSetModelPresetPriceInput(body);
      } catch {
        throw new HttpApiError(
          "bad_request",
          "Request must contain the input, cached input, cache write, and output prices per one million tokens in USD",
        );
      }
      return dependencies.store.transaction(
        actor,
        "project:admin",
        async (tx) => {
          const response = await dependencies.store.idempotent(tx, actor, {
            scope: `POST:/model-presets/${presetId}/prices`,
            key: idem,
            hash: requestHash(body),
            status: 201,
            execute: async () => {
              // A price only ever applies from now on: calls already made keep
              // the rates recorded with them, so an earlier start changes nothing.
              if (
                input.validFrom !== undefined &&
                Date.parse(input.validFrom) < Date.now() - PRICE_START_LEEWAY_MS
              )
                throw new HttpApiError(
                  "bad_request",
                  "A price cannot start in the past. Past runs keep the cost they were given.",
                );
              const preset = await tx.query<{ preset_key: string }>(
                `SELECT preset_key FROM oao.project_model_presets
                  WHERE organization_id=$1 AND project_id=$2 AND id=$3`,
                [actor.organizationId, actor.projectId, presetId],
              );
              const key = preset.rows[0]?.preset_key;
              if (key === undefined)
                throw new HttpApiError("not_found", "Model preset not found");
              const { validFrom, ...rates } = input;
              const price = await insertModelPresetPrice(tx, {
                tenant: actor,
                presetId,
                rates,
                // A start a moment ago means now, so a call already running
                // keeps its price and this price outranks the ones before it.
                validFrom:
                  validFrom !== undefined && Date.parse(validFrom) > Date.now()
                    ? validFrom
                    : undefined,
                createdByPrincipalId: actor.id,
              });
              await dependencies.store.appendAudit(tx, actor, {
                action: "model_preset.price_set",
                resourceType: "model_preset",
                resourceId: presetId,
                detail: { key, validFrom: price.validFrom },
              });
              return price;
            },
          });
          c.header("idempotency-replayed", String(response.replayed));
          return c.json(response.body, 201);
        },
      );
    },
  );

  app.get(
    "/v1/projects/:projectId/model-presets/:presetId/limits",
    async (c) => {
      const actor = assertProject(c);
      const presetId = c.req.param("presetId");
      const limit = parseLimit(c.req.query("limit"));
      const cursor = decodeListCursor(c.req.query("cursor"));
      return dependencies.store.transaction(actor, "agent:read", async (tx) => {
        const preset = await tx.query(
          `SELECT 1 FROM oao.project_model_presets
          WHERE organization_id=$1 AND project_id=$2 AND id=$3`,
          [actor.organizationId, actor.projectId, presetId],
        );
        if (!preset.rowCount)
          throw new HttpApiError("not_found", "Model preset not found");
        const condition = dependencies.store.cursorCondition(
          cursor,
          "created_at",
          4,
        );
        const result = await tx.query<ModelPresetLimitsRow>(
          `SELECT ${MODEL_PRESET_LIMITS_COLUMNS} FROM oao.model_preset_limits
          WHERE organization_id=$1 AND project_id=$2 AND preset_id=$3${condition.sql}
          ORDER BY created_at DESC,id DESC LIMIT $${4 + condition.values.length}`,
          [
            actor.organizationId,
            actor.projectId,
            presetId,
            ...condition.values,
            limit + 1,
          ],
        );
        return c.json(
          pagination(
            result.rows.map(modelPresetLimitsView),
            limit,
            "createdAt",
          ),
        );
      });
    },
  );

  app.post(
    "/v1/projects/:projectId/model-presets/:presetId/limits",
    async (c) => {
      const actor = assertProject(c);
      const presetId = c.req.param("presetId");
      const body = await readJsonObject(c.req.raw);
      const idem = idempotencyKey(c.req.raw);
      let input: SetModelPresetLimitsInput;
      try {
        input = parseSetModelPresetLimitsInput(body);
      } catch {
        throw new HttpApiError(
          "bad_request",
          "contextWindow must be null or an integer from 1024 to 10000000, maxOutputTokens null or an integer from 1 to 1000000, maxPromptCachePrefixChars null or an integer from 1 to 2000000, promptCacheTtl null or one of 1h, 12h, 24h, and maxOutputTokens not larger than contextWindow",
        );
      }
      return dependencies.store.transaction(
        actor,
        "project:admin",
        async (tx) => {
          const response = await dependencies.store.idempotent(tx, actor, {
            scope: `POST:/model-presets/${presetId}/limits`,
            key: idem,
            hash: requestHash(body),
            status: 201,
            execute: async () => {
              const preset = await tx.query<{
                preset_key: string;
                model: string;
                settings: ModelGenerationSettings | null;
                provider_type: ModelProviderType | null;
              }>(
                `SELECT p.preset_key,p.model,p.settings,c.provider_type
                   FROM oao.project_model_presets p
                   LEFT JOIN oao.project_model_providers c
                     ON c.organization_id=p.organization_id
                    AND c.id=p.provider_id
                  WHERE p.organization_id=$1 AND p.project_id=$2 AND p.id=$3
                    AND p.archived_at IS NULL`,
                [actor.organizationId, actor.projectId, presetId],
              );
              const presetRow = preset.rows[0];
              if (!presetRow)
                throw new HttpApiError("not_found", "Model preset not found");
              if (input.promptCacheTtl !== null) {
                const supportedTtls = presetRow.provider_type
                  ? (catalog.promptCacheTtls?.(
                      presetRow.provider_type,
                      presetRow.model,
                      presetRow.settings,
                    ) ?? [])
                  : [];
                if (!supportedTtls.includes(input.promptCacheTtl))
                  throw new HttpApiError(
                    "bad_request",
                    `Selected model does not support prompt cache lifetime ${input.promptCacheTtl}`,
                  );
              }
              const limits = await insertModelPresetLimits(tx, {
                tenant: actor,
                presetId,
                limits: input,
                createdByPrincipalId: actor.id,
              });
              await dependencies.store.appendAudit(tx, actor, {
                action: "model_preset.limits_set",
                resourceType: "model_preset",
                resourceId: presetId,
                detail: {
                  key: presetRow.preset_key,
                  contextWindow: limits.contextWindow,
                  maxOutputTokens: limits.maxOutputTokens,
                  maxPromptCachePrefixChars: limits.maxPromptCachePrefixChars,
                  promptCacheTtl: limits.promptCacheTtl,
                },
              });
              return limits;
            },
          });
          c.header("idempotency-replayed", String(response.replayed));
          return c.json(response.body, 201);
        },
      );
    },
  );
}

function registerSkillRoutes(
  app: Hono<{ Variables: Variables }>,
  dependencies: ApiDependencies,
): void {
  const versionSelect = `
    SELECT v.id,v.organization_id,v.project_id,v.skill_id,v.version,
           v.skill_name AS name,v.description,v.instructions,v.license,
           v.compatibility,v.metadata,v.allowed_tools,
           encode(v.content_hash,'hex') AS content_hash,v.total_bytes,
           lifecycle.status,v.created_by_principal_id,v.created_at,
           COALESCE((
             SELECT jsonb_agg(jsonb_build_object(
               'path',f.file_path,'content_type',f.content_type,
               'size_bytes',f.size_bytes,
               'sha256',encode(f.content_sha256,'hex')
             ) ORDER BY f.file_path)
             FROM oao.skill_version_files f
             WHERE f.organization_id=v.organization_id
               AND f.project_id=v.project_id
               AND f.skill_version_id=v.id
           ),'[]'::jsonb) AS files
    FROM oao.skill_versions v
    JOIN oao.skill_version_lifecycle lifecycle
      ON lifecycle.organization_id=v.organization_id
     AND lifecycle.project_id=v.project_id
     AND lifecycle.skill_version_id=v.id`;

  app.get("/v1/projects/:projectId/skill-drafts", async (c) => {
    const actor = assertProject(c);
    return dependencies.store.transaction(actor, "skill:read", async (tx) => {
      const result = await tx.query<{ id: string }>(
        `SELECT id FROM oao.skill_package_drafts
          WHERE organization_id=$1 AND project_id=$2 AND status='editing'
          ORDER BY updated_at DESC,id DESC LIMIT 100`,
        [actor.organizationId, actor.projectId],
      );
      const drafts = [];
      for (const row of result.rows)
        drafts.push(await readSkillDraft(tx, actor, row.id));
      return c.json({ data: drafts });
    });
  });

  app.post("/v1/projects/:projectId/skill-drafts", async (c) => {
    const actor = assertProject(c);
    const body = await readJsonObject(c.req.raw);
    const idem = idempotencyKey(c.req.raw);
    const requestedSkillId = optionalUuid(body.skillId, "skillId");
    const requestedSourceVersionId = optionalUuid(
      body.sourceSkillVersionId,
      "sourceSkillVersionId",
    );
    if (requestedSourceVersionId && !requestedSkillId)
      throw new HttpApiError(
        "bad_request",
        "sourceSkillVersionId requires skillId",
      );
    return dependencies.store.transaction(actor, "skill:write", async (tx) => {
      const response = await dependencies.store.idempotent(tx, actor, {
        scope: "POST:/skill-drafts",
        key: idem,
        hash: requestHash(body),
        status: 201,
        execute: async () => {
          let source:
            | Readonly<{
                skill_id: string;
                version_id: string;
                skill_key: string;
                display_name: string;
                skill_name: string;
                description: string;
                instructions: string;
                license: string | null;
                compatibility: string | null;
                metadata: Readonly<Record<string, string>>;
                allowed_tools: string | null;
              }>
            | undefined;
          if (requestedSkillId) {
            const sourceResult = await tx.query<NonNullable<typeof source>>(
              `SELECT skill.id AS skill_id,version.id AS version_id,
                      skill.skill_key,skill.display_name,version.skill_name,
                      version.description,version.instructions,version.license,
                      version.compatibility,version.metadata,version.allowed_tools
                 FROM oao.skills skill
                 JOIN oao.skill_versions version
                   ON version.organization_id=skill.organization_id
                  AND version.project_id=skill.project_id
                  AND version.skill_id=skill.id
                  AND version.id=COALESCE($4::uuid,skill.latest_version_id)
                WHERE skill.organization_id=$1 AND skill.project_id=$2
                  AND skill.id=$3 AND skill.archived_at IS NULL`,
              [
                actor.organizationId,
                actor.projectId,
                requestedSkillId,
                requestedSourceVersionId ?? null,
              ],
            );
            source = sourceResult.rows[0];
            if (!source)
              throw new HttpApiError(
                "not_found",
                "Skill or source Skill version not found",
              );
          }
          const draftId = randomUUID();
          await tx.query(
            `INSERT INTO oao.skill_package_drafts (
               organization_id,project_id,id,skill_id,source_skill_version_id,
               skill_key,display_name,skill_name,description,instructions,
               license,compatibility,metadata,allowed_tools,
               created_by_principal_id
             ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
            [
              actor.organizationId,
              actor.projectId,
              draftId,
              source?.skill_id ?? null,
              source?.version_id ?? null,
              source?.skill_key ??
                optionalDraftString(body.key, "key", 120) ??
                "",
              source?.display_name ??
                optionalDraftString(body.displayName, "displayName", 200) ??
                "",
              source?.skill_name ??
                optionalDraftString(body.name, "name", 64) ??
                "",
              source?.description ??
                optionalDraftString(body.description, "description", 1_024) ??
                "",
              source?.instructions ??
                optionalDraftString(
                  body.instructions,
                  "instructions",
                  200_000,
                ) ??
                "",
              source?.license ?? null,
              source?.compatibility ?? null,
              source?.metadata ?? {},
              source?.allowed_tools ?? null,
              actor.id,
            ],
          );
          if (source)
            await tx.query(
              `INSERT INTO oao.skill_package_draft_entries (
                 organization_id,project_id,draft_id,entry_path,entry_kind,
                 content_type,size_bytes,content_sha256,content_bytes
               )
               SELECT organization_id,project_id,$4,file_path,'file',content_type,
                      size_bytes,content_sha256,content_bytes
                 FROM oao.skill_version_files
                WHERE organization_id=$1 AND project_id=$2
                  AND skill_version_id=$3`,
              [
                actor.organizationId,
                actor.projectId,
                source.version_id,
                draftId,
              ],
            );
          await dependencies.store.appendEvent(tx, actor, {
            aggregateType: "skill_draft",
            aggregateId: draftId,
            kind: "skill.draft_created",
            payload: {
              ...(source ? { sourceSkillVersionId: source.version_id } : {}),
            },
          });
          await dependencies.store.appendAudit(tx, actor, {
            action: "skill.draft_created",
            resourceType: "skill_draft",
            resourceId: draftId,
            detail: {
              ...(source ? { sourceSkillVersionId: source.version_id } : {}),
            },
          });
          return readSkillDraft(tx, actor, draftId);
        },
      });
      c.header("idempotency-replayed", String(response.replayed));
      return c.json(response.body, 201);
    });
  });

  app.get("/v1/projects/:projectId/skill-drafts/:draftId", async (c) => {
    const actor = assertProject(c);
    return dependencies.store.transaction(actor, "skill:read", async (tx) =>
      c.json(await readSkillDraft(tx, actor, c.req.param("draftId"))),
    );
  });

  app.patch("/v1/projects/:projectId/skill-drafts/:draftId", async (c) => {
    const actor = assertProject(c);
    const body = await readJsonObject(c.req.raw);
    const idem = idempotencyKey(c.req.raw);
    const fields = {
      key: optionalDraftString(body.key, "key", 120),
      displayName: optionalDraftString(body.displayName, "displayName", 200),
      name: optionalDraftString(body.name, "name", 64),
      description: optionalDraftString(body.description, "description", 1_024),
      instructions: optionalDraftString(
        body.instructions,
        "instructions",
        200_000,
      ),
    };
    return dependencies.store.transaction(actor, "skill:write", async (tx) => {
      const response = await dependencies.store.idempotent(tx, actor, {
        scope: `PATCH:/skill-drafts/${c.req.param("draftId")}`,
        key: idem,
        hash: requestHash(body),
        status: 200,
        execute: async () => {
          await assertEditingSkillDraft(tx, actor, c.req.param("draftId"));
          await tx.query(
            `UPDATE oao.skill_package_drafts
                SET skill_key=COALESCE($4,skill_key),
                    display_name=COALESCE($5,display_name),
                    skill_name=COALESCE($6,skill_name),
                    description=COALESCE($7,description),
                    instructions=COALESCE($8,instructions),
                    revision=revision+1,updated_at=clock_timestamp()
              WHERE organization_id=$1 AND project_id=$2 AND id=$3`,
            [
              actor.organizationId,
              actor.projectId,
              c.req.param("draftId"),
              fields.key ?? null,
              fields.displayName ?? null,
              fields.name ?? null,
              fields.description ?? null,
              fields.instructions ?? null,
            ],
          );
          return readSkillDraft(tx, actor, c.req.param("draftId"));
        },
      });
      c.header("idempotency-replayed", String(response.replayed));
      return c.json(response.body);
    });
  });

  app.post(
    "/v1/projects/:projectId/skill-drafts/:draftId/directories",
    async (c) => {
      const actor = assertProject(c);
      const body = await readJsonObject(c.req.raw);
      const idem = idempotencyKey(c.req.raw);
      const path = parseSkillFilePath(body.path);
      return dependencies.store.transaction(
        actor,
        "skill:write",
        async (tx) => {
          const response = await dependencies.store.idempotent(tx, actor, {
            scope: `POST:/skill-drafts/${c.req.param("draftId")}/directories`,
            key: idem,
            hash: requestHash(body),
            status: 201,
            execute: async () => {
              await assertEditingSkillDraft(tx, actor, c.req.param("draftId"));
              for (const directory of [...skillDraftParentPaths(path), path]) {
                const existing = await tx.query<{ entry_kind: string }>(
                  `SELECT entry_kind FROM oao.skill_package_draft_entries
                  WHERE organization_id=$1 AND project_id=$2
                    AND draft_id=$3 AND lower(entry_path)=lower($4)`,
                  [
                    actor.organizationId,
                    actor.projectId,
                    c.req.param("draftId"),
                    directory,
                  ],
                );
                if (existing.rows[0]?.entry_kind === "file")
                  throw new HttpApiError(
                    "conflict",
                    `A file already occupies ${directory}`,
                  );
                if (!existing.rowCount)
                  await tx.query(
                    `INSERT INTO oao.skill_package_draft_entries (
                     organization_id,project_id,draft_id,entry_path,entry_kind
                   ) VALUES ($1,$2,$3,$4,'directory')`,
                    [
                      actor.organizationId,
                      actor.projectId,
                      c.req.param("draftId"),
                      directory,
                    ],
                  );
              }
              await tx.query(
                `UPDATE oao.skill_package_drafts
                  SET revision=revision+1,updated_at=clock_timestamp()
                WHERE organization_id=$1 AND project_id=$2 AND id=$3`,
                [actor.organizationId, actor.projectId, c.req.param("draftId")],
              );
              return readSkillDraft(tx, actor, c.req.param("draftId"));
            },
          });
          c.header("idempotency-replayed", String(response.replayed));
          return c.json(response.body, 201);
        },
      );
    },
  );

  app.put("/v1/projects/:projectId/skill-drafts/:draftId/files", async (c) => {
    const actor = assertProject(c);
    const body = await readJsonObject(c.req.raw);
    const idem = idempotencyKey(c.req.raw);
    const file = parseMarkdownSkillDraftFile(body);
    return dependencies.store.transaction(actor, "skill:write", async (tx) => {
      const response = await dependencies.store.idempotent(tx, actor, {
        scope: `PUT:/skill-drafts/${c.req.param("draftId")}/files`,
        key: idem,
        hash: requestHash(body),
        status: 200,
        execute: async () => {
          await assertEditingSkillDraft(tx, actor, c.req.param("draftId"));
          for (const directory of skillDraftParentPaths(file.path)) {
            const parent = await tx.query<{ entry_kind: string }>(
              `SELECT entry_kind FROM oao.skill_package_draft_entries
                  WHERE organization_id=$1 AND project_id=$2
                    AND draft_id=$3 AND lower(entry_path)=lower($4)`,
              [
                actor.organizationId,
                actor.projectId,
                c.req.param("draftId"),
                directory,
              ],
            );
            if (parent.rows[0]?.entry_kind !== "directory")
              if (parent.rowCount)
                throw new HttpApiError(
                  "conflict",
                  `A file already occupies ${directory}`,
                );
              else
                await tx.query(
                  `INSERT INTO oao.skill_package_draft_entries (
                       organization_id,project_id,draft_id,entry_path,entry_kind
                     ) VALUES ($1,$2,$3,$4,'directory')`,
                  [
                    actor.organizationId,
                    actor.projectId,
                    c.req.param("draftId"),
                    directory,
                  ],
                );
          }
          const current = await tx.query<{
            file_count: number;
            total_bytes: number;
            existing_bytes: number;
            existing_kind: string | null;
            existing_path: string | null;
            descendant_count: number;
          }>(
            `SELECT
                 count(*) FILTER (WHERE entry_kind='file')::int AS file_count,
                 COALESCE(sum(size_bytes) FILTER (WHERE entry_kind='file'),0)::int AS total_bytes,
                 COALESCE(max(size_bytes) FILTER (WHERE lower(entry_path)=lower($4)),0)::int AS existing_bytes,
                 max(entry_kind) FILTER (WHERE lower(entry_path)=lower($4)) AS existing_kind,
                 max(entry_path) FILTER (WHERE lower(entry_path)=lower($4)) AS existing_path,
                 count(*) FILTER (WHERE lower(entry_path) LIKE lower($4) || '/%')::int AS descendant_count
               FROM oao.skill_package_draft_entries
               WHERE organization_id=$1 AND project_id=$2 AND draft_id=$3`,
            [
              actor.organizationId,
              actor.projectId,
              c.req.param("draftId"),
              file.path,
            ],
          );
          const totals = current.rows[0]!;
          if (totals.existing_kind === "directory")
            throw new HttpApiError(
              "conflict",
              `A directory already occupies ${file.path}`,
            );
          if (totals.existing_path && totals.existing_path !== file.path)
            throw new HttpApiError(
              "conflict",
              "Skill draft paths must be unique after case folding",
            );
          if (totals.descendant_count > 0)
            throw new HttpApiError(
              "conflict",
              `A directory tree already occupies ${file.path}`,
            );
          if (!totals.existing_kind && totals.file_count >= MAX_SKILL_FILES)
            throw new HttpApiError(
              "bad_request",
              `A Skill draft can contain at most ${MAX_SKILL_FILES} files`,
            );
          if (
            totals.total_bytes - totals.existing_bytes + file.sizeBytes >
            MAX_SKILL_PACKAGE_BYTES
          )
            throw new HttpApiError(
              "bad_request",
              `Skill draft files must not exceed ${MAX_SKILL_PACKAGE_BYTES} bytes`,
            );
          await tx.query(
            `INSERT INTO oao.skill_package_draft_entries (
                 organization_id,project_id,draft_id,entry_path,entry_kind,
                 content_type,size_bytes,content_sha256,content_bytes
               ) VALUES ($1,$2,$3,$4,'file',$5,$6,decode($7,'hex'),$8)
               ON CONFLICT (organization_id,project_id,draft_id,entry_path)
               DO UPDATE SET content_type=EXCLUDED.content_type,
                 size_bytes=EXCLUDED.size_bytes,
                 content_sha256=EXCLUDED.content_sha256,
                 content_bytes=EXCLUDED.content_bytes,
                 updated_at=clock_timestamp()`,
            [
              actor.organizationId,
              actor.projectId,
              c.req.param("draftId"),
              file.path,
              file.contentType,
              file.sizeBytes,
              file.sha256,
              file.bytes,
            ],
          );
          await tx.query(
            `UPDATE oao.skill_package_drafts
                  SET revision=revision+1,updated_at=clock_timestamp()
                WHERE organization_id=$1 AND project_id=$2 AND id=$3`,
            [actor.organizationId, actor.projectId, c.req.param("draftId")],
          );
          return readSkillDraft(tx, actor, c.req.param("draftId"));
        },
      });
      c.header("idempotency-replayed", String(response.replayed));
      return c.json(response.body);
    });
  });

  app.delete(
    "/v1/projects/:projectId/skill-drafts/:draftId/entries",
    async (c) => {
      const actor = assertProject(c);
      const path = parseSkillFilePath(c.req.query("path"));
      const recursive = c.req.query("recursive") === "true";
      const idem = idempotencyKey(c.req.raw);
      return dependencies.store.transaction(
        actor,
        "skill:write",
        async (tx) => {
          const response = await dependencies.store.idempotent(tx, actor, {
            scope: `DELETE:/skill-drafts/${c.req.param("draftId")}/entries`,
            key: idem,
            hash: requestHash({ path, recursive }),
            status: 200,
            execute: async () => {
              await assertEditingSkillDraft(tx, actor, c.req.param("draftId"));
              const descendants = await tx.query<{ count: number }>(
                `SELECT count(*)::int AS count
                 FROM oao.skill_package_draft_entries
                WHERE organization_id=$1 AND project_id=$2 AND draft_id=$3
                  AND entry_path LIKE $4 || '/%'`,
                [
                  actor.organizationId,
                  actor.projectId,
                  c.req.param("draftId"),
                  path,
                ],
              );
              if ((descendants.rows[0]?.count ?? 0) > 0 && !recursive)
                throw new HttpApiError(
                  "conflict",
                  "Directory is not empty; pass recursive=true to remove it",
                );
              const removed = await tx.query(
                `DELETE FROM oao.skill_package_draft_entries
                WHERE organization_id=$1 AND project_id=$2 AND draft_id=$3
                  AND (entry_path=$4 OR ($5 AND entry_path LIKE $4 || '/%'))`,
                [
                  actor.organizationId,
                  actor.projectId,
                  c.req.param("draftId"),
                  path,
                  recursive,
                ],
              );
              if (!removed.rowCount)
                throw new HttpApiError("not_found", "Draft entry not found");
              await tx.query(
                `UPDATE oao.skill_package_drafts
                  SET revision=revision+1,updated_at=clock_timestamp()
                WHERE organization_id=$1 AND project_id=$2 AND id=$3`,
                [actor.organizationId, actor.projectId, c.req.param("draftId")],
              );
              return readSkillDraft(tx, actor, c.req.param("draftId"));
            },
          });
          c.header("idempotency-replayed", String(response.replayed));
          return c.json(response.body);
        },
      );
    },
  );

  app.post(
    "/v1/projects/:projectId/skill-drafts/:draftId/validate",
    async (c) => {
      const actor = assertProject(c);
      return dependencies.store.transaction(
        actor,
        "skill:write",
        async (tx) => {
          const publication = await loadSkillDraftPublication(
            tx,
            actor,
            c.req.param("draftId"),
          );
          return c.json({
            valid: true,
            contentHash: publication.input.contentHash,
            totalBytes: publication.input.totalBytes,
            fileCount: publication.input.files.length,
          });
        },
      );
    },
  );

  app.post(
    "/v1/projects/:projectId/skill-drafts/:draftId/publish",
    async (c) => {
      const actor = assertProject(c);
      const body = await readJsonObject(c.req.raw);
      const idem = idempotencyKey(c.req.raw);
      return dependencies.store.transaction(
        actor,
        "skill:write",
        async (tx) => {
          const response = await dependencies.store.idempotent(tx, actor, {
            scope: `POST:/skill-drafts/${c.req.param("draftId")}/publish`,
            key: idem,
            hash: requestHash(body),
            status: 201,
            execute: async () => {
              const publication = await loadSkillDraftPublication(
                tx,
                actor,
                c.req.param("draftId"),
              );
              let skillId = publication.draft.skill_id as string | null;
              const isNewSkill = !skillId;
              if (!skillId) {
                skillId = randomUUID();
                await tx.query(
                  `INSERT INTO oao.skills (
                   organization_id,project_id,id,skill_key,display_name,
                   created_by_principal_id
                 ) VALUES ($1,$2,$3,$4,$5,$6)`,
                  [
                    actor.organizationId,
                    actor.projectId,
                    skillId,
                    publication.key,
                    publication.displayName,
                    actor.id,
                  ],
                );
              }
              const version = await insertSkillVersion(
                tx,
                actor,
                skillId,
                publication.input,
              );
              await tx.query(
                `UPDATE oao.skill_package_drafts
                  SET skill_id=$4,status='published',
                      published_skill_version_id=$5,revision=revision+1,
                      updated_at=clock_timestamp()
                WHERE organization_id=$1 AND project_id=$2 AND id=$3`,
                [
                  actor.organizationId,
                  actor.projectId,
                  c.req.param("draftId"),
                  skillId,
                  String(version.id),
                ],
              );
              if (isNewSkill)
                await dependencies.store.appendEvent(tx, actor, {
                  aggregateType: "skill",
                  aggregateId: skillId,
                  kind: "skill.created",
                  payload: { skillVersionId: String(version.id), version: 1 },
                });
              await dependencies.store.appendEvent(tx, actor, {
                aggregateType: "skill",
                aggregateId: skillId,
                kind: "skill.version_published",
                payload: {
                  skillVersionId: String(version.id),
                  version: Number(version.version),
                  contentHash: publication.input.contentHash,
                },
              });
              await dependencies.store.appendAudit(tx, actor, {
                action: isNewSkill
                  ? "skill.created"
                  : "skill.version_published",
                resourceType: isNewSkill ? "skill" : "skill_version",
                resourceId: isNewSkill ? skillId : String(version.id),
                detail: {
                  draftId: c.req.param("draftId"),
                  skillId,
                  skillVersionId: String(version.id),
                  version: Number(version.version),
                  fileCount: publication.input.files.length,
                },
              });
              return { skillId, version };
            },
          });
          c.header("idempotency-replayed", String(response.replayed));
          return c.json(response.body, 201);
        },
      );
    },
  );

  app.delete("/v1/projects/:projectId/skill-drafts/:draftId", async (c) => {
    const actor = assertProject(c);
    const idem = idempotencyKey(c.req.raw);
    return dependencies.store.transaction(actor, "skill:write", async (tx) => {
      const response = await dependencies.store.idempotent(tx, actor, {
        scope: `DELETE:/skill-drafts/${c.req.param("draftId")}`,
        key: idem,
        hash: requestHash({ draftId: c.req.param("draftId") }),
        status: 200,
        execute: async () => {
          const result = await tx.query(
            `UPDATE oao.skill_package_drafts
                SET status='discarded',revision=revision+1,
                    updated_at=clock_timestamp()
              WHERE organization_id=$1 AND project_id=$2 AND id=$3
                AND status='editing' RETURNING id`,
            [actor.organizationId, actor.projectId, c.req.param("draftId")],
          );
          if (!result.rowCount)
            throw new HttpApiError(
              "conflict",
              "Skill draft is missing or is no longer editable",
            );
          await dependencies.store.appendEvent(tx, actor, {
            aggregateType: "skill_draft",
            aggregateId: c.req.param("draftId"),
            kind: "skill.draft_discarded",
            payload: {},
          });
          await dependencies.store.appendAudit(tx, actor, {
            action: "skill.draft_discarded",
            resourceType: "skill_draft",
            resourceId: c.req.param("draftId"),
            detail: {},
          });
          return { id: c.req.param("draftId"), status: "discarded" };
        },
      });
      c.header("idempotency-replayed", String(response.replayed));
      return c.json(response.body);
    });
  });

  app.get("/v1/projects/:projectId/skills", async (c) => {
    const actor = assertProject(c);
    const limit = parseLimit(c.req.query("limit"));
    const cursor = decodeListCursor(c.req.query("cursor"));
    return dependencies.store.transaction(actor, "skill:read", async (tx) => {
      const condition = dependencies.store.cursorCondition(
        cursor,
        "s.created_at",
        3,
        "s.id",
      );
      const result = await tx.query(
        `SELECT s.id,s.organization_id,s.project_id,s.skill_key AS key,
                s.display_name,s.latest_version_id,s.created_by_principal_id,
                s.created_at,s.updated_at,s.disabled_at,
                v.version,v.skill_name AS name,
                v.description,encode(v.content_hash,'hex') AS content_hash,
                lifecycle.status,
                (SELECT count(*)::int FROM oao.skill_version_files f
                  WHERE f.organization_id=v.organization_id
                    AND f.project_id=v.project_id
                    AND f.skill_version_id=v.id) AS file_count,
                (SELECT jsonb_agg(all_versions.id ORDER BY all_versions.version)
                   FROM oao.skill_versions all_versions
                  WHERE all_versions.organization_id=s.organization_id
                    AND all_versions.project_id=s.project_id
                    AND all_versions.skill_id=s.id) AS version_ids
         FROM oao.skills s
         LEFT JOIN oao.skill_versions v
           ON v.organization_id=s.organization_id
          AND v.project_id=s.project_id AND v.id=s.latest_version_id
         LEFT JOIN oao.skill_version_lifecycle lifecycle
           ON lifecycle.organization_id=v.organization_id
          AND lifecycle.project_id=v.project_id
          AND lifecycle.skill_version_id=v.id
         WHERE s.organization_id=$1 AND s.project_id=$2
           AND s.archived_at IS NULL${condition.sql}
         ORDER BY s.created_at DESC,s.id DESC
         LIMIT $${3 + condition.values.length}`,
        [actor.organizationId, actor.projectId, ...condition.values, limit + 1],
      );
      return c.json(pagination(rows(result), limit, "createdAt"));
    });
  });

  app.post("/v1/projects/:projectId/skills", async (c) => {
    const actor = assertProject(c);
    const body = await readJsonObject(c.req.raw);
    const idem = idempotencyKey(c.req.raw);
    const versionInput = parseSkillVersionInput(body);
    const key = requiredString(body.key ?? versionInput.name, "key", 120);
    if (!/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u.test(key))
      throw new HttpApiError(
        "bad_request",
        "Skill key must use lowercase letters, numbers, and single hyphens",
      );
    const displayName = requiredString(
      body.displayName ?? versionInput.name,
      "displayName",
      200,
    );
    return dependencies.store.transaction(actor, "skill:write", async (tx) => {
      const response = await dependencies.store.idempotent(tx, actor, {
        scope: "POST:/skills",
        key: idem,
        hash: requestHash(body),
        status: 201,
        execute: async () => {
          const skillId = randomUUID();
          await tx.query(
            `INSERT INTO oao.skills (
               organization_id,project_id,id,skill_key,display_name,
               created_by_principal_id
             ) VALUES ($1,$2,$3,$4,$5,$6)`,
            [
              actor.organizationId,
              actor.projectId,
              skillId,
              key,
              displayName,
              actor.id,
            ],
          );
          const version = await insertSkillVersion(
            tx,
            actor,
            skillId,
            versionInput,
          );
          await dependencies.store.appendEvent(tx, actor, {
            aggregateType: "skill",
            aggregateId: skillId,
            kind: "skill.created",
            payload: { skillVersionId: String(version.id), version: 1 },
          });
          await dependencies.store.appendEvent(tx, actor, {
            aggregateType: "skill",
            aggregateId: skillId,
            kind: "skill.version_published",
            payload: {
              skillVersionId: String(version.id),
              version: 1,
              contentHash: versionInput.contentHash,
            },
          });
          await dependencies.store.appendAudit(tx, actor, {
            action: "skill.created",
            resourceType: "skill",
            resourceId: skillId,
            detail: { skillVersionId: String(version.id), version: 1 },
          });
          return {
            id: skillId,
            organizationId: actor.organizationId,
            projectId: actor.projectId,
            key,
            displayName,
            latestVersionId: String(version.id),
            latestVersion: version,
            disabledAt: null,
          };
        },
      });
      c.header("idempotency-replayed", String(response.replayed));
      return c.json(response.body, 201);
    });
  });

  app.get("/v1/projects/:projectId/skills/:skillId", async (c) => {
    const actor = assertProject(c);
    return dependencies.store.transaction(actor, "skill:read", async (tx) => {
      const result = await tx.query(
        `SELECT s.id,s.organization_id,s.project_id,s.skill_key AS key,
                s.display_name,s.latest_version_id,s.created_by_principal_id,
                s.created_at,s.updated_at,s.disabled_at,
                v.version,v.skill_name AS name,
                v.description,encode(v.content_hash,'hex') AS content_hash,
                lifecycle.status,
                (SELECT count(*)::int FROM oao.skill_version_files f
                  WHERE f.organization_id=v.organization_id
                    AND f.project_id=v.project_id
                    AND f.skill_version_id=v.id) AS file_count,
                (SELECT jsonb_agg(all_versions.id ORDER BY all_versions.version)
                   FROM oao.skill_versions all_versions
                  WHERE all_versions.organization_id=s.organization_id
                    AND all_versions.project_id=s.project_id
                    AND all_versions.skill_id=s.id) AS version_ids
         FROM oao.skills s
         JOIN oao.skill_versions v
           ON v.organization_id=s.organization_id
          AND v.project_id=s.project_id AND v.id=s.latest_version_id
         JOIN oao.skill_version_lifecycle lifecycle
           ON lifecycle.organization_id=v.organization_id
          AND lifecycle.project_id=v.project_id
          AND lifecycle.skill_version_id=v.id
         WHERE s.organization_id=$1 AND s.project_id=$2 AND s.id=$3
           AND s.archived_at IS NULL`,
        [actor.organizationId, actor.projectId, c.req.param("skillId")],
      );
      const skill = publicValue(result.rows[0]) as
        Readonly<Record<string, unknown>> | undefined;
      if (!skill) throw new HttpApiError("not_found", "Skill not found");
      const versions = await tx.query(
        `${versionSelect}
         WHERE v.organization_id=$1 AND v.project_id=$2 AND v.skill_id=$3
         ORDER BY v.version DESC`,
        [actor.organizationId, actor.projectId, c.req.param("skillId")],
      );
      return c.json({ ...skill, versions: rows(versions) });
    });
  });

  app.post("/v1/projects/:projectId/skills/:skillId/versions", async (c) => {
    const actor = assertProject(c);
    const body = await readJsonObject(c.req.raw);
    const idem = idempotencyKey(c.req.raw);
    const input = parseSkillVersionInput(body);
    return dependencies.store.transaction(actor, "skill:write", async (tx) => {
      const response = await dependencies.store.idempotent(tx, actor, {
        scope: `POST:/skills/${c.req.param("skillId")}/versions`,
        key: idem,
        hash: requestHash(body),
        status: 201,
        execute: async () => {
          const version = await insertSkillVersion(
            tx,
            actor,
            c.req.param("skillId"),
            input,
          );
          await dependencies.store.appendEvent(tx, actor, {
            aggregateType: "skill",
            aggregateId: c.req.param("skillId"),
            kind: "skill.version_published",
            payload: {
              skillVersionId: String(version.id),
              version: Number(version.version),
              contentHash: input.contentHash,
            },
          });
          await dependencies.store.appendAudit(tx, actor, {
            action: "skill.version_published",
            resourceType: "skill_version",
            resourceId: String(version.id),
            detail: {
              skillId: c.req.param("skillId"),
              version: Number(version.version),
            },
          });
          return version;
        },
      });
      c.header("idempotency-replayed", String(response.replayed));
      return c.json(response.body, 201);
    });
  });

  app.get(
    "/v1/projects/:projectId/skills/:skillId/versions/:versionId/export",
    async (c) => {
      const actor = assertProject(c);
      return dependencies.store.transaction(actor, "skill:read", async (tx) => {
        const version = await tx.query(
          `${versionSelect}
           WHERE v.organization_id=$1 AND v.project_id=$2
             AND v.skill_id=$3 AND v.id=$4`,
          [
            actor.organizationId,
            actor.projectId,
            c.req.param("skillId"),
            c.req.param("versionId"),
          ],
        );
        if (!version.rowCount)
          throw new HttpApiError("not_found", "Skill version not found");
        const files = await tx.query<{
          file_path: string;
          content_type: string;
          content_bytes: Buffer;
        }>(
          `SELECT file_path,content_type,content_bytes
           FROM oao.skill_version_files
           WHERE organization_id=$1 AND project_id=$2 AND skill_version_id=$3
           ORDER BY file_path`,
          [actor.organizationId, actor.projectId, c.req.param("versionId")],
        );
        return c.json({
          schemaVersion: 1,
          version: publicValue(version.rows[0]),
          files: files.rows.map((file) => ({
            path: file.file_path,
            contentType: file.content_type,
            dataBase64: Buffer.from(file.content_bytes).toString("base64"),
          })),
        });
      });
    },
  );

  app.patch("/v1/projects/:projectId/skills/:skillId", async (c) => {
    const actor = assertProject(c);
    const skillId = c.req.param("skillId");
    const body = await readJsonObject(c.req.raw);
    const idem = idempotencyKey(c.req.raw);
    if (typeof body.enabled !== "boolean")
      throw new HttpApiError("bad_request", "enabled must be a boolean");
    const enabled = body.enabled;
    return dependencies.store.transaction(actor, "skill:revoke", async (tx) => {
      const response = await dependencies.store.idempotent(tx, actor, {
        scope: `PATCH:/skills/${skillId}`,
        method: "PATCH",
        key: idem,
        hash: requestHash({ skillId, enabled }),
        status: 200,
        execute: async () => {
          // Disabling is reversible: bindings stay in place, the runtime just
          // stops offering the Skill until it is enabled again.
          const current = await tx.query<{
            skill_key: string;
            disabled_at: Date | null;
          }>(
            `SELECT skill_key,disabled_at FROM oao.skills
             WHERE organization_id=$1 AND project_id=$2 AND id=$3
               AND archived_at IS NULL FOR UPDATE`,
            [actor.organizationId, actor.projectId, skillId],
          );
          const existing = current.rows[0];
          if (!existing) throw new HttpApiError("not_found", "Skill not found");
          const changed = enabled === (existing.disabled_at !== null);
          let skill = existing;
          if (changed) {
            const result = await tx.query<typeof existing>(
              `UPDATE oao.skills
               SET disabled_at=CASE WHEN $4 THEN NULL ELSE clock_timestamp() END,
                   updated_at=clock_timestamp()
               WHERE organization_id=$1 AND project_id=$2 AND id=$3
               RETURNING skill_key,disabled_at`,
              [actor.organizationId, actor.projectId, skillId, enabled],
            );
            skill = result.rows[0]!;
          }
          if (changed) {
            await dependencies.store.appendEvent(tx, actor, {
              aggregateType: "skill",
              aggregateId: skillId,
              kind: enabled ? "skill.enabled" : "skill.disabled",
              payload: { key: skill.skill_key },
            });
            await dependencies.store.appendAudit(tx, actor, {
              action: enabled ? "skill.enabled" : "skill.disabled",
              resourceType: "skill",
              resourceId: skillId,
              detail: { key: skill.skill_key },
            });
          }
          return {
            id: skillId,
            key: skill.skill_key,
            enabled,
            disabledAt: publicValue(skill.disabled_at),
          };
        },
      });
      c.header("idempotency-replayed", String(response.replayed));
      return c.json(response.body);
    });
  });

  app.delete("/v1/projects/:projectId/skills/:skillId", async (c) => {
    const actor = assertProject(c);
    const skillId = c.req.param("skillId");
    const idem = idempotencyKey(c.req.raw);
    return dependencies.store.transaction(actor, "skill:revoke", async (tx) => {
      const response = await dependencies.store.idempotent(tx, actor, {
        scope: `DELETE:/skills/${skillId}`,
        method: "DELETE",
        key: idem,
        hash: requestHash({ skillId }),
        status: 200,
        execute: async () => {
          // Archiving only: agent versions and sessions pin immutable Skill
          // version rows, so the package survives; the Skill leaves every
          // list, the runtime stops offering it, and its key becomes free.
          const result = await tx.query<{ skill_key: string }>(
            `UPDATE oao.skills
             SET archived_at=clock_timestamp(),updated_at=clock_timestamp()
             WHERE organization_id=$1 AND project_id=$2 AND id=$3
               AND archived_at IS NULL
             RETURNING skill_key`,
            [actor.organizationId, actor.projectId, skillId],
          );
          const skill = result.rows[0];
          if (!skill) throw new HttpApiError("not_found", "Skill not found");
          await tx.query(
            `UPDATE oao.skill_package_drafts
             SET status='discarded',updated_at=clock_timestamp()
             WHERE organization_id=$1 AND project_id=$2 AND skill_id=$3
               AND status='editing'`,
            [actor.organizationId, actor.projectId, skillId],
          );
          await dependencies.store.appendEvent(tx, actor, {
            aggregateType: "skill",
            aggregateId: skillId,
            kind: "skill.deleted",
            payload: { key: skill.skill_key },
          });
          await dependencies.store.appendAudit(tx, actor, {
            action: "skill.deleted",
            resourceType: "skill",
            resourceId: skillId,
            detail: { key: skill.skill_key },
          });
          return { id: skillId, key: skill.skill_key, deleted: true };
        },
      });
      c.header("idempotency-replayed", String(response.replayed));
      return c.json(response.body);
    });
  });

  app.patch(
    "/v1/projects/:projectId/skills/:skillId/versions/:versionId/lifecycle",
    async (c) => {
      const actor = assertProject(c);
      const body = await readJsonObject(c.req.raw);
      const idem = idempotencyKey(c.req.raw);
      const status = requiredString(body.status, "status", 20);
      if (status !== "deprecated" && status !== "revoked")
        throw new HttpApiError(
          "bad_request",
          "status must be deprecated or revoked",
        );
      return dependencies.store.transaction(
        actor,
        "skill:revoke",
        async (tx) => {
          const response = await dependencies.store.idempotent(tx, actor, {
            scope: `PATCH:/skills/${c.req.param("skillId")}/versions/${c.req.param("versionId")}/lifecycle`,
            key: idem,
            hash: requestHash(body),
            status: 200,
            execute: async () => {
              const result = await tx.query(
                `UPDATE oao.skill_version_lifecycle lifecycle
                 SET status=$5,updated_by_principal_id=$6,updated_at=clock_timestamp()
                 FROM oao.skill_versions version
                 WHERE lifecycle.organization_id=$1 AND lifecycle.project_id=$2
                   AND lifecycle.skill_version_id=$4
                   AND version.organization_id=lifecycle.organization_id
                   AND version.project_id=lifecycle.project_id
                   AND version.id=lifecycle.skill_version_id
                   AND version.skill_id=$3
                   AND lifecycle.status <> 'revoked'
                   AND (lifecycle.status='active' OR $5='revoked')
                 RETURNING lifecycle.skill_version_id,lifecycle.status,lifecycle.updated_at`,
                [
                  actor.organizationId,
                  actor.projectId,
                  c.req.param("skillId"),
                  c.req.param("versionId"),
                  status,
                  actor.id,
                ],
              );
              const lifecycle = publicValue(result.rows[0]) as
                Readonly<Record<string, unknown>> | undefined;
              if (!lifecycle)
                throw new HttpApiError(
                  "conflict",
                  "Skill version is missing or cannot make that lifecycle transition",
                );
              await dependencies.store.appendEvent(tx, actor, {
                aggregateType: "skill",
                aggregateId: c.req.param("skillId"),
                kind:
                  status === "revoked"
                    ? "skill.version_revoked"
                    : "skill.version_deprecated",
                payload: { skillVersionId: c.req.param("versionId") },
              });
              await dependencies.store.appendAudit(tx, actor, {
                action: `skill.version_${status}`,
                resourceType: "skill_version",
                resourceId: c.req.param("versionId"),
                detail: { skillId: c.req.param("skillId") },
              });
              return lifecycle;
            },
          });
          c.header("idempotency-replayed", String(response.replayed));
          return c.json(response.body);
        },
      );
    },
  );
}

function registerAgentRoutes(
  app: Hono<{ Variables: Variables }>,
  dependencies: ApiDependencies,
): void {
  const activeModelPresetKeys =
    dependencies.activeModelPresetKeys ?? new Set<string>();
  const projectModelsEnabled = dependencies.credentialCipher !== undefined;
  app.get("/v1/projects/:projectId/agents", async (c) => {
    const actor = assertProject(c);
    const limit = parseLimit(c.req.query("limit"));
    const cursor = decodeListCursor(c.req.query("cursor"));
    return dependencies.store.transaction(actor, "agent:read", async (tx) => {
      const condition = dependencies.store.cursorCondition(
        cursor,
        "d.created_at",
        3,
        "d.id",
      );
      const result = await tx.query(
        `SELECT d.id,d.organization_id,d.project_id,d.agent_key AS key,d.name,COALESCE(d.description,'') AS description,
                d.latest_version_id,v.version,v.config->>'modelPreset' AS model,
                v.config->'sandbox' AS sandbox,v.config->'oaoTools' AS oao_tools,
                CASE WHEN v.id IS NULL THEN 'draft' ELSE 'published' END AS status,
                d.created_at,COALESCE(v.created_at,d.created_at) AS updated_at
         FROM oao.agent_definitions d
         LEFT JOIN oao.agent_versions v ON v.organization_id=d.organization_id
           AND v.project_id=d.project_id AND v.id=d.latest_version_id
         WHERE d.organization_id=$1 AND d.project_id=$2 AND d.archived_at IS NULL${condition.sql}
         ORDER BY d.created_at DESC,d.id DESC LIMIT $${3 + condition.values.length}`,
        [actor.organizationId, actor.projectId, ...condition.values, limit + 1],
      );
      return c.json(pagination(rows(result), limit, "createdAt"));
    });
  });

  app.post("/v1/projects/:projectId/agents", async (c) => {
    const actor = assertProject(c);
    const body = await readJsonObject(c.req.raw);
    const idem = idempotencyKey(c.req.raw);
    const name = requiredString(body.name, "name", 200);
    const agentKey =
      body.key === undefined
        ? defaultAgentKey(name)
        : requiredString(body.key, "key", 120);
    const description =
      body.description === ""
        ? undefined
        : optionalString(body.description, "description");
    const config = parseAgentConfig(body.initialConfig ?? body.config);
    return dependencies.store.transaction(
      actor,
      [
        "agent:write",
        ...(config.skillVersionIds.length || config.skillIds?.length
          ? (["skill:bind"] as const)
          : []),
        ...(config.mcpBindings.length ? (["mcp:bind"] as const) : []),
        // An agent's OAO tools may hold only scopes its publisher holds.
        ...(config.oaoTools?.scopes ?? []),
      ],
      async (tx) => {
        await lockDelegateRosters(tx, actor, config);
        await assertModelPresetApproved(
          tx,
          actor,
          config.modelPreset,
          activeModelPresetKeys,
          projectModelsEnabled,
        );
        await assertSandboxProviderApproved(
          tx,
          actor,
          config.sandbox,
          projectModelsEnabled,
          dependencies.credentialCipher,
          dependencies.sandboxSnapshotCatalog,
        );
        await assertAgentToolNamespaceAvailable(tx, actor, config);
        const response = await dependencies.store.idempotent(tx, actor, {
          scope: "POST:/agents",
          key: idem,
          hash: requestHash(body),
          status: 201,
          execute: async () => {
            // Checked only for a new request: a retry replays its saved
            // result even if a delegate or Skill changed since.
            await assertAgentDelegatesCompatible(tx, actor, undefined, config);
            await assertFollowedSkillsAvailable(tx, actor, config);
            const agentId = randomUUID();
            const versionId = randomUUID();
            await tx.query(
              `INSERT INTO oao.agent_definitions
               (organization_id,project_id,id,agent_key,name,description)
             VALUES ($1,$2,$3,$4,$5,$6)
             RETURNING id`,
              [
                actor.organizationId,
                actor.projectId,
                agentId,
                agentKey,
                name,
                description ?? null,
              ],
            );
            if (config.mcpBindings.length > 0)
              await lockMcpBindings(tx, actor.organizationId);
            await tx.query(
              "SELECT oao.publish_agent_version($1,$2,$3,$4,$5,$6,$7)",
              [
                actor.organizationId,
                actor.projectId,
                agentId,
                versionId,
                config,
                requestHash(config),
                actor.id,
              ],
            );
            const result = await tx.query(
              `SELECT d.id,d.organization_id,d.project_id,d.agent_key AS key,d.name,COALESCE(d.description,'') AS description,
                    d.latest_version_id,v.version,v.config->>'modelPreset' AS model,
                    v.config->'sandbox' AS sandbox,v.config->'oaoTools' AS oao_tools,'published' AS status,
                    d.created_at,v.created_at AS updated_at
             FROM oao.agent_definitions d JOIN oao.agent_versions v
               ON v.organization_id=d.organization_id AND v.project_id=d.project_id
              AND v.id=d.latest_version_id
             WHERE d.organization_id=$1 AND d.project_id=$2 AND d.id=$3`,
              [actor.organizationId, actor.projectId, agentId],
            );
            const agent = publicValue(result.rows[0]) as Readonly<
              Record<string, unknown>
            >;
            await dependencies.store.appendAudit(tx, actor, {
              action: "agent.created",
              resourceType: "agent",
              resourceId: agentId,
              detail: { initialVersionId: versionId },
            });
            await dependencies.store.appendAudit(tx, actor, {
              action: "agent_version.published",
              resourceType: "agent_version",
              resourceId: versionId,
              detail: { agentId, version: 1 },
            });
            return agent;
          },
        });
        c.header("idempotency-replayed", String(response.replayed));
        return c.json(response.body, 201);
      },
    );
  });

  app.get("/v1/projects/:projectId/agents/:agentId", async (c) => {
    const actor = assertProject(c);
    return dependencies.store.transaction(actor, "agent:read", async (tx) => {
      const result = await tx.query(
        `SELECT d.id,d.organization_id,d.project_id,d.agent_key AS key,d.name,COALESCE(d.description,'') AS description,
                d.latest_version_id,v.version,v.config->>'modelPreset' AS model,
                v.config->'sandbox' AS sandbox,v.config->'oaoTools' AS oao_tools,
                CASE WHEN v.id IS NULL THEN 'draft' ELSE 'published' END AS status,
                d.created_at,COALESCE(v.created_at,d.created_at) AS updated_at
         FROM oao.agent_definitions d
         LEFT JOIN oao.agent_versions v ON v.organization_id=d.organization_id
           AND v.project_id=d.project_id AND v.id=d.latest_version_id
         WHERE d.organization_id=$1 AND d.project_id=$2 AND d.id=$3 AND d.archived_at IS NULL`,
        [actor.organizationId, actor.projectId, c.req.param("agentId")],
      );
      const agent = publicValue(result.rows[0]) as
        Readonly<Record<string, unknown>> | undefined;
      if (!agent) throw new HttpApiError("not_found", "Agent not found");
      const versions = await tx.query(
        `SELECT id,organization_id,project_id,agent_definition_id,version,config,
                encode(content_hash,'hex') AS content_hash,created_by_principal_id,created_at
         FROM oao.agent_versions WHERE organization_id=$1 AND project_id=$2
           AND agent_definition_id=$3 ORDER BY version DESC`,
        [actor.organizationId, actor.projectId, c.req.param("agentId")],
      );
      return c.json({ ...agent, versions: rows(versions) });
    });
  });

  app.delete("/v1/projects/:projectId/agents/:agentId", async (c) => {
    const actor = assertProject(c);
    const agentId = c.req.param("agentId");
    const idem = idempotencyKey(c.req.raw);
    return dependencies.store.transaction(actor, "agent:write", async (tx) => {
      const response = await dependencies.store.idempotent(tx, actor, {
        scope: `DELETE:/agents/${agentId}`,
        method: "DELETE",
        key: idem,
        hash: requestHash({ agentId }),
        status: 200,
        execute: async () => {
          // Sessions, runs, and delegate bindings keep foreign keys to the
          // immutable versions, so deletion archives the definition: it leaves
          // every list and lookup while existing history stays readable.
          const result = await tx.query(
            `UPDATE oao.agent_definitions SET archived_at=clock_timestamp()
             WHERE organization_id=$1 AND project_id=$2 AND id=$3 AND archived_at IS NULL
             RETURNING id`,
            [actor.organizationId, actor.projectId, agentId],
          );
          if (!result.rowCount)
            throw new HttpApiError("not_found", "Agent not found");
          await dependencies.store.appendAudit(tx, actor, {
            action: "agent.deleted",
            resourceType: "agent",
            resourceId: agentId,
          });
          return { id: agentId, deleted: true };
        },
      });
      c.header("idempotency-replayed", String(response.replayed));
      return c.json(response.body);
    });
  });

  app.get("/v1/projects/:projectId/agents/:agentId/versions", async (c) => {
    const actor = assertProject(c);
    const limit = parseLimit(c.req.query("limit"));
    const cursor = decodeListCursor(c.req.query("cursor"));
    return dependencies.store.transaction(actor, "agent:read", async (tx) => {
      const condition = dependencies.store.cursorCondition(
        cursor,
        "created_at",
        4,
      );
      const result = await tx.query(
        `SELECT id,organization_id,project_id,agent_definition_id,version,config,encode(content_hash,'hex') AS content_hash,
                created_by_principal_id,created_at
         FROM oao.agent_versions WHERE organization_id=$1 AND project_id=$2 AND agent_definition_id=$3${condition.sql}
         ORDER BY created_at DESC,id DESC LIMIT $${4 + condition.values.length}`,
        [
          actor.organizationId,
          actor.projectId,
          c.req.param("agentId"),
          ...condition.values,
          limit + 1,
        ],
      );
      return c.json(pagination(rows(result), limit, "createdAt"));
    });
  });

  app.get(
    "/v1/projects/:projectId/agents/:agentId/versions/:versionId",
    async (c) => {
      const actor = assertProject(c);
      return dependencies.store.transaction(actor, "agent:read", async (tx) => {
        const result = await tx.query(
          `SELECT id,organization_id,project_id,agent_definition_id,version,config,encode(content_hash,'hex') AS content_hash,
                  created_by_principal_id,created_at
           FROM oao.agent_versions
           WHERE organization_id=$1 AND project_id=$2 AND agent_definition_id=$3 AND id=$4`,
          [
            actor.organizationId,
            actor.projectId,
            c.req.param("agentId"),
            c.req.param("versionId"),
          ],
        );
        const version = publicValue(result.rows[0]);
        if (!version)
          throw new HttpApiError("not_found", "Agent version not found");
        return c.json(version);
      });
    },
  );

  app.post("/v1/projects/:projectId/agents/:agentId/versions", async (c) => {
    const actor = assertProject(c);
    const body = await readJsonObject(c.req.raw);
    const idem = idempotencyKey(c.req.raw);
    const config = parseAgentConfig(body.config ?? body);
    return dependencies.store.transaction(
      actor,
      [
        "agent:write",
        ...(config.skillVersionIds.length || config.skillIds?.length
          ? (["skill:bind"] as const)
          : []),
        ...(config.mcpBindings.length ? (["mcp:bind"] as const) : []),
        // An agent's OAO tools may hold only scopes its publisher holds.
        ...(config.oaoTools?.scopes ?? []),
      ],
      async (tx) => {
        await lockDelegateRosters(tx, actor, config);
        await assertModelPresetApproved(
          tx,
          actor,
          config.modelPreset,
          activeModelPresetKeys,
          projectModelsEnabled,
        );
        await assertSandboxProviderApproved(
          tx,
          actor,
          config.sandbox,
          projectModelsEnabled,
          dependencies.credentialCipher,
          dependencies.sandboxSnapshotCatalog,
        );
        await assertAgentToolNamespaceAvailable(tx, actor, config);
        // Locked: a concurrent delete waits here and, once this publish
        // commits, archives the definition together with the new version.
        const live = await tx.query(
          `SELECT 1 FROM oao.agent_definitions
           WHERE organization_id=$1 AND project_id=$2 AND id=$3 AND archived_at IS NULL
           FOR UPDATE`,
          [actor.organizationId, actor.projectId, c.req.param("agentId")],
        );
        if (!live.rowCount)
          throw new HttpApiError("not_found", "Agent not found");
        const response = await dependencies.store.idempotent(tx, actor, {
          scope: `POST:/agents/${c.req.param("agentId")}/versions`,
          key: idem,
          hash: requestHash(body),
          status: 201,
          execute: async () => {
            // Checked only for a new request: a retry replays its saved
            // result even if a delegate or Skill changed since.
            await assertAgentDelegatesCompatible(
              tx,
              actor,
              c.req.param("agentId"),
              config,
            );
            await assertFollowedSkillsAvailable(tx, actor, config);
            if (config.mcpBindings.length > 0)
              await lockMcpBindings(tx, actor.organizationId);
            const result = await tx.query(
              `SELECT (published).*
             FROM (SELECT oao.publish_agent_version($1,$2,$3,$4,$5,$6,$7) AS published) q`,
              [
                actor.organizationId,
                actor.projectId,
                c.req.param("agentId"),
                randomUUID(),
                config,
                requestHash(config),
                actor.id,
              ],
            );
            const version = publicValue(result.rows[0]) as Readonly<
              Record<string, unknown>
            >;
            await dependencies.store.appendAudit(tx, actor, {
              action: "agent_version.published",
              resourceType: "agent_version",
              resourceId: String(version.id),
              detail: {
                agentId: c.req.param("agentId"),
                version: Number(version.version),
              },
            });
            return version;
          },
        });
        c.header("idempotency-replayed", String(response.replayed));
        return c.json(response.body, 201);
      },
    );
  });
}

function registerRunRoutes(
  app: Hono<{ Variables: Variables }>,
  dependencies: ApiDependencies,
): void {
  app.get("/v1/projects/:projectId/sessions", async (c) => {
    const actor = assertProject(c);
    const limit = parseLimit(c.req.query("limit"));
    const cursor = decodeListCursor(c.req.query("cursor"));
    return dependencies.store.transaction(actor, "session:read", async (tx) => {
      const condition = dependencies.store.cursorCondition(
        cursor,
        "s.last_activity_at",
        3,
        "s.id",
      );
      const result = await tx.query(
        `SELECT s.id,s.organization_id,s.project_id,s.thread_id,s.agent_version_id,t.title,
                d.id AS agent_id,d.name AS agent_name,v.version AS agent_version,
                v.config->>'modelPreset' AS model,lr.id AS latest_run_id,
                COALESCE(lr.state::text,'queued') AS status,
                lr.created_at AS started_at,lr.settled_at AS completed_at,
                COALESCE(ss.input_tokens,0)::float8 AS input_tokens,
                COALESCE(ss.output_tokens,0)::float8 AS output_tokens,
                COALESCE(ss.cache_read_tokens,0)::float8 AS cache_read_tokens,
                COALESCE(ss.cache_write_tokens,0)::float8 AS cache_write_tokens,
                COALESCE(ss.cost_microunits,0)::float8 AS cost_microunits,
                CASE WHEN COALESCE(mi.invocations,0)=0 THEN 'unavailable'
                     WHEN mi.unavailable=mi.invocations THEN 'unavailable'
                     WHEN mi.unpriced>0 THEN 'unpriced'
                     WHEN mi.provider_observed=mi.invocations THEN 'provider_observed'
                     ELSE 'estimated' END AS cost_provenance,
                delegation.parent_session_id,delegation.delegate_key,
                s.created_at,s.last_activity_at
         FROM oao.sessions s
         JOIN oao.threads t ON t.organization_id=s.organization_id AND t.project_id=s.project_id AND t.id=s.thread_id
         JOIN oao.agent_versions v ON v.organization_id=s.organization_id AND v.project_id=s.project_id AND v.id=s.agent_version_id
         JOIN oao.agent_definitions d ON d.organization_id=v.organization_id AND d.project_id=v.project_id AND d.id=v.agent_definition_id
         LEFT JOIN oao.session_summaries ss ON ss.organization_id=s.organization_id AND ss.project_id=s.project_id AND ss.session_id=s.id
         LEFT JOIN LATERAL (
           SELECT r.id,r.state,r.created_at,r.settled_at FROM oao.runs r
           WHERE r.organization_id=s.organization_id AND r.project_id=s.project_id AND r.session_id=s.id
           ORDER BY r.created_at DESC,r.id DESC LIMIT 1
         ) lr ON true
         LEFT JOIN LATERAL (
           SELECT count(*)::int AS invocations,
                  count(*) FILTER (WHERE m.usage_source='unavailable')::int AS unavailable,
                  count(*) FILTER (WHERE ${UNPRICED_INVOCATION_SQL})::int AS unpriced,
                  count(*) FILTER (WHERE m.usage_source='provider_reported')::int AS provider_observed
           FROM oao.model_invocations m JOIN oao.runs r
             ON r.organization_id=m.organization_id AND r.project_id=m.project_id AND r.id=m.run_id
           WHERE r.organization_id=s.organization_id AND r.project_id=s.project_id AND r.session_id=s.id
         ) mi ON true
         LEFT JOIN LATERAL (
           SELECT relation.parent_session_id,relation.delegate_key
           FROM oao.agent_delegations relation
           WHERE relation.organization_id=s.organization_id
             AND relation.project_id=s.project_id
             AND relation.child_session_id=s.id
           ORDER BY relation.created_at,relation.id
           LIMIT 1
         ) delegation ON true
         WHERE s.organization_id=$1 AND s.project_id=$2${condition.sql}
         ORDER BY s.last_activity_at DESC,s.id DESC LIMIT $${3 + condition.values.length}`,
        [actor.organizationId, actor.projectId, ...condition.values, limit + 1],
      );
      return c.json(pagination(rows(result), limit, "lastActivityAt"));
    });
  });

  app.get("/v1/projects/:projectId/sessions/:sessionId/files", async (c) => {
    const actor = assertProject(c);
    const backup = await dependencies.store.transaction(
      actor,
      "session:read",
      (tx) => sessionWorkspaceBackup(tx, actor, c.req.param("sessionId")),
    );
    if (!backup) throw new HttpApiError("not_found", "Session not found");
    if (!completeSessionWorkspaceBackup(backup))
      return c.json({
        data: [],
        generation: null,
        backedUpAt: null,
        lastRunId: null,
      });
    const { manifest } = await loadSessionWorkspaceManifest(
      dependencies,
      actor,
      backup,
    );
    return c.json({
      data: manifest.files,
      generation: Number(backup.generation),
      backedUpAt: new Date(backup.backed_up_at).toISOString(),
      lastRunId: backup.last_run_id,
    });
  });

  app.get(
    "/v1/projects/:projectId/sessions/:sessionId/files/:filePath{.+}",
    async (c) => {
      const actor = assertProject(c);
      const filePath = parseSessionWorkspaceFilePath(c.req.param("filePath"));
      const backup = await dependencies.store.transaction(
        actor,
        "session:read",
        (tx) => sessionWorkspaceBackup(tx, actor, c.req.param("sessionId")),
      );
      if (!backup) throw new HttpApiError("not_found", "Session not found");
      if (!completeSessionWorkspaceBackup(backup))
        throw new HttpApiError(
          "not_found",
          "Session does not have a persisted workspace backup",
        );
      const { resolution, manifest } = await loadSessionWorkspaceManifest(
        dependencies,
        actor,
        backup,
      );
      const file = manifest.files.find((entry) => entry.path === filePath);
      if (!file)
        throw new HttpApiError(
          "not_found",
          "File is not present in the persisted workspace backup",
        );
      const stored = await resolution.store.get({
        tenant: actor,
        key: backup.object_key,
      });
      if (
        !stored ||
        stored.bytes.byteLength !== Number(backup.content_length) ||
        createHash("sha256").update(stored.bytes).digest("hex") !==
          backup.archive_sha256
      )
        throw new HttpApiError(
          "conflict",
          "The workspace backup failed integrity validation",
        );
      let body: ReadableStream<Uint8Array>;
      try {
        body = await streamWorkspaceBackupFile(stored.bytes, file);
      } catch {
        throw new HttpApiError(
          "conflict",
          "The workspace backup file failed integrity validation",
        );
      }
      c.header("content-type", "application/octet-stream");
      c.header("content-length", String(file.sizeBytes));
      c.header("content-disposition", contentDisposition(file.name));
      return c.body(body);
    },
  );

  app.post("/v1/projects/:projectId/sessions", async (c) => {
    const actor = assertProject(c);
    const body = await readJsonObject(c.req.raw);
    const idem = idempotencyKey(c.req.raw);
    const submittedAgentVersionId =
      body.agentVersionId === undefined
        ? undefined
        : requiredString(body.agentVersionId, "agentVersionId", 50);
    const submittedAgentId =
      body.agentId === undefined
        ? undefined
        : requiredString(body.agentId, "agentId", 50);
    if (!submittedAgentVersionId && !submittedAgentId)
      throw new HttpApiError(
        "bad_request",
        "agentVersionId or agentId is required",
      );
    const files = parseRunFiles(body.files);
    const promptCache = parsePromptCache(body.promptCache);
    const initialMessage = parseInitialMessage(
      body.initialMessage,
      files,
      promptCache?.prefixChars ?? 0,
    );
    const title = optionalString(body.title, "title", 500);
    let cleanupUploadedFiles: (() => Promise<void>) | undefined;
    try {
      return await dependencies.store.transaction(
        actor,
        ["session:write", "run:create"],
        async (tx) => {
          const response = await dependencies.store.idempotent(tx, actor, {
            scope: "POST:/sessions",
            key: idem,
            hash: requestHash(body),
            status: 201,
            execute: async () => {
              const threadId = randomUUID();
              const sessionId = randomUUID();
              const runId = randomUUID();
              const messageId = randomUUID();
              let agentVersionId = submittedAgentVersionId;
              if (submittedAgentId) {
                const definition = await tx.query<{
                  latest_version_id: string | null;
                }>(
                  `SELECT latest_version_id FROM oao.agent_definitions
                 WHERE organization_id=$1 AND project_id=$2 AND id=$3
                   AND archived_at IS NULL FOR SHARE`,
                  [actor.organizationId, actor.projectId, submittedAgentId],
                );
                if (definition.rows.length === 0)
                  throw new HttpApiError("not_found", "Agent not found");
                const latestVersionId = definition.rows[0]?.latest_version_id;
                if (!latestVersionId)
                  throw new HttpApiError(
                    "conflict",
                    "Agent does not have a published version",
                  );
                if (agentVersionId && agentVersionId !== latestVersionId)
                  throw new HttpApiError(
                    "bad_request",
                    "agentVersionId is not the agent's latest published version",
                  );
                agentVersionId = latestVersionId;
              }
              if (!agentVersionId)
                throw new HttpApiError(
                  "conflict",
                  "Agent does not have a published version",
                );
              const owner = await tx.query<{
                id: string;
                model_preset: string | null;
              }>(
                `SELECT v.id, v.config->>'modelPreset' AS model_preset
                   FROM oao.agent_versions v
                   JOIN oao.agent_definitions d ON d.organization_id=v.organization_id
                     AND d.project_id=v.project_id AND d.id=v.agent_definition_id
                  WHERE v.organization_id=$1 AND v.project_id=$2 AND v.id=$3
                    AND d.archived_at IS NULL
                  FOR SHARE OF d`,
                [actor.organizationId, actor.projectId, agentVersionId],
              );
              if (!owner.rows[0])
                throw new HttpApiError("not_found", "Agent version not found");
              // The stored, lowercase form, so the version resolution and
              // its lookups compare one spelling of the ID.
              agentVersionId = owner.rows[0].id;
              if (promptCache && promptCache.prefixChars > 0) {
                const maxPrefixChars =
                  await currentModelPresetPromptCachePrefixLimit(
                    tx,
                    actor,
                    owner.rows[0].model_preset,
                  );
                if (promptCache.prefixChars > maxPrefixChars)
                  throw new HttpApiError(
                    "bad_request",
                    `The cached start of initialMessage (promptCache.prefixChars) must be at most ${maxPrefixChars} characters`,
                  );
              }
              await assertAgentCanInspectRunFiles(
                tx,
                actor,
                agentVersionId,
                files,
              );
              // Delegates and Skills that follow the latest version resolve
              // now, once for the whole session tree, so a later publication
              // never changes what this session runs.
              const resolvedVersions = await resolveSessionVersions(tx, actor, {
                rootSessionId: sessionId,
                rootAgentVersionId: agentVersionId,
                resolvedAt: new Date().toISOString(),
              });
              const uploaded = await storeRunFiles(
                dependencies.runFileStorage,
                actor,
                runId,
                files,
              );
              cleanupUploadedFiles = uploaded.cleanup;
              const result = await tx.query(
                `WITH thread AS (
                 INSERT INTO oao.threads (organization_id,project_id,id,title)
                 VALUES ($1,$2,$3,$4) RETURNING id
               ), session AS (
                 INSERT INTO oao.sessions (organization_id,project_id,id,thread_id,agent_version_id)
                 VALUES ($1,$2,$5,$3,$6) RETURNING *
               ), run AS (
                 INSERT INTO oao.runs
                   (organization_id,project_id,id,thread_id,session_id,agent_version_id,created_by_principal_id,idempotency_key,input_public,requested_by_run_id)
                 VALUES ($1,$2,$7,$3,$5,$6,$8,$9,$10,$13) RETURNING *
               ), message AS (
                 INSERT INTO oao.messages
                   (organization_id,project_id,id,thread_id,run_id,role,redacted_content)
                 VALUES ($1,$2,$11,$3,$7,'user',$12)
               )
               SELECT row_to_json(session) AS session,row_to_json(run) AS run FROM session,run`,
                [
                  actor.organizationId,
                  actor.projectId,
                  threadId,
                  title ?? null,
                  sessionId,
                  agentVersionId,
                  runId,
                  actor.id,
                  idem,
                  {
                    message: initialMessage,
                    ...(uploaded.files.length
                      ? { files: publicRunFiles(uploaded.files) }
                      : {}),
                  },
                  messageId,
                  initialMessage,
                  actor.actingRunId ?? null,
                ],
              );
              const session = publicValue(result.rows[0]?.session) as Readonly<
                Record<string, unknown>
              >;
              const run = publicValue(result.rows[0]?.run) as Readonly<
                Record<string, unknown>
              >;
              if (promptCache)
                await tx.query(
                  `INSERT INTO oao.session_prompt_caches (
                     organization_id,project_id,session_id,cache_key,
                     initial_run_id,initial_prefix_chars
                   ) VALUES ($1,$2,$3,$4,$5,$6)`,
                  [
                    actor.organizationId,
                    actor.projectId,
                    sessionId,
                    promptCache.key,
                    runId,
                    promptCache.prefixChars,
                  ],
                );
              await bindSessionVersions(
                tx,
                actor,
                sessionId,
                agentVersionId,
                resolvedVersions,
              );
              const skillCount =
                resolvedVersions.agentVersions.find(
                  (entry) => entry.agentVersionId === agentVersionId,
                )?.skills.length ?? 0;
              const mcpBindings = await tx.query(
                `INSERT INTO oao.session_mcp_bindings (
                   organization_id,project_id,session_id,agent_version_id,
                   toolset_version_id,credential_policy_version_id,namespace
                 )
                 SELECT organization_id,project_id,$3,agent_version_id,
                        toolset_version_id,credential_policy_version_id,namespace
                   FROM oao.agent_version_mcp_bindings
                  WHERE organization_id=$1 AND project_id=$2
                    AND agent_version_id=$4
                 RETURNING toolset_version_id`,
                [
                  actor.organizationId,
                  actor.projectId,
                  sessionId,
                  agentVersionId,
                ],
              );
              if (
                (mcpBindings.rowCount ?? 0) > 0 &&
                !actor.scopes.has("*") &&
                !actor.scopes.has("mcp:execute")
              )
                throw new HttpApiError(
                  "forbidden",
                  "mcp:execute is required to create a session for this agent version",
                );
              await dependencies.store.appendEvent(tx, actor, {
                aggregateType: "run",
                aggregateId: runId,
                kind: "run.created",
                payload: { state: "queued", sessionId },
              });
              await dependencies.store.appendEvent(tx, actor, {
                aggregateType: "thread",
                aggregateId: threadId,
                kind: "message.created",
                payload: {
                  messageId,
                  runId,
                  role: "user",
                  fileCount: files.length,
                },
              });
              await dependencies.store.appendAudit(tx, actor, {
                action: "session.created",
                resourceType: "session",
                resourceId: sessionId,
                detail: {
                  initialRunId: runId,
                  fileCount: files.length,
                  skillCount,
                  mcpBindingCount: mcpBindings.rowCount ?? 0,
                },
              });
              await dependencies.runtimeCommands.enqueue(tx, {
                organizationId: actor.organizationId,
                projectId: actor.projectId,
                runId,
                kind: "admit",
                payload: { reason: "api_session_created" },
              });
              return {
                ...session,
                run,
                latestRunId: runId,
                status: "queued",
                resolvedVersions,
              };
            },
          });
          c.header("idempotency-replayed", String(response.replayed));
          return c.json(response.body, 201);
        },
      );
    } catch (error) {
      await cleanupUploadedFiles?.();
      throw error;
    }
  });

  app.get("/v1/projects/:projectId/usage", async (c) => {
    const actor = assertProject(c);
    const groupBy = (c.req.query("groupBy") ?? "day") as ProjectUsageGroup;
    if (!["hour", "day", "agent", "model"].includes(groupBy))
      throw new HttpApiError(
        "bad_request",
        "groupBy must be hour, day, agent, or model",
      );
    const to = new Date(c.req.query("to") ?? Date.now());
    const from = new Date(
      c.req.query("from") ?? to.getTime() - USAGE_DEFAULT_PERIOD_MS,
    );
    if (
      !Number.isFinite(from.getTime()) ||
      !Number.isFinite(to.getTime()) ||
      from >= to ||
      to.getTime() - from.getTime() > USAGE_MAX_PERIOD_MS
    )
      throw new HttpApiError(
        "bad_request",
        "from and to must be timestamps at most 366 days apart, with from before to",
      );
    if (
      groupBy === "hour" &&
      to.getTime() - from.getTime() > USAGE_DASHBOARD_HOURLY_MAX_PERIOD_MS
    )
      throw new HttpApiError(
        "bad_request",
        "hourly usage requires from and to to be at most 31 days apart",
      );
    return dependencies.store.transaction(actor, "session:read", async (tx) =>
      c.json(await readProjectUsage(tx, actor, { from, to, groupBy })),
    );
  });

  app.get("/v1/projects/:projectId/usage/dashboard", async (c) => {
    const actor = assertProject(c);
    const to = new Date(c.req.query("to") ?? Date.now());
    const from = new Date(
      c.req.query("from") ?? to.getTime() - USAGE_DASHBOARD_DEFAULT_PERIOD_MS,
    );
    if (
      !Number.isFinite(from.getTime()) ||
      !Number.isFinite(to.getTime()) ||
      from >= to ||
      to.getTime() - from.getTime() > USAGE_MAX_PERIOD_MS
    )
      throw new HttpApiError(
        "bad_request",
        "from and to must be timestamps at most 366 days apart, with from before to",
      );
    const spanMs = to.getTime() - from.getTime();
    const rawBucket = c.req.query("bucket");
    const bucket: ProjectUsageBucket =
      rawBucket === undefined
        ? spanMs <= USAGE_DASHBOARD_HOURLY_DEFAULT_THRESHOLD_MS
          ? "hour"
          : "day"
        : (rawBucket as ProjectUsageBucket);
    if (bucket !== "hour" && bucket !== "day")
      throw new HttpApiError("bad_request", "bucket must be hour or day");
    if (bucket === "hour" && spanMs > USAGE_DASHBOARD_HOURLY_MAX_PERIOD_MS)
      throw new HttpApiError(
        "bad_request",
        "hourly dashboard requires from and to to be at most 31 days apart",
      );
    const agentId = c.req.query("agentId") || null;
    if (agentId && !USAGE_FILTER_UUID_PATTERN.test(agentId))
      throw new HttpApiError("bad_request", "agentId must be a valid UUID");
    const model = c.req.query("model") || null;
    if (model && model.length > 300)
      throw new HttpApiError(
        "bad_request",
        "model must be at most 300 characters",
      );
    return dependencies.store.transaction(
      actor,
      "session:read",
      async (tx) =>
        c.json(
          await readProjectUsageDashboard(tx, actor, {
            from,
            to,
            bucket,
            agentId,
            model,
          }),
        ),
      { snapshot: true },
    );
  });

  app.get("/v1/projects/:projectId/sessions/:sessionId/usage", async (c) => {
    const actor = assertProject(c);
    return dependencies.store.transaction(actor, "session:read", async (tx) => {
      const usage = await readSessionUsage(tx, actor, c.req.param("sessionId"));
      if (!usage) throw new HttpApiError("not_found", "Session not found");
      return c.json(usage);
    });
  });

  app.get("/v1/projects/:projectId/sessions/:sessionId", async (c) => {
    const actor = assertProject(c);
    let include: ReadonlySet<SessionDetailSection> | undefined;
    try {
      include = parseSessionDetailInclude(c.req.query("include"));
    } catch (error) {
      throw new HttpApiError(
        "bad_request",
        error instanceof Error ? error.message : "Invalid include",
      );
    }
    // Without include every section is returned, as before include existed.
    const wants = (section: SessionDetailSection) =>
      include === undefined || include.has(section);
    const detail = await dependencies.store.transaction(
      actor,
      "session:read",
      async (tx) => {
        const result = await tx.query(
          `SELECT s.id,s.organization_id,s.project_id,s.thread_id,s.agent_version_id,t.title,
                d.id AS agent_id,d.name AS agent_name,v.version AS agent_version,
                v.config->>'modelPreset' AS model,
                COALESCE((
                  SELECT jsonb_agg(jsonb_build_object(
                    'name',tool.value->>'name',
                    'description',tool.value->>'description',
                    'owner',tool.value->>'owner',
                    'approval',tool.value->>'approval'
                  ) ORDER BY tool.ordinality)
                  FROM jsonb_array_elements(COALESCE(v.config->'tools','[]'::jsonb))
                    WITH ORDINALITY AS tool(value,ordinality)
                ),'[]'::jsonb) || COALESCE((
                  SELECT jsonb_agg(jsonb_build_object(
                    'name',oao.mcp_tool_name(binding.namespace,selection.remote_tool_name),
                    'description',tool.description,
                    'owner','platform',
                    'approval',selection.approval
                  ) ORDER BY binding.namespace,selection.remote_tool_name)
                  FROM oao.session_mcp_bindings binding
                  JOIN oao.mcp_toolset_versions toolset
                    ON toolset.organization_id=binding.organization_id
                   AND toolset.project_id=binding.project_id
                   AND toolset.id=binding.toolset_version_id
                  JOIN oao.mcp_toolset_version_tools selection
                    ON selection.organization_id=toolset.organization_id
                   AND selection.project_id=toolset.project_id
                   AND selection.toolset_version_id=toolset.id
                  JOIN oao.mcp_server_version_tools tool
                    ON tool.organization_id=selection.organization_id
                   AND tool.server_version_id=selection.server_version_id
                   AND tool.remote_tool_name=selection.remote_tool_name
                  WHERE binding.organization_id=s.organization_id
                    AND binding.project_id=s.project_id
                    AND binding.session_id=s.id
                ),'[]'::jsonb) AS tools,
                lr.id AS latest_run_id,lr.suggestion AS latest_run_suggestion,
                COALESCE(lr.state::text,'queued') AS status,
                lr.created_at AS started_at,lr.settled_at AS completed_at,
                COALESCE(ss.input_tokens,0)::float8 AS input_tokens,
                COALESCE(ss.output_tokens,0)::float8 AS output_tokens,
                COALESCE(ss.cache_read_tokens,0)::float8 AS cache_read_tokens,
                COALESCE(ss.cache_write_tokens,0)::float8 AS cache_write_tokens,
                COALESCE(ss.cost_microunits,0)::float8 AS cost_microunits,
                CASE WHEN COALESCE(mi.invocations,0)=0 THEN 'unavailable'
                     WHEN mi.unavailable=mi.invocations THEN 'unavailable'
                     WHEN mi.unpriced>0 THEN 'unpriced'
                     WHEN mi.provider_observed=mi.invocations THEN 'provider_observed'
                     ELSE 'estimated' END AS cost_provenance,
                s.created_at,s.last_activity_at
         FROM oao.sessions s
         JOIN oao.threads t ON t.organization_id=s.organization_id AND t.project_id=s.project_id AND t.id=s.thread_id
         JOIN oao.agent_versions v ON v.organization_id=s.organization_id AND v.project_id=s.project_id AND v.id=s.agent_version_id
         JOIN oao.agent_definitions d ON d.organization_id=v.organization_id AND d.project_id=v.project_id AND d.id=v.agent_definition_id
         LEFT JOIN oao.session_summaries ss ON ss.organization_id=s.organization_id AND ss.project_id=s.project_id AND ss.session_id=s.id
         LEFT JOIN LATERAL (
           SELECT r.id,r.state,r.created_at,r.settled_at,
                  oao.current_run_suggestion(r) AS suggestion
           FROM oao.runs r
           WHERE r.organization_id=s.organization_id AND r.project_id=s.project_id AND r.session_id=s.id
           ORDER BY r.created_at DESC,r.id DESC LIMIT 1
         ) lr ON true
         LEFT JOIN LATERAL (
           SELECT count(*)::int AS invocations,
                  count(*) FILTER (WHERE m.usage_source='unavailable')::int AS unavailable,
                  count(*) FILTER (WHERE ${UNPRICED_INVOCATION_SQL})::int AS unpriced,
                  count(*) FILTER (WHERE m.usage_source='provider_reported')::int AS provider_observed
           FROM oao.model_invocations m JOIN oao.runs r
             ON r.organization_id=m.organization_id AND r.project_id=m.project_id AND r.id=m.run_id
           WHERE r.organization_id=s.organization_id AND r.project_id=s.project_id AND r.session_id=s.id
         ) mi ON true
         WHERE s.organization_id=$1 AND s.project_id=$2 AND s.id=$3`,
          [actor.organizationId, actor.projectId, c.req.param("sessionId")],
        );
        const row = result.rows[0] as
          | (Record<string, unknown> & {
              readonly latest_run_id: string | null;
              readonly latest_run_suggestion: string | null;
            })
          | undefined;
        if (!row) throw new HttpApiError("not_found", "Session not found");
        const { latest_run_suggestion: latestSuggestion, ...header } = row;
        const session = publicValue(header) as Readonly<
          Record<string, unknown>
        >;
        const values: unknown[] = [
          actor.organizationId,
          actor.projectId,
          c.req.param("sessionId"),
        ];
        // Each section's statements run only when it is requested.
        const read = (sql: string) => tx.query(sql, values);
        const resolution = await tx.query<{ resolution: unknown }>(
          `SELECT resolution FROM oao.session_version_resolutions
          WHERE organization_id=$1 AND project_id=$2 AND session_id=$3`,
          values,
        );
        const body: Record<string, unknown> = {
          ...session,
          // Only the session's latest run can hold a suggestion that still applies.
          suggestion:
            latestSuggestion && row.latest_run_id
              ? { runId: row.latest_run_id, text: latestSuggestion }
              : null,
          // The exact versions this session tree runs; null for sessions that
          // started before versions were recorded.
          resolvedVersions: resolution.rows[0]?.resolution ?? null,
        };
        if (wants("skills"))
          body.skills = rows(
            await read(
              `SELECT binding.skill_version_id,binding.skill_name AS name,
                  version.skill_id,version.version,version.description,
                  encode(version.content_hash,'hex') AS content_hash,
                  lifecycle.status
           FROM oao.session_skill_bindings binding
           JOIN oao.skill_versions version
             ON version.organization_id=binding.organization_id
            AND version.project_id=binding.project_id
            AND version.id=binding.skill_version_id
           JOIN oao.skill_version_lifecycle lifecycle
             ON lifecycle.organization_id=version.organization_id
            AND lifecycle.project_id=version.project_id
            AND lifecycle.skill_version_id=version.id
           WHERE binding.organization_id=$1 AND binding.project_id=$2
             AND binding.session_id=$3
           ORDER BY binding.skill_name`,
            ),
          );
        if (wants("delegations"))
          body.delegations = rows(
            await read(
              `SELECT delegation.id,delegation.parent_run_id,delegation.parent_thread_id,
                  delegation.parent_session_id,delegation.parent_agent_version_id,
                  delegation.delegate_key,delegation.child_agent_version_id,
                  delegation.child_thread_id,delegation.child_session_id,
                  delegation.workspace_id,delegation.state,
                  CASE WHEN delegation.parent_session_id=$3
                    THEN 'outgoing' ELSE 'parent' END AS direction,
                  latest.child_run_id AS latest_child_run_id,
                  latest.state AS latest_child_run_state,
                  delegation.created_at,delegation.updated_at
             FROM oao.agent_delegations delegation
             JOIN LATERAL (
               SELECT link.child_run_id,child.state::text AS state
                 FROM oao.delegation_runs link
                 JOIN oao.runs child ON child.organization_id=link.organization_id
                  AND child.project_id=link.project_id AND child.id=link.child_run_id
                WHERE link.organization_id=delegation.organization_id
                  AND link.project_id=delegation.project_id
                  AND link.delegation_id=delegation.id
                ORDER BY link.ordinal DESC LIMIT 1
             ) latest ON true
            WHERE delegation.organization_id=$1 AND delegation.project_id=$2
              AND (delegation.parent_session_id=$3 OR delegation.child_session_id=$3)
            ORDER BY delegation.created_at,delegation.id`,
            ),
          );
        if (wants("runs"))
          body.runs = rows(
            await read(
              `SELECT id,thread_id,session_id,agent_version_id,state,cancellation_requested_at,
                    admitted_at,settled_at,oao.current_run_suggestion(runs) AS suggestion,
                    created_at,updated_at
             FROM oao.runs WHERE organization_id=$1 AND project_id=$2 AND session_id=$3
             ORDER BY created_at,id`,
            ),
          );
        if (wants("transcript"))
          body.transcript = rows(
            await read(
              `SELECT m.id,m.organization_id,m.project_id,m.thread_id,m.run_id,m.role,
                m.redacted_content,m.delivery_kind,m.steering_message_id,m.created_at,
                  CASE WHEN m.role='user' THEN COALESCE((
                    SELECT jsonb_agg(jsonb_build_object(
                      'id',f.value->>'id','organization_id',m.organization_id,
                      'project_id',m.project_id,'run_id',m.run_id,'message_id',m.id,
                      'name',f.value->>'name','content_type',f.value->>'contentType',
                      'size_bytes',(f.value->>'sizeBytes')::int,
                      'sha256',f.value->>'sha256',
                      'storage_provider_id',f.value->>'storageProviderId',
                      'object_key',f.value->>'objectKey','created_at',m.created_at
                    ) ORDER BY f.ordinality)
                    FROM jsonb_array_elements(
                      COALESCE(
                        CASE WHEN m.steering_message_id IS NOT NULL
                          THEN sm.input_public->'files'
                          ELSE r.input_public->'files' END,
                        '[]'::jsonb
                      )
                    ) WITH ORDINALITY AS f(value,ordinality)
                  ),'[]'::jsonb) ELSE '[]'::jsonb END AS files
             FROM oao.messages m JOIN oao.runs r
               ON r.organization_id=m.organization_id AND r.project_id=m.project_id AND r.id=m.run_id
             LEFT JOIN oao.run_steering_messages sm
               ON sm.organization_id=m.organization_id AND sm.project_id=m.project_id AND sm.id=m.steering_message_id
             WHERE r.organization_id=$1 AND r.project_id=$2 AND r.session_id=$3
             ORDER BY m.created_at,m.id`,
            ),
          );
        if (wants("transcript") || wants("pendingWork"))
          body.steeringMessages = rows(
            await read(
              `SELECT ${STEERING_MESSAGE_SELECT}
                 FROM oao.run_steering_messages sm
                WHERE sm.organization_id=$1 AND sm.project_id=$2 AND sm.session_id=$3
                ORDER BY sm.created_at,sm.id`,
            ),
          );
        if (wants("timeline"))
          body.timeline = rows(
            await read(
              `SELECT e.run_id,e.entry_sequence,e.entry_type,e.started_at,e.completed_at,e.safe_detail
             FROM oao.timeline_entries e JOIN oao.runs r
               ON r.organization_id=e.organization_id AND r.project_id=e.project_id AND r.id=e.run_id
             WHERE r.organization_id=$1 AND r.project_id=$2 AND r.session_id=$3
             ORDER BY r.created_at,e.entry_sequence`,
            ),
          );
        const needsToolWork = wants("pendingWork") || wants("debug");
        const toolCalls = needsToolWork
          ? rows(
              await read(
                `SELECT c.id,c.run_id,c.tool_name,c.owner,c.stage,c.safe_arguments,c.claim_fence,
                    c.lease_expires_at,c.flue_tool_call_ref,c.created_at,c.updated_at,
                    result.safe_result
             FROM oao.tool_calls c JOIN oao.runs r
               ON r.organization_id=c.organization_id AND r.project_id=c.project_id AND r.id=c.run_id
             LEFT JOIN oao.tool_call_results result
               ON result.organization_id=c.organization_id
              AND result.project_id=c.project_id AND result.tool_call_id=c.id
             WHERE r.organization_id=$1 AND r.project_id=$2 AND r.session_id=$3
             ORDER BY c.created_at,c.id`,
              ),
            )
          : [];
        const approvals = needsToolWork
          ? rows(
              await read(
                `SELECT a.id,a.run_id,a.tool_call_id,a.status,a.summary,a.expires_at,
                    a.resolved_by_principal_id,a.resolved_at,a.created_at
             FROM oao.approvals a JOIN oao.runs r
               ON r.organization_id=a.organization_id AND r.project_id=a.project_id AND r.id=a.run_id
             WHERE r.organization_id=$1 AND r.project_id=$2 AND r.session_id=$3
             ORDER BY a.created_at,a.id`,
              ),
            )
          : [];
        if (wants("pendingWork"))
          body.pendingWork = [
            ...toolCalls.filter((item) =>
              [
                "caller_pending",
                "caller_claimed",
                "platform_ready",
                "platform_executing",
              ].includes(String((item as Record<string, unknown>).stage)),
            ),
            ...approvals.filter(
              (item) => (item as Record<string, unknown>).status === "pending",
            ),
          ];
        if (!wants("debug")) return { body };
        const productEvents = rows(
          await read(
            `SELECT e.project_position,e.id,e.aggregate_type,e.aggregate_id,e.aggregate_sequence,
                    e.event_kind,e.public_payload,e.occurred_at
             FROM oao.product_events e WHERE e.organization_id=$1 AND e.project_id=$2
               AND e.aggregate_id = ANY (ARRAY[$3::uuid] || ARRAY(
                 SELECT r.id FROM oao.runs r WHERE r.organization_id=$1 AND r.project_id=$2 AND r.session_id=$3
               )) ORDER BY e.project_position`,
          ),
        );
        const modelInvocations = rows(
          await read(
            `SELECT m.id,m.run_id,m.attempt,m.provider_key,m.model_key,m.provider_request_id,
                    m.status,m.input_tokens,m.output_tokens,m.cache_read_tokens,
                    m.cache_write_tokens,m.cost_microunits,m.usage_source,
                    m.pricing_snapshot,m.provider_route,m.safe_request,m.safe_response,
                    m.started_at,m.completed_at
             FROM oao.model_invocations m JOIN oao.runs r
               ON r.organization_id=m.organization_id AND r.project_id=m.project_id AND r.id=m.run_id
             WHERE r.organization_id=$1 AND r.project_id=$2 AND r.session_id=$3
             ORDER BY m.started_at,m.attempt`,
          ),
        );
        const sandboxCommands = rows(
          await read(
            `SELECT c.id,c.run_id,c.state,
                    c.safe_command->>'toolName' AS tool_name,
                    NULLIF(c.safe_command->>'path','') AS path,
                    NULLIF(c.safe_command->>'commandName','') AS command_name,
                    NULLIF(c.safe_command->>'origin','') AS origin,
                    NULLIF(c.safe_command->>'action','') AS action,
                    c.command_key,c.safe_command,c.safe_result,
                    c.created_at,c.started_at,c.completed_at
             FROM oao.sandbox_commands c JOIN oao.runs r
               ON r.organization_id=c.organization_id AND r.project_id=c.project_id AND r.id=c.run_id
             WHERE r.organization_id=$1 AND r.project_id=$2 AND r.session_id=$3
             ORDER BY c.created_at,c.id`,
          ),
        );
        const sandboxes = rows(
          await read(
            `SELECT id,run_id,thread_id,session_id,provider,provider_ref,target_preference,provider_target,
                    state,egress_policy,safe_error,created_at,updated_at,stopped_at
             FROM oao.sandbox_instances WHERE organization_id=$1 AND project_id=$2 AND session_id=$3
             ORDER BY created_at,id`,
          ),
        );
        const workspaceBackups = await tx.query<WorkspaceBackupReadRow>(
          `SELECT b.thread_id,b.session_id,b.last_run_id,b.storage_provider_id,
                  p.provider_key,p.display_name,p.provider_type,p.bucket,
                  b.object_key,b.content_length::text,
                  encode(b.content_sha256,'hex') AS archive_sha256,b.generation::text,
                  b.backed_up_at,b.last_restored_at
             FROM oao.sessions workspace_session
             JOIN oao.thread_workspace_bindings binding
               ON binding.organization_id=workspace_session.organization_id
              AND binding.project_id=workspace_session.project_id
              AND binding.thread_id=workspace_session.thread_id
             JOIN oao.agent_workspaces workspace
               ON workspace.organization_id=binding.organization_id
              AND workspace.project_id=binding.project_id
              AND workspace.id=binding.workspace_id
             JOIN oao.thread_workspace_backups b
               ON b.organization_id=workspace.organization_id
              AND b.project_id=workspace.project_id
              AND b.thread_id=workspace.owner_thread_id
             JOIN oao.project_storage_providers p
               ON p.organization_id=b.organization_id
              AND p.id=b.storage_provider_id
            WHERE workspace_session.organization_id=$1
              AND workspace_session.project_id=$2
              AND workspace_session.id=$3`,
          values,
        );
        return {
          body,
          debug: {
            productEvents,
            modelInvocations,
            toolCalls,
            approvals,
            sandboxCommands,
            sandboxes,
          },
          workspaceBackups: workspaceBackups.rows,
        };
      },
    );
    if (!detail.debug) return c.json(detail.body);
    // Reading backup manifests from object storage happens after the
    // transaction, so it never holds a database connection meanwhile.
    return c.json({
      ...detail.body,
      debug: {
        ...detail.debug,
        workspaceBackups: await publicWorkspaceBackups(
          dependencies.runFileStorage,
          actor,
          detail.workspaceBackups,
        ),
      },
    });
  });

  app.get("/v1/projects/:projectId/delegations/:delegationId", async (c) => {
    const actor = assertProject(c);
    return dependencies.store.transaction(
      actor,
      "delegation:read",
      async (tx) => {
        const result = await tx.query(
          `SELECT delegation.id,delegation.organization_id,delegation.project_id,
                delegation.parent_run_id,delegation.parent_thread_id,
                delegation.parent_session_id,delegation.parent_agent_version_id,
                delegation.delegate_key,delegation.child_agent_version_id,
                delegation.child_thread_id,delegation.child_session_id,
                delegation.workspace_id,delegation.state,
                latest.child_run_id AS latest_child_run_id,
                latest.state AS latest_child_run_state,
                delegation.created_at,delegation.updated_at
           FROM oao.agent_delegations delegation
           JOIN LATERAL (
             SELECT link.child_run_id,child.state::text AS state
               FROM oao.delegation_runs link
               JOIN oao.runs child ON child.organization_id=link.organization_id
                AND child.project_id=link.project_id AND child.id=link.child_run_id
              WHERE link.organization_id=delegation.organization_id
                AND link.project_id=delegation.project_id
                AND link.delegation_id=delegation.id
              ORDER BY link.ordinal DESC LIMIT 1
           ) latest ON true
          WHERE delegation.organization_id=$1 AND delegation.project_id=$2
            AND delegation.id=$3`,
          [actor.organizationId, actor.projectId, c.req.param("delegationId")],
        );
        const delegation = publicValue(result.rows[0]);
        if (!delegation)
          throw new HttpApiError("not_found", "Delegation not found");
        return c.json(delegation);
      },
    );
  });

  app.post(
    "/v1/projects/:projectId/delegations/:delegationId/messages",
    async (c) => {
      const actor = assertProject(c);
      const body = await readJsonObject(c.req.raw);
      const idem = idempotencyKey(c.req.raw);
      const message = parseRunMessage(body.message, "message", []);
      const delegationId = c.req.param("delegationId");
      return dependencies.store.transaction(
        actor,
        ["delegation:message", "run:create"],
        async (tx) => {
          const response = await dependencies.store.idempotent(tx, actor, {
            scope: `POST:/delegations/${delegationId}/messages`,
            key: idem,
            hash: requestHash(body),
            status: 202,
            execute: async () => {
              const delegationResult = await tx.query<{
                child_thread_id: string;
                child_session_id: string;
                child_agent_version_id: string;
                state: string;
              }>(
                `SELECT child_thread_id,child_session_id,child_agent_version_id,state
                   FROM oao.agent_delegations
                  WHERE organization_id=$1 AND project_id=$2 AND id=$3
                  FOR UPDATE`,
                [actor.organizationId, actor.projectId, delegationId],
              );
              const delegation = delegationResult.rows[0];
              if (!delegation)
                throw new HttpApiError("not_found", "Delegation not found");
              if (delegation.state !== "active")
                throw new HttpApiError("conflict", "Delegation is cancelled");
              const latestResult = await tx.query<{
                ordinal: number;
                child_run_id: string;
                state: string;
              }>(
                `SELECT link.ordinal,link.child_run_id,child.state::text AS state
                   FROM oao.delegation_runs link
                   JOIN oao.runs child ON child.organization_id=link.organization_id
                    AND child.project_id=link.project_id AND child.id=link.child_run_id
                  WHERE link.organization_id=$1 AND link.project_id=$2
                    AND link.delegation_id=$3
                  ORDER BY link.ordinal DESC LIMIT 1`,
                [actor.organizationId, actor.projectId, delegationId],
              );
              const latest = latestResult.rows[0];
              if (
                !latest ||
                !["completed", "failed", "cancelled", "timed_out"].includes(
                  latest.state,
                )
              )
                throw new HttpApiError(
                  "conflict",
                  "The child agent is still running",
                );
              const ordinal = latest.ordinal + 1;
              const runId = randomUUID();
              const messageId = randomUUID();
              await tx.query(
                `INSERT INTO oao.runs (
                   organization_id,project_id,id,thread_id,session_id,agent_version_id,
                   created_by_principal_id,idempotency_key,input_public,requested_by_run_id
                 ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
                [
                  actor.organizationId,
                  actor.projectId,
                  runId,
                  delegation.child_thread_id,
                  delegation.child_session_id,
                  delegation.child_agent_version_id,
                  actor.id,
                  idem,
                  { message },
                  actor.actingRunId ?? null,
                ],
              );
              await tx.query(
                `INSERT INTO oao.messages (
                   organization_id,project_id,id,thread_id,run_id,role,redacted_content
                 ) VALUES ($1,$2,$3,$4,$5,'user',$6)`,
                [
                  actor.organizationId,
                  actor.projectId,
                  messageId,
                  delegation.child_thread_id,
                  runId,
                  message,
                ],
              );
              await tx.query(
                `INSERT INTO oao.delegation_runs (
                   organization_id,project_id,delegation_id,ordinal,
                   requested_by_run_id,child_run_id,request_key,request_hash
                 ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
                [
                  actor.organizationId,
                  actor.projectId,
                  delegationId,
                  ordinal,
                  latest.child_run_id,
                  runId,
                  idem,
                  requestHash(body),
                ],
              );
              await tx.query(
                `UPDATE oao.agent_delegations SET updated_at=clock_timestamp()
                  WHERE organization_id=$1 AND project_id=$2 AND id=$3`,
                [actor.organizationId, actor.projectId, delegationId],
              );
              await dependencies.store.appendEvent(tx, actor, {
                aggregateType: "delegation",
                aggregateId: delegationId,
                kind: "delegation.follow_up_created",
                payload: {
                  childSessionId: delegation.child_session_id,
                  childRunId: runId,
                  ordinal,
                },
              });
              await dependencies.store.appendEvent(tx, actor, {
                aggregateType: "run",
                aggregateId: runId,
                kind: "run.created",
                payload: {
                  state: "queued",
                  sessionId: delegation.child_session_id,
                },
              });
              await dependencies.store.appendAudit(tx, actor, {
                action: "delegation.follow_up_created",
                resourceType: "delegation",
                resourceId: delegationId,
                detail: {
                  childRunId: runId,
                  childSessionId: delegation.child_session_id,
                  messageCharacters: message.length,
                },
              });
              await dependencies.runtimeCommands.enqueue(tx, {
                organizationId: actor.organizationId,
                projectId: actor.projectId,
                runId,
                kind: "admit",
                payload: { reason: "delegation_follow_up" },
              });
              return {
                delegationId,
                childSessionId: delegation.child_session_id,
                childRunId: runId,
                status: "queued",
              };
            },
          });
          c.header("idempotency-replayed", String(response.replayed));
          return c.json(response.body, 202);
        },
      );
    },
  );

  app.post(
    "/v1/projects/:projectId/delegations/:delegationId/cancel",
    async (c) => {
      const actor = assertProject(c);
      const idem = idempotencyKey(c.req.raw);
      const delegationId = c.req.param("delegationId");
      return dependencies.store.transaction(
        actor,
        ["delegation:cancel", "run:cancel"],
        async (tx) => {
          const response = await dependencies.store.idempotent(tx, actor, {
            scope: `POST:/delegations/${delegationId}/cancel`,
            key: idem,
            hash: requestHash({ delegationId }),
            status: 202,
            execute: async () => {
              const result = await tx.query<{
                state: string;
                child_run_id: string;
                child_run_state: string;
              }>(
                `SELECT delegation.state,latest.child_run_id,
                        latest.child_run_state
                   FROM oao.agent_delegations delegation
                   JOIN LATERAL (
                     SELECT link.child_run_id,child.state::text AS child_run_state
                       FROM oao.delegation_runs link
                       JOIN oao.runs child ON child.organization_id=link.organization_id
                        AND child.project_id=link.project_id AND child.id=link.child_run_id
                      WHERE link.organization_id=delegation.organization_id
                        AND link.project_id=delegation.project_id
                        AND link.delegation_id=delegation.id
                      ORDER BY link.ordinal DESC LIMIT 1
                   ) latest ON true
                  WHERE delegation.organization_id=$1 AND delegation.project_id=$2
                    AND delegation.id=$3 FOR UPDATE OF delegation`,
                [actor.organizationId, actor.projectId, delegationId],
              );
              const delegation = result.rows[0];
              if (!delegation)
                throw new HttpApiError("not_found", "Delegation not found");
              if (delegation.state === "active") {
                await tx.query(
                  `UPDATE oao.agent_delegations SET state='cancelled',
                     cancelled_at=clock_timestamp(),updated_at=clock_timestamp()
                   WHERE organization_id=$1 AND project_id=$2 AND id=$3`,
                  [actor.organizationId, actor.projectId, delegationId],
                );
                if (
                  !["completed", "failed", "cancelled", "timed_out"].includes(
                    delegation.child_run_state,
                  )
                ) {
                  await tx.query(
                    "SELECT oao.request_run_cancellation($1,$2,$3)",
                    [
                      actor.organizationId,
                      actor.projectId,
                      delegation.child_run_id,
                    ],
                  );
                  await dependencies.runtimeCommands.enqueue(tx, {
                    organizationId: actor.organizationId,
                    projectId: actor.projectId,
                    runId: delegation.child_run_id,
                    kind: "cancel",
                    payload: { reason: "delegation_cancelled" },
                  });
                }
                await dependencies.store.appendEvent(tx, actor, {
                  aggregateType: "delegation",
                  aggregateId: delegationId,
                  kind: "delegation.cancelled",
                  payload: { childRunId: delegation.child_run_id },
                });
                await dependencies.store.appendAudit(tx, actor, {
                  action: "delegation.cancelled",
                  resourceType: "delegation",
                  resourceId: delegationId,
                  detail: { childRunId: delegation.child_run_id },
                });
              }
              return { delegationId, state: "cancelled" };
            },
          });
          c.header("idempotency-replayed", String(response.replayed));
          return c.json(response.body, 202);
        },
      );
    },
  );

  app.get("/v1/projects/:projectId/pending-work", async (c) => {
    const actor = assertProject(c);
    return dependencies.store.transaction(actor, "run:read", async (tx) => {
      const values: unknown[] = [actor.organizationId, actor.projectId];
      const tools = await tx.query(
        `SELECT 'tool' AS kind,c.id,c.run_id,r.session_id,t.title,c.tool_name,c.owner,c.stage,
                  c.safe_arguments,c.claim_fence,c.lease_holder_principal_id AS claimed_by,
                  c.lease_expires_at AS expires_at,c.created_at
           FROM oao.tool_calls c JOIN oao.runs r
             ON r.organization_id=c.organization_id AND r.project_id=c.project_id AND r.id=c.run_id
           JOIN oao.threads t ON t.organization_id=r.organization_id AND t.project_id=r.project_id AND t.id=r.thread_id
           WHERE c.organization_id=$1 AND c.project_id=$2
             AND c.stage IN ('caller_pending','caller_claimed','platform_ready','platform_executing')
           ORDER BY c.created_at,c.id`,
        values,
      );
      const approvals = await tx.query(
        `SELECT 'approval' AS kind,a.id,a.run_id,r.session_id,t.title,a.tool_call_id,
                  a.summary,a.status,a.created_at,a.expires_at
           FROM oao.approvals a JOIN oao.runs r
             ON r.organization_id=a.organization_id AND r.project_id=a.project_id AND r.id=a.run_id
           JOIN oao.threads t ON t.organization_id=r.organization_id AND t.project_id=r.project_id AND t.id=r.thread_id
           WHERE a.organization_id=$1 AND a.project_id=$2 AND a.status='pending'
           ORDER BY a.created_at,a.id`,
        values,
      );
      return c.json({ data: [...rows(tools), ...rows(approvals)] });
    });
  });

  app.get("/v1/projects/:projectId/threads", async (c) => {
    const actor = assertProject(c);
    const limit = parseLimit(c.req.query("limit"));
    const cursor = decodeListCursor(c.req.query("cursor"));
    return dependencies.store.transaction(actor, "session:read", async (tx) => {
      const condition = dependencies.store.cursorCondition(
        cursor,
        "created_at",
        3,
      );
      const result = await tx.query(
        `SELECT id,organization_id,project_id,title,created_at FROM oao.threads
         WHERE organization_id=$1 AND project_id=$2${condition.sql}
         ORDER BY created_at DESC,id DESC LIMIT $${3 + condition.values.length}`,
        [actor.organizationId, actor.projectId, ...condition.values, limit + 1],
      );
      return c.json(pagination(rows(result), limit, "createdAt"));
    });
  });

  app.get("/v1/projects/:projectId/threads/:threadId", async (c) => {
    const actor = assertProject(c);
    return dependencies.store.transaction(actor, "session:read", async (tx) => {
      const result = await tx.query(
        `SELECT id,organization_id,project_id,title,created_at FROM oao.threads
         WHERE organization_id=$1 AND project_id=$2 AND id=$3`,
        [actor.organizationId, actor.projectId, c.req.param("threadId")],
      );
      const thread = publicValue(result.rows[0]);
      if (!thread) throw new HttpApiError("not_found", "Thread not found");
      return c.json(thread);
    });
  });

  const createRun = async (c: ApiContext, resumeRunId?: string) => {
    const actor = assertProject(c);
    const body = await readJsonObject(c.req.raw);
    const idem = idempotencyKey(c.req.raw);
    const files = parseRunFiles(body.files);
    const messageField =
      body.message === undefined ? "redactedInput" : "message";
    const redactedInput = parseRunMessage(
      body.message ?? body.redactedInput,
      messageField,
      files,
    );
    const mode = resumeRunId
      ? parseRunSubmissionMode(
          body.mode === undefined || body.mode === "reject"
            ? "reject"
            : body.mode,
        )
      : parseRunSubmissionMode(body.mode);
    if (resumeRunId && mode !== "reject")
      throw new HttpApiError(
        "bad_request",
        "mode is not supported on run resume",
      );
    const cancelPendingApprovals = parseCancelPendingApprovals(
      body.cancelPendingApprovals,
    );
    if (cancelPendingApprovals && mode !== "steer")
      throw new HttpApiError(
        "bad_request",
        "cancelPendingApprovals is only supported when mode is steer",
      );
    const requiredActions: (
      "run:create" | "run:cancel" | "approval:resolve"
    )[] = ["run:create"];
    if (mode === "interrupt") requiredActions.push("run:cancel");
    if (cancelPendingApprovals) requiredActions.push("approval:resolve");
    const submittedSessionId = resumeRunId
      ? undefined
      : requiredString(c.req.param("sessionId"), "sessionId", 50);
    let cleanupUploadedFiles: (() => Promise<void>) | undefined;
    try {
      return await dependencies.store.transaction(
        actor,
        requiredActions,
        async (tx) => {
          const response = await dependencies.store.idempotent(tx, actor, {
            scope: resumeRunId
              ? `POST:/runs/${resumeRunId}/resume`
              : `POST:/sessions/${submittedSessionId}/runs`,
            key: idem,
            hash: requestHash(body),
            status: 202,
            execute: async () => {
              let sessionId = submittedSessionId;
              let parent:
                | {
                    readonly thread_id: string;
                    readonly agent_version_id: string;
                    readonly has_unsettled_run?: boolean;
                  }
                | undefined;
              let activeRun:
                | {
                    readonly id: string;
                    readonly thread_id: string;
                    readonly session_id: string;
                    readonly agent_version_id: string;
                    readonly state: string;
                    readonly cancellation_requested_at: Date | null;
                  }
                | undefined;
              if (resumeRunId) {
                const previousLookup = await tx.query<{
                  session_id: string;
                }>(
                  `SELECT session_id FROM oao.runs
                    WHERE organization_id=$1 AND project_id=$2 AND id=$3`,
                  [actor.organizationId, actor.projectId, resumeRunId],
                );
                const priorSessionId = previousLookup.rows[0]?.session_id;
                if (!priorSessionId)
                  throw new HttpApiError("not_found", "Run not found");
                // Always lock oao.sessions before oao.runs to prevent deadlocks
                // with concurrent session/run-message requests.
                await tx.query(
                  `SELECT 1 FROM oao.sessions
                    WHERE organization_id=$1 AND project_id=$2 AND id=$3 FOR UPDATE`,
                  [actor.organizationId, actor.projectId, priorSessionId],
                );
                const previous = await tx.query<{
                  state: string;
                  session_id: string;
                  thread_id: string;
                  agent_version_id: string;
                }>(
                  `SELECT state,session_id,thread_id,agent_version_id FROM oao.runs
               WHERE organization_id=$1 AND project_id=$2 AND id=$3 FOR UPDATE`,
                  [actor.organizationId, actor.projectId, resumeRunId],
                );
                const prior = previous.rows[0];
                if (!prior)
                  throw new HttpApiError("not_found", "Run not found");
                if (!TERMINAL_RUN_STATES.has(prior.state))
                  throw new HttpApiError(
                    "conflict",
                    "Only a settled run can be resumed",
                  );
                sessionId = prior.session_id;
                parent = prior;
              } else {
                const session = await tx.query<{
                  thread_id: string;
                  agent_version_id: string;
                  has_unsettled_run: boolean;
                }>(
                  `SELECT s.thread_id,s.agent_version_id,
                      EXISTS (
                        SELECT 1 FROM oao.runs r
                         WHERE r.organization_id=s.organization_id
                           AND r.project_id=s.project_id
                           AND r.session_id=s.id
                           AND r.state NOT IN ('completed','failed','cancelled','timed_out')
                      ) AS has_unsettled_run
               FROM oao.sessions s WHERE s.organization_id=$1 AND s.project_id=$2 AND s.id=$3 FOR UPDATE`,
                  [actor.organizationId, actor.projectId, sessionId],
                );
                parent = session.rows[0];
                if (!parent || !sessionId)
                  throw new HttpApiError("not_found", "Session not found");
                if (mode === "reject" && parent.has_unsettled_run)
                  throw new HttpApiError(
                    "conflict",
                    "The session's active run must settle before another message",
                  );
                if (mode === "steer" || mode === "interrupt") {
                  // Inspect the thread's admission head (or any in-flight run)
                  // first — even if cancellation was already requested — so a
                  // second interrupt while the active run drains never falls
                  // through and cancels an unrelated queued follow-up.
                  const headResult = await tx.query<{
                    id: string;
                    thread_id: string;
                    session_id: string;
                    agent_version_id: string;
                    state: string;
                    cancellation_requested_at: Date | null;
                  }>(
                    `SELECT r.id,r.thread_id,r.session_id,r.agent_version_id,
                            r.state::text AS state,r.cancellation_requested_at
                       FROM oao.runs r
                       LEFT JOIN oao.thread_admission_heads h
                         ON h.organization_id=r.organization_id
                        AND h.project_id=r.project_id
                        AND h.run_id=r.id
                      WHERE r.organization_id=$1 AND r.project_id=$2
                        AND r.session_id=$3
                        AND r.state NOT IN ('completed','failed','cancelled','timed_out')
                        AND (
                          h.run_id IS NOT NULL
                          OR r.state IN ('running','waiting_for_tool','waiting_for_approval')
                        )
                      ORDER BY
                        CASE WHEN h.run_id IS NOT NULL THEN 0 ELSE 1 END,
                        r.created_at ASC,r.id ASC
                      LIMIT 1 FOR UPDATE OF r`,
                    [actor.organizationId, actor.projectId, sessionId],
                  );
                  const headRun = headResult.rows[0];
                  if (headRun) {
                    if (
                      mode === "interrupt" ||
                      headRun.cancellation_requested_at === null
                    )
                      activeRun = headRun;
                  } else {
                    const activeResult = await tx.query<{
                      id: string;
                      thread_id: string;
                      session_id: string;
                      agent_version_id: string;
                      state: string;
                      cancellation_requested_at: Date | null;
                    }>(
                      `SELECT id,thread_id,session_id,agent_version_id,state::text AS state,
                              cancellation_requested_at
                         FROM oao.runs
                        WHERE organization_id=$1 AND project_id=$2 AND session_id=$3
                          AND state NOT IN ('completed','failed','cancelled','timed_out')
                          AND cancellation_requested_at IS NULL
                        ORDER BY queue_priority DESC,created_at ASC,id ASC
                        LIMIT 1 FOR UPDATE`,
                      [actor.organizationId, actor.projectId, sessionId],
                    );
                    activeRun = activeResult.rows[0];
                  }
                }
              }
              if (!parent || !sessionId)
                throw new HttpApiError("not_found", "Session not found");
              await assertAgentCanInspectRunFiles(
                tx,
                actor,
                parent.agent_version_id,
                files,
              );
              if (mode === "steer" && activeRun) {
                const steeringId = randomUUID();
                const messageId = randomUUID();
                const uploaded = await storeRunFiles(
                  dependencies.runFileStorage,
                  actor,
                  activeRun.id,
                  files,
                  steeringId,
                );
                cleanupUploadedFiles = uploaded.cleanup;
                const waitingOn = await detectRunWaitingOn(
                  tx,
                  actor,
                  activeRun.id,
                  cancelPendingApprovals,
                );
                const inputPublic = {
                  message: redactedInput,
                  ...(uploaded.files.length
                    ? { files: publicRunFiles(uploaded.files) }
                    : {}),
                };
                const insertedSteering = await tx.query(
                  `WITH inserted AS (
                     INSERT INTO oao.run_steering_messages (
                       organization_id,project_id,id,run_id,thread_id,session_id,
                       message_id,created_by_principal_id,idempotency_key,request_hash,
                       mode,on_settled,cancel_pending_approvals,state,input_public,waiting_on
                     ) VALUES (
                       $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'steer','create_run',$11,'queued',$12,$13
                     ) RETURNING *
                   )
                   SELECT ${STEERING_MESSAGE_SELECT} FROM inserted sm`,
                  [
                    actor.organizationId,
                    actor.projectId,
                    steeringId,
                    activeRun.id,
                    activeRun.thread_id,
                    activeRun.session_id,
                    messageId,
                    actor.id,
                    `session-run:${idem}`,
                    requestHash(body),
                    cancelPendingApprovals,
                    inputPublic,
                    waitingOn,
                  ],
                );
                await dependencies.store.appendEvent(tx, actor, {
                  aggregateType: "run",
                  aggregateId: activeRun.id,
                  kind: "run.steering_queued",
                  payload: {
                    sessionId: activeRun.session_id,
                    steeringMessageId: steeringId,
                    messageId,
                    mode: "steer",
                    cancelPendingApprovals,
                    waitingOn,
                    fileCount: files.length,
                  },
                });
                await dependencies.store.appendAudit(tx, actor, {
                  action: "run.steering_queued",
                  resourceType: "run",
                  resourceId: activeRun.id,
                  detail: {
                    steeringMessageId: steeringId,
                    mode: "steer",
                    cancelPendingApprovals,
                    fileCount: files.length,
                  },
                });
                await dependencies.runtimeCommands.enqueue(tx, {
                  organizationId: actor.organizationId,
                  projectId: actor.projectId,
                  runId: activeRun.id,
                  kind: "steer",
                  dispatchKey: `steer:${activeRun.id}:${steeringId}`,
                  payload: {
                    steeringMessageId: steeringId,
                    reason: "api_session_steer",
                  },
                });
                const currentRun = await tx.query(
                  `SELECT id,organization_id,project_id,thread_id,session_id,agent_version_id,
                          created_by_principal_id,state,cancellation_requested_at,admitted_at,
                          settled_at,oao.current_run_suggestion(runs) AS suggestion,
                          created_at,updated_at
                     FROM oao.runs
                    WHERE organization_id=$1 AND project_id=$2 AND id=$3`,
                  [actor.organizationId, actor.projectId, activeRun.id],
                );
                return {
                  ...(publicValue(currentRun.rows[0]) as Readonly<
                    Record<string, unknown>
                  >),
                  steeringMessage: publicValue(insertedSteering.rows[0]),
                };
              }

              let interruptedRunId: string | undefined;
              if (mode === "interrupt" && activeRun) {
                if (activeRun.cancellation_requested_at !== null) {
                  interruptedRunId = activeRun.id;
                } else {
                  const cancelResult = await tx.query<{ outcome: string }>(
                    "SELECT oao.request_run_cancellation($1,$2,$3) AS outcome",
                    [actor.organizationId, actor.projectId, activeRun.id],
                  );
                  const outcome =
                    cancelResult.rows[0]?.outcome ?? "already_settled";
                  if (outcome !== "already_settled") {
                    interruptedRunId = activeRun.id;
                    if (outcome === "cancelled_pre_admission") {
                      const cancelledSteers = await tx.query<{ id: string }>(
                        `UPDATE oao.run_steering_messages
                            SET state='cancelled',updated_at=clock_timestamp()
                          WHERE organization_id=$1 AND project_id=$2 AND run_id=$3
                            AND state IN ('queued','dispatched')
                          RETURNING id`,
                        [actor.organizationId, actor.projectId, activeRun.id],
                      );
                      for (const steer of cancelledSteers.rows)
                        await dependencies.store.appendEvent(tx, actor, {
                          aggregateType: "run",
                          aggregateId: activeRun.id,
                          kind: "run.steering_cancelled",
                          payload: {
                            sessionId,
                            steeringMessageId: steer.id,
                            reason: "run_cancelled",
                          },
                        });
                    }
                    await dependencies.store.appendEvent(tx, actor, {
                      aggregateType: "run",
                      aggregateId: activeRun.id,
                      kind: "run.cancellation_requested",
                      payload: { outcome, reason: "api_interrupt" },
                    });
                    await dependencies.store.appendAudit(tx, actor, {
                      action: "run.cancellation_requested",
                      resourceType: "run",
                      resourceId: activeRun.id,
                      detail: { outcome, reason: "api_interrupt" },
                    });
                    await dependencies.runtimeCommands.enqueue(tx, {
                      organizationId: actor.organizationId,
                      projectId: actor.projectId,
                      runId: activeRun.id,
                      kind: "cancel",
                      dispatchKey: `cancel-interrupt:${activeRun.id}`,
                      payload: { reason: "api_interrupt" },
                    });
                  }
                }
              }

              const runId = randomUUID();
              const messageId = randomUUID();
              const queuePriority =
                mode === "interrupt" && interruptedRunId ? 1 : 0;
              const uploaded = await storeRunFiles(
                dependencies.runFileStorage,
                actor,
                runId,
                files,
              );
              cleanupUploadedFiles = uploaded.cleanup;
              const result = await tx.query(
                `WITH run AS (
               INSERT INTO oao.runs
                 (organization_id,project_id,id,thread_id,session_id,agent_version_id,created_by_principal_id,idempotency_key,input_public,requested_by_run_id,queue_priority)
               VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$12,$13) RETURNING *
             ), message AS (
               INSERT INTO oao.messages
                 (organization_id,project_id,id,thread_id,run_id,role,redacted_content)
               VALUES ($1,$2,$10,$4,$3,'user',$11)
             )
             UPDATE oao.sessions SET last_activity_at=clock_timestamp()
             WHERE organization_id=$1 AND project_id=$2 AND id=$5
             RETURNING (SELECT row_to_json(run) FROM run) AS run`,
                [
                  actor.organizationId,
                  actor.projectId,
                  runId,
                  parent.thread_id,
                  sessionId,
                  parent.agent_version_id,
                  actor.id,
                  idem,
                  {
                    message: redactedInput,
                    ...(uploaded.files.length
                      ? { files: publicRunFiles(uploaded.files) }
                      : {}),
                  },
                  messageId,
                  redactedInput,
                  actor.actingRunId ?? null,
                  queuePriority,
                ],
              );
              await dependencies.store.appendEvent(tx, actor, {
                aggregateType: "run",
                aggregateId: runId,
                kind: "run.created",
                payload: {
                  state: "queued",
                  sessionId,
                  ...(mode !== "reject" ? { mode } : {}),
                  ...(interruptedRunId ? { interruptedRunId } : {}),
                },
              });
              await dependencies.store.appendEvent(tx, actor, {
                aggregateType: "thread",
                aggregateId: parent.thread_id,
                kind: "message.created",
                payload: {
                  messageId,
                  runId,
                  role: "user",
                  fileCount: files.length,
                },
              });
              await dependencies.store.appendAudit(tx, actor, {
                action: resumeRunId ? "run.resumed" : "run.created",
                resourceType: "run",
                resourceId: runId,
                detail: resumeRunId
                  ? { previousRunId: resumeRunId, fileCount: files.length }
                  : {
                      fileCount: files.length,
                      ...(mode !== "reject" ? { mode } : {}),
                      ...(interruptedRunId ? { interruptedRunId } : {}),
                    },
              });
              await dependencies.runtimeCommands.enqueue(tx, {
                organizationId: actor.organizationId,
                projectId: actor.projectId,
                runId,
                kind: "admit",
                payload: {
                  reason: resumeRunId
                    ? "api_resume"
                    : mode === "interrupt"
                      ? "api_interrupt"
                      : mode === "queue"
                        ? "api_queue"
                        : "api_submit",
                },
              });
              const createdRun = publicValue(result.rows[0]?.run) as Readonly<
                Record<string, unknown>
              >;
              return interruptedRunId
                ? { ...createdRun, interruptedRunId }
                : createdRun;
            },
          });
          c.header("idempotency-replayed", String(response.replayed));
          return c.json(response.body, 202);
        },
      );
    } catch (error) {
      await cleanupUploadedFiles?.();
      throw error;
    }
  };

  app.post("/v1/projects/:projectId/sessions/:sessionId/runs", (c) =>
    createRun(c),
  );
  app.post("/v1/projects/:projectId/runs/:runId/resume", (c) =>
    createRun(c, c.req.param("runId")),
  );

  app.get("/v1/projects/:projectId/runs", async (c) => {
    const actor = assertProject(c);
    const limit = parseLimit(c.req.query("limit"));
    const cursor = decodeListCursor(c.req.query("cursor"));
    return dependencies.store.transaction(actor, "run:read", async (tx) => {
      const condition = dependencies.store.cursorCondition(
        cursor,
        "created_at",
        3,
      );
      const result = await tx.query(
        `SELECT id,organization_id,project_id,thread_id,session_id,agent_version_id,created_by_principal_id,state,cancellation_requested_at,admitted_at,settled_at,
                oao.current_run_suggestion(runs) AS suggestion,created_at,updated_at
         FROM oao.runs WHERE organization_id=$1 AND project_id=$2${condition.sql}
         ORDER BY created_at DESC,id DESC LIMIT $${3 + condition.values.length}`,
        [actor.organizationId, actor.projectId, ...condition.values, limit + 1],
      );
      return c.json(pagination(rows(result), limit, "createdAt"));
    });
  });

  app.get("/v1/projects/:projectId/runs/:runId", async (c) => {
    const actor = assertProject(c);
    return dependencies.store.transaction(actor, "run:read", async (tx) => {
      const result = await tx.query(
        `SELECT id,organization_id,project_id,thread_id,session_id,agent_version_id,created_by_principal_id,state,cancellation_requested_at,admitted_at,settled_at,
                oao.current_run_suggestion(runs) AS suggestion,created_at,updated_at
         FROM oao.runs WHERE organization_id=$1 AND project_id=$2 AND id=$3`,
        [actor.organizationId, actor.projectId, c.req.param("runId")],
      );
      const run = publicValue(result.rows[0]);
      if (!run) throw new HttpApiError("not_found", "Run not found");
      return c.json(run);
    });
  });

  app.post("/v1/projects/:projectId/runs/:runId/cancel", async (c) => {
    const actor = assertProject(c);
    const idem = idempotencyKey(c.req.raw);
    return dependencies.store.transaction(actor, "run:cancel", async (tx) => {
      const response = await dependencies.store.idempotent(tx, actor, {
        scope: `POST:/runs/${c.req.param("runId")}/cancel`,
        key: idem,
        hash: requestHash({ runId: c.req.param("runId") }),
        status: 202,
        execute: async () => {
          const targetRunId = c.req.param("runId");
          const result = await tx.query<{ outcome: string }>(
            "SELECT oao.request_run_cancellation($1,$2,$3) AS outcome",
            [actor.organizationId, actor.projectId, targetRunId],
          );
          const outcome = result.rows[0]?.outcome ?? "already_settled";
          if (outcome === "cancelled_pre_admission") {
            const cancelledSteers = await tx.query<{
              id: string;
              session_id: string;
            }>(
              `UPDATE oao.run_steering_messages
                  SET state='cancelled',updated_at=clock_timestamp()
                WHERE organization_id=$1 AND project_id=$2 AND run_id=$3
                  AND state IN ('queued','dispatched')
                RETURNING id,session_id`,
              [actor.organizationId, actor.projectId, targetRunId],
            );
            for (const steer of cancelledSteers.rows)
              await dependencies.store.appendEvent(tx, actor, {
                aggregateType: "run",
                aggregateId: targetRunId,
                kind: "run.steering_cancelled",
                payload: {
                  sessionId: steer.session_id,
                  steeringMessageId: steer.id,
                  reason: "run_cancelled",
                },
              });
          }
          await dependencies.store.appendEvent(tx, actor, {
            aggregateType: "run",
            aggregateId: targetRunId,
            kind: "run.cancellation_requested",
            payload: { outcome },
          });
          await dependencies.store.appendAudit(tx, actor, {
            action: "run.cancellation_requested",
            resourceType: "run",
            resourceId: targetRunId,
            detail: { outcome },
          });
          await dependencies.runtimeCommands.enqueue(tx, {
            organizationId: actor.organizationId,
            projectId: actor.projectId,
            runId: targetRunId,
            kind: "cancel",
            payload: { reason: "api_cancel" },
          });
          const current = await tx.query<{
            thread_id: string;
            [key: string]: unknown;
          }>(
            `SELECT id,organization_id,project_id,thread_id,session_id,agent_version_id,created_by_principal_id,state,cancellation_requested_at,
                    admitted_at,created_at,updated_at
             FROM oao.runs WHERE organization_id=$1 AND project_id=$2 AND id=$3`,
            [actor.organizationId, actor.projectId, targetRunId],
          );
          if (
            outcome === "cancelled_pre_admission" &&
            current.rows[0]?.thread_id
          ) {
            const threadId = current.rows[0].thread_id;
            const hasHead = await tx.query(
              `SELECT 1 FROM oao.thread_admission_heads
                WHERE organization_id=$1 AND project_id=$2 AND thread_id=$3`,
              [actor.organizationId, actor.projectId, threadId],
            );
            if (!hasHead.rowCount) {
              const successor = await tx.query<{ id: string }>(
                `SELECT id FROM oao.runs
                  WHERE organization_id=$1 AND project_id=$2 AND thread_id=$3
                    AND state IN ('queued','retry_scheduled')
                    AND cancellation_requested_at IS NULL
                  ORDER BY queue_priority DESC,created_at ASC,id ASC
                  LIMIT 1 FOR UPDATE SKIP LOCKED`,
                [actor.organizationId, actor.projectId, threadId],
              );
              const next = successor.rows[0];
              if (next)
                await dependencies.runtimeCommands.enqueue(tx, {
                  organizationId: actor.organizationId,
                  projectId: actor.projectId,
                  runId: next.id,
                  kind: "admit",
                  dispatchKey: `successor-admit:${targetRunId}:${next.id}`,
                  payload: { reason: "predecessor_cancelled_pre_admission" },
                });
            }
          }
          return publicValue(current.rows[0]) as Readonly<
            Record<string, unknown>
          >;
        },
      });
      c.header("idempotency-replayed", String(response.replayed));
      return c.json(response.body, 202);
    });
  });

  app.post("/v1/projects/:projectId/runs/:runId/messages", async (c) => {
    const actor = assertProject(c);
    const targetRunId = requiredString(c.req.param("runId"), "runId", 50);
    const body = await readJsonObject(c.req.raw);
    const idem = idempotencyKey(c.req.raw);
    const files = parseRunFiles(body.files);
    const messageField =
      body.message === undefined ? "redactedInput" : "message";
    const redactedInput = parseRunMessage(
      body.message ?? body.redactedInput,
      messageField,
      files,
    );
    const mode = parseRunMessageMode(body.mode);
    const onSettled = parseRunMessageOnSettled(body.onSettled);
    const cancelPendingApprovals = parseCancelPendingApprovals(
      body.cancelPendingApprovals,
    );
    if (cancelPendingApprovals && mode !== "steer")
      throw new HttpApiError(
        "bad_request",
        "cancelPendingApprovals is only supported when mode is steer",
      );
    const requiredActions: (
      "run:create" | "run:cancel" | "approval:resolve"
    )[] = ["run:create"];
    if (mode === "interrupt") requiredActions.push("run:cancel");
    if (cancelPendingApprovals) requiredActions.push("approval:resolve");

    let cleanupUploadedFiles: (() => Promise<void>) | undefined;
    try {
      return await dependencies.store.transaction(
        actor,
        requiredActions,
        async (tx) => {
          const response = await dependencies.store.idempotent(tx, actor, {
            scope: `POST:/runs/${targetRunId}/messages`,
            key: idem,
            hash: requestHash(body),
            status: 202,
            execute: async () => {
              // Look up session_id without locking, then lock oao.sessions
              // before oao.runs to match POST /sessions/:sessionId/runs and
              // prevent deadlocks under concurrent requests.
              const sessionLookup = await tx.query<{ session_id: string }>(
                `SELECT session_id FROM oao.runs
                  WHERE organization_id=$1 AND project_id=$2 AND id=$3`,
                [actor.organizationId, actor.projectId, targetRunId],
              );
              const targetSessionId = sessionLookup.rows[0]?.session_id;
              if (!targetSessionId)
                throw new HttpApiError("not_found", "Run not found");
              await tx.query(
                `SELECT 1 FROM oao.sessions
                  WHERE organization_id=$1 AND project_id=$2 AND id=$3
                  FOR UPDATE`,
                [actor.organizationId, actor.projectId, targetSessionId],
              );
              const targetResult = await tx.query<{
                id: string;
                thread_id: string;
                session_id: string;
                agent_version_id: string;
                state: string;
                cancellation_requested_at: Date | null;
              }>(
                `SELECT id,thread_id,session_id,agent_version_id,state::text AS state,
                        cancellation_requested_at
                   FROM oao.runs
                  WHERE organization_id=$1 AND project_id=$2 AND id=$3
                  FOR UPDATE`,
                [actor.organizationId, actor.projectId, targetRunId],
              );
              const target = targetResult.rows[0];
              if (!target) throw new HttpApiError("not_found", "Run not found");
              await assertAgentCanInspectRunFiles(
                tx,
                actor,
                target.agent_version_id,
                files,
              );

              const steeringId = randomUUID();
              const messageId = randomUUID();
              const isTerminal = TERMINAL_RUN_STATES.has(target.state);
              const isCancelling = target.cancellation_requested_at !== null;

              if (mode === "steer" && (isTerminal || isCancelling)) {
                if (onSettled !== "create_run")
                  throw new HttpApiError(
                    "conflict",
                    isTerminal
                      ? "Run has already settled"
                      : "Run cancellation has already been requested",
                  );
                const promotedRunId = randomUUID();
                const uploaded = await storeRunFiles(
                  dependencies.runFileStorage,
                  actor,
                  promotedRunId,
                  files,
                );
                cleanupUploadedFiles = uploaded.cleanup;
                const inputPublic = {
                  message: redactedInput,
                  ...(uploaded.files.length
                    ? { files: publicRunFiles(uploaded.files) }
                    : {}),
                };
                const createdRunResult = await tx.query(
                  `WITH run AS (
                     INSERT INTO oao.runs (
                       organization_id,project_id,id,thread_id,session_id,agent_version_id,
                       created_by_principal_id,idempotency_key,input_public,requested_by_run_id
                     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$12) RETURNING *
                   ), message AS (
                     INSERT INTO oao.messages (
                       organization_id,project_id,id,thread_id,run_id,role,redacted_content
                     ) VALUES ($1,$2,$10,$4,$3,'user',$11)
                   )
                   UPDATE oao.sessions SET last_activity_at=clock_timestamp()
                   WHERE organization_id=$1 AND project_id=$2 AND id=$5
                   RETURNING (SELECT row_to_json(run) FROM run) AS run`,
                  [
                    actor.organizationId,
                    actor.projectId,
                    promotedRunId,
                    target.thread_id,
                    target.session_id,
                    target.agent_version_id,
                    actor.id,
                    `steer-promoted:${steeringId}`,
                    inputPublic,
                    messageId,
                    redactedInput,
                    actor.actingRunId ?? null,
                  ],
                );
                const insertedSteering = await tx.query(
                  `WITH inserted AS (
                     INSERT INTO oao.run_steering_messages (
                       organization_id,project_id,id,run_id,thread_id,session_id,
                       message_id,created_by_principal_id,idempotency_key,request_hash,
                       mode,on_settled,cancel_pending_approvals,state,input_public,promoted_run_id
                     ) VALUES (
                       $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'steer',$11,$12,'promoted',$13,$14
                     ) RETURNING *
                   )
                   SELECT ${STEERING_MESSAGE_SELECT} FROM inserted sm`,
                  [
                    actor.organizationId,
                    actor.projectId,
                    steeringId,
                    target.id,
                    target.thread_id,
                    target.session_id,
                    messageId,
                    actor.id,
                    `run-message:${idem}`,
                    requestHash(body),
                    onSettled,
                    cancelPendingApprovals,
                    inputPublic,
                    promotedRunId,
                  ],
                );
                await dependencies.store.appendEvent(tx, actor, {
                  aggregateType: "run",
                  aggregateId: promotedRunId,
                  kind: "run.created",
                  payload: {
                    state: "queued",
                    sessionId: target.session_id,
                    promotedFromRunId: target.id,
                    steeringMessageId: steeringId,
                  },
                });
                await dependencies.store.appendEvent(tx, actor, {
                  aggregateType: "thread",
                  aggregateId: target.thread_id,
                  kind: "message.created",
                  payload: {
                    messageId,
                    runId: promotedRunId,
                    role: "user",
                    fileCount: files.length,
                  },
                });
                await dependencies.store.appendEvent(tx, actor, {
                  aggregateType: "run",
                  aggregateId: target.id,
                  kind: "run.steering_promoted",
                  payload: {
                    sessionId: target.session_id,
                    steeringMessageId: steeringId,
                    promotedRunId,
                  },
                });
                await dependencies.store.appendAudit(tx, actor, {
                  action: "run.steering_promoted",
                  resourceType: "run",
                  resourceId: target.id,
                  detail: {
                    steeringMessageId: steeringId,
                    promotedRunId,
                    fileCount: files.length,
                  },
                });
                await dependencies.runtimeCommands.enqueue(tx, {
                  organizationId: actor.organizationId,
                  projectId: actor.projectId,
                  runId: promotedRunId,
                  kind: "admit",
                  payload: { reason: "api_steer_promoted" },
                });
                return {
                  ...(publicValue(insertedSteering.rows[0]) as Readonly<
                    Record<string, unknown>
                  >),
                  run: publicValue(createdRunResult.rows[0]?.run),
                };
              }

              if (mode === "interrupt") {
                if (isTerminal && onSettled !== "create_run")
                  throw new HttpApiError("conflict", "Run has already settled");
                if (!isTerminal && !isCancelling) {
                  const cancelResult = await tx.query<{ outcome: string }>(
                    "SELECT oao.request_run_cancellation($1,$2,$3) AS outcome",
                    [actor.organizationId, actor.projectId, target.id],
                  );
                  const outcome =
                    cancelResult.rows[0]?.outcome ?? "already_settled";
                  if (outcome !== "already_settled") {
                    if (outcome === "cancelled_pre_admission") {
                      const cancelledSteers = await tx.query<{ id: string }>(
                        `UPDATE oao.run_steering_messages
                            SET state='cancelled',updated_at=clock_timestamp()
                          WHERE organization_id=$1 AND project_id=$2 AND run_id=$3
                            AND state IN ('queued','dispatched')
                          RETURNING id`,
                        [actor.organizationId, actor.projectId, target.id],
                      );
                      for (const steer of cancelledSteers.rows)
                        await dependencies.store.appendEvent(tx, actor, {
                          aggregateType: "run",
                          aggregateId: target.id,
                          kind: "run.steering_cancelled",
                          payload: {
                            sessionId: target.session_id,
                            steeringMessageId: steer.id,
                            reason: "run_cancelled",
                          },
                        });
                    }
                    await dependencies.store.appendEvent(tx, actor, {
                      aggregateType: "run",
                      aggregateId: target.id,
                      kind: "run.cancellation_requested",
                      payload: { outcome, reason: "api_interrupt" },
                    });
                    await dependencies.store.appendAudit(tx, actor, {
                      action: "run.cancellation_requested",
                      resourceType: "run",
                      resourceId: target.id,
                      detail: { outcome, reason: "api_interrupt" },
                    });
                    await dependencies.runtimeCommands.enqueue(tx, {
                      organizationId: actor.organizationId,
                      projectId: actor.projectId,
                      runId: target.id,
                      kind: "cancel",
                      dispatchKey: `cancel-interrupt:${target.id}`,
                      payload: { reason: "api_interrupt" },
                    });
                  }
                }
                const promotedRunId = randomUUID();
                const uploaded = await storeRunFiles(
                  dependencies.runFileStorage,
                  actor,
                  promotedRunId,
                  files,
                );
                cleanupUploadedFiles = uploaded.cleanup;
                const inputPublic = {
                  message: redactedInput,
                  ...(uploaded.files.length
                    ? { files: publicRunFiles(uploaded.files) }
                    : {}),
                };
                const createdRunResult = await tx.query(
                  `WITH run AS (
                     INSERT INTO oao.runs (
                       organization_id,project_id,id,thread_id,session_id,agent_version_id,
                       created_by_principal_id,idempotency_key,input_public,requested_by_run_id,queue_priority
                     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$12,$13) RETURNING *
                   ), message AS (
                     INSERT INTO oao.messages (
                       organization_id,project_id,id,thread_id,run_id,role,redacted_content
                     ) VALUES ($1,$2,$10,$4,$3,'user',$11)
                   )
                   UPDATE oao.sessions SET last_activity_at=clock_timestamp()
                   WHERE organization_id=$1 AND project_id=$2 AND id=$5
                   RETURNING (SELECT row_to_json(run) FROM run) AS run`,
                  [
                    actor.organizationId,
                    actor.projectId,
                    promotedRunId,
                    target.thread_id,
                    target.session_id,
                    target.agent_version_id,
                    actor.id,
                    `interrupt-promoted:${steeringId}`,
                    inputPublic,
                    messageId,
                    redactedInput,
                    actor.actingRunId ?? null,
                    isTerminal ? 0 : 1,
                  ],
                );
                const insertedSteering = await tx.query(
                  `WITH inserted AS (
                     INSERT INTO oao.run_steering_messages (
                       organization_id,project_id,id,run_id,thread_id,session_id,
                       message_id,created_by_principal_id,idempotency_key,request_hash,
                       mode,on_settled,cancel_pending_approvals,state,input_public,promoted_run_id
                     ) VALUES (
                       $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'interrupt',$11,false,'promoted',$12,$13
                     ) RETURNING *
                   )
                   SELECT ${STEERING_MESSAGE_SELECT} FROM inserted sm`,
                  [
                    actor.organizationId,
                    actor.projectId,
                    steeringId,
                    target.id,
                    target.thread_id,
                    target.session_id,
                    messageId,
                    actor.id,
                    `run-message:${idem}`,
                    requestHash(body),
                    onSettled,
                    inputPublic,
                    promotedRunId,
                  ],
                );
                await dependencies.store.appendEvent(tx, actor, {
                  aggregateType: "run",
                  aggregateId: promotedRunId,
                  kind: "run.created",
                  payload: {
                    state: "queued",
                    sessionId: target.session_id,
                    mode: "interrupt",
                    interruptedRunId: target.id,
                  },
                });
                await dependencies.store.appendEvent(tx, actor, {
                  aggregateType: "thread",
                  aggregateId: target.thread_id,
                  kind: "message.created",
                  payload: {
                    messageId,
                    runId: promotedRunId,
                    role: "user",
                    fileCount: files.length,
                  },
                });
                await dependencies.store.appendEvent(tx, actor, {
                  aggregateType: "run",
                  aggregateId: target.id,
                  kind: "run.steering_promoted",
                  payload: {
                    sessionId: target.session_id,
                    steeringMessageId: steeringId,
                    promotedRunId,
                    mode: "interrupt",
                  },
                });
                await dependencies.store.appendAudit(tx, actor, {
                  action: "run.steering_promoted",
                  resourceType: "run",
                  resourceId: target.id,
                  detail: {
                    steeringMessageId: steeringId,
                    promotedRunId,
                    mode: "interrupt",
                    fileCount: files.length,
                  },
                });
                await dependencies.runtimeCommands.enqueue(tx, {
                  organizationId: actor.organizationId,
                  projectId: actor.projectId,
                  runId: promotedRunId,
                  kind: "admit",
                  payload: { reason: "api_interrupt" },
                });
                return {
                  ...(publicValue(insertedSteering.rows[0]) as Readonly<
                    Record<string, unknown>
                  >),
                  run: publicValue(createdRunResult.rows[0]?.run),
                };
              }

              const uploaded = await storeRunFiles(
                dependencies.runFileStorage,
                actor,
                target.id,
                files,
                steeringId,
              );
              cleanupUploadedFiles = uploaded.cleanup;
              const waitingOn = await detectRunWaitingOn(
                tx,
                actor,
                target.id,
                cancelPendingApprovals,
              );
              const inputPublic = {
                message: redactedInput,
                ...(uploaded.files.length
                  ? { files: publicRunFiles(uploaded.files) }
                  : {}),
              };
              const insertedSteering = await tx.query(
                `WITH inserted AS (
                   INSERT INTO oao.run_steering_messages (
                     organization_id,project_id,id,run_id,thread_id,session_id,
                     message_id,created_by_principal_id,idempotency_key,request_hash,
                     mode,on_settled,cancel_pending_approvals,state,input_public,waiting_on
                   ) VALUES (
                     $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'steer',$11,$12,'queued',$13,$14
                   ) RETURNING *
                 )
                 SELECT ${STEERING_MESSAGE_SELECT} FROM inserted sm`,
                [
                  actor.organizationId,
                  actor.projectId,
                  steeringId,
                  target.id,
                  target.thread_id,
                  target.session_id,
                  messageId,
                  actor.id,
                  `run-message:${idem}`,
                  requestHash(body),
                  onSettled,
                  cancelPendingApprovals,
                  inputPublic,
                  waitingOn,
                ],
              );
              await dependencies.store.appendEvent(tx, actor, {
                aggregateType: "run",
                aggregateId: target.id,
                kind: "run.steering_queued",
                payload: {
                  sessionId: target.session_id,
                  steeringMessageId: steeringId,
                  messageId,
                  mode: "steer",
                  cancelPendingApprovals,
                  waitingOn,
                  fileCount: files.length,
                },
              });
              await dependencies.store.appendAudit(tx, actor, {
                action: "run.steering_queued",
                resourceType: "run",
                resourceId: target.id,
                detail: {
                  steeringMessageId: steeringId,
                  mode: "steer",
                  cancelPendingApprovals,
                  fileCount: files.length,
                },
              });
              await dependencies.runtimeCommands.enqueue(tx, {
                organizationId: actor.organizationId,
                projectId: actor.projectId,
                runId: target.id,
                kind: "steer",
                dispatchKey: `steer:${target.id}:${steeringId}`,
                payload: {
                  steeringMessageId: steeringId,
                  reason: "api_steer",
                },
              });
              return publicValue(insertedSteering.rows[0]) as Readonly<
                Record<string, unknown>
              >;
            },
          });
          c.header("idempotency-replayed", String(response.replayed));
          return c.json(response.body, 202);
        },
      );
    } catch (error) {
      await cleanupUploadedFiles?.();
      throw error;
    }
  });

  app.get("/v1/projects/:projectId/runs/:runId/messages", async (c) => {
    const actor = assertProject(c);
    const limit = parseLimit(c.req.query("limit"));
    const cursor = decodeListCursor(c.req.query("cursor"));
    return dependencies.store.transaction(actor, "run:read", async (tx) => {
      const condition = dependencies.store.cursorCondition(
        cursor,
        "m.created_at",
        4,
        "m.id",
      );
      const result = await tx.query(
        `SELECT m.id,m.organization_id,m.project_id,m.thread_id,m.run_id,m.role,
                m.redacted_content,m.delivery_kind,m.steering_message_id,m.created_at,
                CASE WHEN m.role='user' THEN COALESCE((
                  SELECT jsonb_agg(jsonb_build_object(
                    'id',f.value->>'id','organization_id',m.organization_id,
                    'project_id',m.project_id,'run_id',m.run_id,'message_id',m.id,
                    'name',f.value->>'name','content_type',f.value->>'contentType',
                    'size_bytes',(f.value->>'sizeBytes')::int,
                    'sha256',f.value->>'sha256','created_at',m.created_at
                  ) ORDER BY f.ordinality)
                  FROM jsonb_array_elements(
                    COALESCE(
                      CASE WHEN m.steering_message_id IS NOT NULL
                        THEN sm.input_public->'files'
                        ELSE r.input_public->'files' END,
                      '[]'::jsonb
                    )
                  ) WITH ORDINALITY AS f(value,ordinality)
                ),'[]'::jsonb) ELSE '[]'::jsonb END AS files
         FROM oao.messages m
         JOIN oao.runs r ON r.organization_id=m.organization_id
          AND r.project_id=m.project_id AND r.id=m.run_id
         LEFT JOIN oao.run_steering_messages sm
           ON sm.organization_id=m.organization_id
          AND sm.project_id=m.project_id AND sm.id=m.steering_message_id
         WHERE m.organization_id=$1 AND m.project_id=$2 AND m.run_id=$3${condition.sql}
         ORDER BY m.created_at DESC,m.id DESC LIMIT $${4 + condition.values.length}`,
        [
          actor.organizationId,
          actor.projectId,
          c.req.param("runId"),
          ...condition.values,
          limit + 1,
        ],
      );
      return c.json(pagination(rows(result), limit, "createdAt"));
    });
  });

  app.get("/v1/projects/:projectId/runs/:runId/timeline", async (c) => {
    const actor = assertProject(c);
    const limit = parseLimit(c.req.query("limit"));
    const after = c.req.query("cursor") ?? "0";
    if (!/^\d+$/u.test(after))
      throw new HttpApiError(
        "bad_request",
        "timeline cursor must be a sequence",
      );
    return dependencies.store.transaction(actor, "run:read", async (tx) => {
      const result = await tx.query(
        `SELECT entry_sequence,entry_type,started_at,completed_at,safe_detail
         FROM oao.timeline_entries WHERE organization_id=$1 AND project_id=$2 AND run_id=$3
           AND entry_sequence>$4 ORDER BY entry_sequence LIMIT $5`,
        [
          actor.organizationId,
          actor.projectId,
          c.req.param("runId"),
          after,
          limit + 1,
        ],
      );
      const data = rows(result);
      const hasMore = data.length > limit;
      const page = hasMore ? data.slice(0, limit) : data;
      return c.json({
        data: page,
        pageInfo: {
          hasMore,
          nextCursor: hasMore
            ? String((page.at(-1) as Record<string, unknown>).entrySequence)
            : null,
        },
      });
    });
  });

  app.get("/v1/projects/:projectId/tool-calls", async (c) => {
    const actor = assertProject(c);
    const limit = parseLimit(c.req.query("limit"));
    const cursor = decodeListCursor(c.req.query("cursor"));
    const runId = c.req.query("runId") ?? null;
    return dependencies.store.transaction(actor, "run:read", async (tx) => {
      const condition = dependencies.store.cursorCondition(
        cursor,
        "created_at",
        4,
      );
      const result = await tx.query(
        `SELECT id,organization_id,project_id,run_id,tool_name,owner,stage,safe_arguments,claim_fence,lease_expires_at,created_at,updated_at
         FROM oao.tool_calls WHERE organization_id=$1 AND project_id=$2
           AND ($3::uuid IS NULL OR run_id=$3)${condition.sql}
         ORDER BY created_at DESC,id DESC LIMIT $${4 + condition.values.length}`,
        [
          actor.organizationId,
          actor.projectId,
          runId,
          ...condition.values,
          limit + 1,
        ],
      );
      return c.json(pagination(rows(result), limit, "createdAt"));
    });
  });

  app.post("/v1/projects/:projectId/tool-calls/:toolCallId/claim", (c) =>
    leaseAction(c, dependencies, "claim"),
  );
  app.post("/v1/projects/:projectId/tool-calls/:toolCallId/renew", (c) =>
    leaseAction(c, dependencies, "renew"),
  );
  app.post("/v1/projects/:projectId/tool-calls/:toolCallId/release", (c) =>
    leaseAction(c, dependencies, "release"),
  );

  app.post(
    "/v1/projects/:projectId/tool-calls/:toolCallId/result",
    async (c) => {
      const actor = assertProject(c);
      const body = await readJsonObject(c.req.raw);
      const idem = idempotencyKey(c.req.raw);
      const fence = parseFence(body.fence);
      const safeResult = body.safeResult;
      if (
        !safeResult ||
        Array.isArray(safeResult) ||
        typeof safeResult !== "object"
      )
        throw new HttpApiError("bad_request", "safeResult must be an object");
      assertPublicPayload(safeResult as Readonly<Record<string, PublicValue>>);
      let submittedResult: ToolResultEnvelope;
      try {
        submittedResult = parseToolResultEnvelope(safeResult);
      } catch {
        throw new HttpApiError(
          "bad_request",
          "safeResult must match the version 1 success or failure envelope",
          { path: "safeResult" },
        );
      }
      return dependencies.store.transaction(
        actor,
        "tool_call:submit",
        async (tx) => {
          const contract = await tx.query<{ output_schema: unknown }>(
            `SELECT published_tool.value->'outputSchema' AS output_schema
             FROM oao.tool_calls call
             JOIN oao.runs run
               ON run.organization_id=call.organization_id
              AND run.project_id=call.project_id AND run.id=call.run_id
             JOIN oao.agent_versions version
               ON version.organization_id=run.organization_id
              AND version.project_id=run.project_id
              AND version.id=run.agent_version_id
             CROSS JOIN LATERAL jsonb_array_elements(version.config->'tools') published_tool(value)
             WHERE call.organization_id=$1 AND call.project_id=$2 AND call.id=$3
               AND published_tool.value->>'name'=call.tool_name`,
            [actor.organizationId, actor.projectId, c.req.param("toolCallId")],
          );
          const outputSchema = contract.rows[0]?.output_schema;
          if (!outputSchema)
            throw new HttpApiError(
              "conflict",
              "Published tool output schema was not found",
            );
          let persistedResult = submittedResult;
          let normalizedFailure:
            | { readonly code: "invalid_tool_result"; readonly path: string }
            | undefined;
          if (submittedResult.status === "success") {
            const validation = validateToolJsonValue(
              outputSchema,
              submittedResult.value,
            );
            const first = validation.issues[0];
            if (first) {
              const path = `safeResult.value${first.path.slice(1)}`;
              persistedResult = {
                version: 1,
                status: "failure",
                error: {
                  code: "invalid_tool_result",
                  message:
                    `Tool output validation failed at ${path}: ${first.message}`.slice(
                      0,
                      500,
                    ),
                },
              };
              normalizedFailure = { code: "invalid_tool_result", path };
            }
          }
          const result = await tx.query<{ outcome: string }>(
            "SELECT oao.submit_tool_result($1,$2,$3,$4,$5,$6,$7,$8) AS outcome",
            [
              actor.organizationId,
              actor.projectId,
              c.req.param("toolCallId"),
              actor.id,
              fence.toString(),
              idem,
              requestHash(safeResult),
              persistedResult,
            ],
          );
          const outcome = result.rows[0]?.outcome ?? "submitted";
          if (outcome === "submitted") {
            await dependencies.store.appendEvent(tx, actor, {
              aggregateType: "tool_call",
              aggregateId: c.req.param("toolCallId"),
              kind: "tool_call.result_submitted",
              payload: {
                outcome,
                fence: fence.toString(),
                normalizedFailure: Boolean(normalizedFailure),
                ...(normalizedFailure ? { path: normalizedFailure.path } : {}),
              },
            });
            await dependencies.store.appendAudit(tx, actor, {
              action: "tool_call.result_submitted",
              resourceType: "tool_call",
              resourceId: c.req.param("toolCallId"),
              detail: {
                outcome,
                fence: fence.toString(),
                normalizedFailure: Boolean(normalizedFailure),
                ...(normalizedFailure ? { path: normalizedFailure.path } : {}),
              },
            });
          }
          return c.json(
            {
              outcome,
              ...(normalizedFailure ? { normalizedFailure } : {}),
            },
            202,
          );
        },
      );
    },
  );

  app.get("/v1/projects/:projectId/approvals", async (c) => {
    const actor = assertProject(c);
    const limit = parseLimit(c.req.query("limit"));
    const cursor = decodeListCursor(c.req.query("cursor"));
    const runId = c.req.query("runId") ?? null;
    return dependencies.store.transaction(actor, "run:read", async (tx) => {
      const condition = dependencies.store.cursorCondition(
        cursor,
        "created_at",
        4,
      );
      const result = await tx.query(
        `SELECT id,organization_id,project_id,run_id,tool_call_id,status,summary,expires_at,resolved_by_principal_id,resolved_at,created_at
         FROM oao.approvals WHERE organization_id=$1 AND project_id=$2
           AND ($3::uuid IS NULL OR run_id=$3)${condition.sql}
         ORDER BY created_at DESC,id DESC LIMIT $${4 + condition.values.length}`,
        [
          actor.organizationId,
          actor.projectId,
          runId,
          ...condition.values,
          limit + 1,
        ],
      );
      return c.json(pagination(rows(result), limit, "createdAt"));
    });
  });

  app.post(
    "/v1/projects/:projectId/approvals/:approvalId/decision",
    async (c) => {
      const actor = assertProject(c);
      const body = await readJsonObject(c.req.raw);
      const idem = idempotencyKey(c.req.raw);
      const status = requiredString(body.status, "status", 20);
      if (status !== "approved" && status !== "denied")
        throw new HttpApiError(
          "bad_request",
          "status must be approved or denied",
        );
      const note = optionalString(body.note, "note", 2_000) ?? "";
      return dependencies.store.transaction(
        actor,
        "approval:resolve",
        async (tx) => {
          const response = await dependencies.store.idempotent(tx, actor, {
            scope: `POST:/approvals/${c.req.param("approvalId")}/decision`,
            key: idem,
            hash: requestHash(body),
            status: 200,
            execute: async () => {
              const result = await tx.query(
                `SELECT (resolved).*
             FROM (SELECT oao.resolve_approval($1,$2,$3,$4,$5,$6) AS resolved) q`,
                [
                  actor.organizationId,
                  actor.projectId,
                  c.req.param("approvalId"),
                  status,
                  actor.id,
                  note,
                ],
              );
              await dependencies.store.appendEvent(tx, actor, {
                aggregateType: "approval",
                aggregateId: c.req.param("approvalId"),
                kind: "approval.resolved",
                payload: { status },
              });
              await dependencies.store.appendAudit(tx, actor, {
                action: "approval.resolved",
                resourceType: "approval",
                resourceId: c.req.param("approvalId"),
                detail: { status },
              });
              return publicValue(result.rows[0]) as Readonly<
                Record<string, unknown>
              >;
            },
          });
          c.header("idempotency-replayed", String(response.replayed));
          return c.json(response.body);
        },
      );
    },
  );

  app.get("/v1/projects/:projectId/audit", async (c) => {
    const actor = assertProject(c);
    const limit = parseLimit(c.req.query("limit"));
    const after = c.req.query("after") ?? c.req.query("cursor") ?? "0";
    if (!/^\d+$/u.test(after))
      throw new HttpApiError("bad_request", "after must be a sequence");
    return dependencies.store.transaction(actor, "audit:read", async (tx) => {
      const result = await tx.query(
        `SELECT sequence,id,principal_id,action,resource_type,resource_id,safe_detail,occurred_at,
                encode(previous_hash,'hex') AS previous_hash,encode(entry_hash,'hex') AS entry_hash
         FROM oao.audit_entries WHERE organization_id=$1 AND project_id=$2 AND sequence>$3
         ORDER BY sequence LIMIT $4`,
        [actor.organizationId, actor.projectId, after, limit + 1],
      );
      const data = rows(result);
      const hasMore = data.length > limit;
      const page = hasMore ? data.slice(0, limit) : data;
      return c.json({
        data: page,
        pageInfo: {
          hasMore,
          nextCursor: hasMore
            ? String((page.at(-1) as Record<string, unknown>).sequence)
            : null,
        },
      });
    });
  });

  app.post("/v1/projects/:projectId/audit/export", async (c) => {
    const actor = assertProject(c);
    if (!dependencies.artifacts)
      throw new HttpApiError("conflict", "Artifact storage is not configured");
    const body = await readJsonObject(c.req.raw);
    const idem = idempotencyKey(c.req.raw);
    return dependencies.store.transaction(actor, "audit:read", async (tx) => {
      const response = await dependencies.store.idempotent(tx, actor, {
        scope: "POST:/audit/export",
        key: idem,
        hash: requestHash(body),
        status: 201,
        execute: async () => {
          const result = await tx.query(
            `SELECT sequence,id,principal_id,action,resource_type,resource_id,safe_detail,occurred_at,
                    encode(previous_hash,'hex') AS previous_hash,encode(entry_hash,'hex') AS entry_hash
             FROM oao.audit_entries WHERE organization_id=$1 AND project_id=$2 ORDER BY sequence`,
            [actor.organizationId, actor.projectId],
          );
          const bytes = new TextEncoder().encode(
            `${rows(result)
              .map((entry) => JSON.stringify(entry))
              .join("\n")}\n`,
          );
          const artifact = await dependencies.artifacts!.put({
            tenant: {
              organizationId: actor.organizationId,
              projectId: actor.projectId,
            },
            key: `audit/${actor.id}/${encodeURIComponent(idem)}.ndjson`,
            bytes,
            contentType: "application/x-ndjson",
          });
          await dependencies.store.appendAudit(tx, actor, {
            action: "audit.exported",
            resourceType: "audit_export",
            resourceId: artifact.ref,
            detail: {
              contentType: "application/x-ndjson",
              entryCount: result.rowCount ?? 0,
            },
          });
          return {
            artifactRef: artifact.ref,
            contentType: "application/x-ndjson",
          };
        },
      });
      c.header("idempotency-replayed", String(response.replayed));
      return c.json(response.body, 201);
    });
  });
}

async function leaseAction(
  c: ApiContext,
  dependencies: ApiDependencies,
  action: "claim" | "renew" | "release",
) {
  const actor = assertProject(c);
  const body = await readJsonObject(c.req.raw);
  const idem = idempotencyKey(c.req.raw);
  const toolCallId = requiredString(
    c.req.param("toolCallId"),
    "toolCallId",
    50,
  );
  const leaseMs = body.leaseMs === undefined ? 30_000 : Number(body.leaseMs);
  if (!Number.isInteger(leaseMs) || leaseMs < 1_000 || leaseMs > 300_000)
    throw new HttpApiError(
      "bad_request",
      "leaseMs must be from 1000 to 300000",
    );
  const fence = action === "claim" ? undefined : parseFence(body.fence);
  return dependencies.store.transaction(
    actor,
    "tool_call:claim",
    async (tx) => {
      const response = await dependencies.store.idempotent(tx, actor, {
        scope: `POST:/tool-calls/${toolCallId}/${action}`,
        key: idem,
        hash: requestHash(body),
        status: 200,
        execute: async () => {
          const sql =
            action === "claim"
              ? "SELECT oao.claim_tool_call($1,$2,$3,$4,($5 || ' milliseconds')::interval) AS fence"
              : action === "renew"
                ? "SELECT oao.renew_tool_call_claim($1,$2,$3,$4,$5,($6 || ' milliseconds')::interval) AS fence"
                : "SELECT oao.release_tool_call_claim($1,$2,$3,$4,$5) AS fence";
          const values =
            action === "claim"
              ? [
                  actor.organizationId,
                  actor.projectId,
                  toolCallId,
                  actor.id,
                  leaseMs,
                ]
              : action === "renew"
                ? [
                    actor.organizationId,
                    actor.projectId,
                    toolCallId,
                    actor.id,
                    fence?.toString(),
                    leaseMs,
                  ]
                : [
                    actor.organizationId,
                    actor.projectId,
                    toolCallId,
                    actor.id,
                    fence?.toString(),
                  ];
          const result = await tx.query<{ fence: string }>(sql, values);
          const returnedFence =
            result.rows[0]?.fence ?? fence?.toString() ?? "0";
          await dependencies.store.appendEvent(tx, actor, {
            aggregateType: "tool_call",
            aggregateId: toolCallId,
            kind: "tool_call.claimed",
            payload: { action, fence: returnedFence },
          });
          await dependencies.store.appendAudit(tx, actor, {
            action: `tool_call.${action}`,
            resourceType: "tool_call",
            resourceId: toolCallId,
            detail: { fence: returnedFence },
          });
          return { fence: returnedFence };
        },
      });
      c.header("idempotency-replayed", String(response.replayed));
      return c.json(response.body);
    },
  );
}

function registerEventRoutes(
  app: Hono<{ Variables: Variables }>,
  dependencies: ApiDependencies,
): void {
  app.get("/v1/projects/:projectId/events", async (c) => {
    const actor = assertProject(c);
    const header = c.req.header("last-event-id");
    const query = c.req.query("cursor");
    const from = c.req.query("from");
    if (from !== undefined && from !== "beginning" && from !== "now") {
      throw new HttpApiError("bad_request", "from must be beginning or now");
    }
    let after = 0n;
    if (header || query) {
      try {
        after = decodeEventCursor(header ?? query ?? "");
      } catch {
        throw new HttpApiError("bad_request", "Invalid event cursor");
      }
    } else if (from === "now") {
      after = await dependencies.store.transaction(
        actor,
        "run:read",
        async (tx) => {
          const current = await tx.query<{ committed_position: string }>(
            `SELECT committed_position::text FROM oao.project_event_positions
             WHERE organization_id=$1 AND project_id=$2`,
            [actor.organizationId, actor.projectId],
          );
          return BigInt(current.rows[0]?.committed_position ?? "0");
        },
      );
    }
    const once = c.req.query("once") === "true";
    const timing = {
      ...DEFAULT_EVENT_STREAM_TIMING,
      ...dependencies.eventStreamTiming,
    };
    // Ask buffering reverse proxies (nginx and compatible) to pass frames through at once.
    c.header("X-Accel-Buffering", "no");
    c.header("x-oao-event-cursor", encodeEventCursor(after));
    const response = streamSSE(c, async (stream) => {
      const deadline = Date.now() + (once ? 0 : timing.maxConnectionMs);
      let position = after;
      let wake: (() => void) | undefined;
      let wakePromise = new Promise<void>((resolve) => {
        wake = resolve;
      });
      // A one-page read never waits, so it does not need wake notifications.
      const unsubscribe =
        dependencies.notifier && !once
          ? await dependencies.notifier.subscribe(() => wake?.(), {
              organizationId: actor.organizationId,
              projectId: actor.projectId,
            })
          : undefined;
      // A client disconnect ends the wait at once instead of after the next poll.
      stream.onAbort(() => wake?.());
      let lastWriteAt = Date.now();
      const writeComment = async (text: string): Promise<void> => {
        await stream.write(`: ${text}\n\n`);
        lastWriteAt = Date.now();
      };
      try {
        // Send bytes immediately so proxies commit the response instead of waiting for
        // the first event. SSE parsers ignore comment lines.
        if (!once) await writeComment("connected");
        do {
          const result = await dependencies.store.transaction(
            actor,
            "run:read",
            (tx) =>
              tx.query(
                `SELECT organization_id,project_id,project_position,id,aggregate_type,aggregate_id,
                      aggregate_sequence,event_kind,public_payload,occurred_at
               FROM oao.product_events WHERE organization_id=$1 AND project_id=$2 AND project_position>$3
               ORDER BY project_position LIMIT ${EVENT_STREAM_PAGE_SIZE}`,
                [actor.organizationId, actor.projectId, position.toString()],
              ),
          );
          for (const event of result.rows) {
            position = BigInt(event.project_position as string);
            await stream.writeSSE({
              id: encodeEventCursor(position),
              event: String(event.event_kind),
              data: JSON.stringify({
                id: event.id,
                organizationId: event.organization_id,
                projectId: event.project_id,
                aggregateType: event.aggregate_type,
                aggregateId: event.aggregate_id,
                aggregateSequence: Number(event.aggregate_sequence),
                projectPosition: String(event.project_position),
                kind: event.event_kind,
                publicPayload: publicValue(event.public_payload),
                occurredAt: publicValue(event.occurred_at),
              }),
            });
            lastWriteAt = Date.now();
          }
          if (once || Date.now() >= deadline) break;
          // A full page means more committed events are waiting; drain them first.
          if (result.rows.length === EVENT_STREAM_PAGE_SIZE) continue;
          if (Date.now() - lastWriteAt >= timing.heartbeatIntervalMs)
            await writeComment("keepalive");
          let pollTimer: ReturnType<typeof setTimeout> | undefined;
          await Promise.race([
            wakePromise,
            new Promise<void>((resolve) => {
              pollTimer = setTimeout(resolve, timing.pollIntervalMs);
            }),
          ]);
          clearTimeout(pollTimer);
          wakePromise = new Promise<void>((resolve) => {
            wake = resolve;
          });
        } while (!stream.aborted);
      } finally {
        await unsubscribe?.();
      }
    });
    // streamSSE replaces the API-wide no-store policy with no-cache. Restore it and forbid
    // intermediaries from compressing or otherwise transforming the stream.
    response.headers.set("Cache-Control", "no-store, no-transform");
    return response;
  });
}
