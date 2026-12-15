import { isDeepStrictEqual } from "node:util";
import { createHash } from "node:crypto";

import { Type } from "typebox";
import {
  createBashTool,
  createEditTool,
  createGlobTool,
  createGrepTool,
  createReadTool,
  createWriteTool,
  sandboxFromDriver,
} from "@flue/runtime";
import type {
  FileStat,
  Sandbox,
  SandboxDriver,
  SandboxFactory,
} from "@flue/runtime";
import type {
  WorkspaceBackupFile,
  WorkspaceBackupIdentity,
  WorkspaceBackupStore,
} from "@oao/artifact-s3";
import type { SandboxCapability, SandboxProviderType } from "@oao/contracts";
import { DEFAULT_SANDBOX_CAPABILITIES } from "@oao/contracts";
import type { PgPool, Queryable, TenantContext } from "@oao/db-postgres";
import { withTenantTransaction } from "@oao/db-postgres";
import type { PublicValue, RunId, SessionId, ThreadId } from "@oao/domain";
import {
  assertPublicPayload,
  isSensitivePublicKey,
  jsonbSafePublicValue,
} from "@oao/domain";
import {
  MODEL_IMAGE_MAX_DIMENSION,
  ModelImageError,
  classifyFileContent,
  prepareModelImage,
} from "@oao/model-images";
import type { ProviderCredentialCipher } from "@oao/provider-credentials";
export const MAX_WORKSPACE_ARCHIVE_BYTES = 512 * 1024 * 1024;
export const MAX_EXPANDED_WORKSPACE_BYTES = 2 * 1024 * 1024 * 1024;
export const MAX_WORKSPACE_MANIFEST_FILES = 10_000;
export const MAX_WORKSPACE_MANIFEST_DEPTH = 100;
const workspacePersistenceBySandbox = new WeakMap<
  Sandbox,
  () => Promise<void>
>();

function safeText(value: unknown, maximumLength: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const sanitized = [...value]
    .map((character) => {
      const codePoint = character.codePointAt(0) ?? 0;
      return codePoint <= 31 || codePoint === 127 ? " " : character;
    })
    .join("")
    .trim();
  return sanitized ? sanitized.slice(0, maximumLength) : undefined;
}

function safeCommandName(command: unknown): string {
  const firstToken = safeText(command, 4_096)?.split(/\s+/u)[0];
  if (!firstToken || firstToken.includes("=")) return "command";
  const basename = firstToken.split("/").at(-1);
  return basename && /^[a-zA-Z0-9_.:+-]{1,64}$/u.test(basename)
    ? basename
    : "command";
}

const CREDENTIAL_TEXT =
  /((?:api[_-]?key|authorization|bearer|password|secret|token)\s*[=:]\s*)([^\s'"&,;]+)/giu;
const BEARER_TEXT = /(bearer\s+)([a-z0-9._~+/-]+)/giu;
const CREDENTIAL_QUERY =
  /([?&](?:api[_-]?key|authorization|password|secret|token)=)([^&#\s]+)/giu;
const URL_CREDENTIALS = /(https?:\/\/)[^/@:\s]+:[^/@\s]+@/giu;

function redactCredentialText(value: string): string {
  return value
    .replace(URL_CREDENTIALS, "$1[REDACTED]@")
    .replace(CREDENTIAL_QUERY, "$1[REDACTED]")
    .replace(CREDENTIAL_TEXT, "$1[REDACTED]")
    .replace(BEARER_TEXT, "$1[REDACTED]");
}

/**
 * Preserve transcript content while removing credential-bearing fields. Image
 * bytes are omitted and text is made `jsonb`-safe first, so a binary or image
 * tool result can always be written to the sandbox command log.
 */
function transcriptValue(value: unknown): PublicValue {
  return redactTranscriptValue(jsonbSafePublicValue(value as PublicValue));
}

function redactTranscriptValue(value: unknown): PublicValue {
  if (value === null || typeof value === "boolean" || typeof value === "number")
    return value;
  if (typeof value === "string") return redactCredentialText(value);
  if (Array.isArray(value)) return value.map(redactTranscriptValue);
  if (typeof value === "object") {
    const safe: Record<string, PublicValue> = {};
    const redactedFields: string[] = [];
    for (const [key, nested] of Object.entries(
      value as Record<string, unknown>,
    )) {
      if (isSensitivePublicKey(key)) redactedFields.push(key);
      else safe[key] = redactTranscriptValue(nested);
    }
    if (redactedFields.length > 0) safe.redactedFields = redactedFields;
    return safe;
  }
  return String(value);
}

/** Persist model-facing tool arguments for the authorized session transcript. */
export function safeSandboxToolCommand(
  toolName: string,
  params: unknown,
): Readonly<Record<string, PublicValue>> {
  const safe = { toolName, arguments: transcriptValue(params) } as const;
  assertPublicPayload(safe);
  return safe;
}

async function persistRegisteredWorkspace(sandbox: Sandbox): Promise<void> {
  const persist = workspacePersistenceBySandbox.get(sandbox);
  if (!persist) throw new Error("Sandbox workspace persistence is unavailable");
  await persist();
}

export interface SandboxEgressPolicy {
  readonly mode: "none" | "restricted";
  readonly allowedDomains?: readonly string[];
  readonly allowedCidrs?: readonly string[];
}

export interface SandboxHandle {
  readonly providerRef: string;
  readonly target: string;
  readonly native?: unknown;
}

/** Only use fixed, operator-safe messages. Never wrap provider responses. */
export class SandboxPolicyError extends Error {}

/** Raw SDK errors may include credentials, even when attached only as a cause. */
export function safeSandboxError(error: unknown, fallback: string): Error {
  return error instanceof SandboxPolicyError ? error : new Error(fallback);
}

export interface SandboxProviderPort {
  readonly providerType?: SandboxProviderType;
  findByCreationKey(
    key: string,
    policy: SandboxEgressPolicy,
    snapshotId: string,
  ): Promise<SandboxHandle | undefined>;
  create(input: {
    readonly creationKey: string;
    readonly snapshotId: string;
    readonly targetPreference?: string;
    readonly egress: SandboxEgressPolicy;
  }): Promise<SandboxHandle>;
  execute(input: {
    readonly sandbox: SandboxHandle;
    readonly command: string;
    readonly timeoutMs: number;
  }): Promise<{ readonly exitCode: number; readonly redactedOutput: string }>;
  stop(sandbox: SandboxHandle): Promise<void>;
}

export interface FlueSandboxProviderPort extends SandboxProviderPort {
  flueFactory(
    sandbox: SandboxHandle,
    options: {
      readonly capabilities: readonly SandboxCapability[];
      readonly egress: SandboxEgressPolicy;
    },
  ): SandboxFactory;
  captureWorkspace?(sandbox: SandboxHandle): Promise<Uint8Array>;
  listWorkspaceFiles?(
    sandbox: SandboxHandle,
  ): Promise<readonly WorkspaceBackupFile[]>;
  restoreWorkspace?(sandbox: SandboxHandle, archive: Uint8Array): Promise<void>;
}

export interface InstanceRecord extends TenantContext {
  readonly id: string;
  readonly runId: RunId;
  readonly creatorRunId: RunId;
  readonly threadId: ThreadId;
  readonly sessionId: SessionId;
  readonly creationKey: string;
  readonly fence: bigint;
  readonly state:
    "creating" | "running" | "recovering" | "stopping" | "stopped" | "failed";
  readonly providerRef?: string;
  readonly target: string;
}

export interface CommandRecord {
  readonly id: string;
  readonly fence: bigint;
  readonly state: "reserved" | "running" | "completed" | "failed" | "cancelled";
  readonly result?: {
    readonly exitCode: number;
    readonly redactedOutput: string;
    readonly output?: PublicValue;
  };
}

export interface SandboxArtifactRecord {
  readonly artifactId: string;
  readonly artifactKey: string;
  readonly artifactRef: string;
  readonly contentType: string;
  readonly sizeBytes: number;
  readonly sha256: Uint8Array;
}

export interface SandboxRepository {
  reserveInstance(
    input: TenantContext & {
      readonly id: string;
      readonly runId: RunId;
      readonly threadId: ThreadId;
      readonly sessionId: SessionId;
      readonly creationKey: string;
      readonly egress: SandboxEgressPolicy;
      readonly targetPreference?: string;
    },
  ): Promise<InstanceRecord>;
  markRunning(
    instance: InstanceRecord,
    handle: SandboxHandle,
  ): Promise<InstanceRecord>;
  markFailed(instance: InstanceRecord): Promise<void>;
  markStopped(instance: InstanceRecord): Promise<void>;
  reserveCommand(
    input: InstanceRecord & {
      readonly commandId: string;
      readonly commandKey: string;
      readonly safeCommand: Readonly<Record<string, PublicValue>>;
    },
  ): Promise<CommandRecord>;
  markCommandRunning(
    input: InstanceRecord,
    command: CommandRecord,
  ): Promise<CommandRecord>;
  completeCommand(
    input: InstanceRecord,
    command: CommandRecord,
    result: {
      readonly exitCode: number;
      readonly redactedOutput: string;
      readonly output?: PublicValue;
    },
  ): Promise<CommandRecord>;
  failCommand(
    input: InstanceRecord,
    command: CommandRecord,
  ): Promise<CommandRecord>;
  recordArtifact(
    input: InstanceRecord &
      SandboxArtifactRecord & { readonly commandId?: string },
  ): Promise<void>;
}

function sha256(value: unknown): Uint8Array {
  return createHash("sha256").update(JSON.stringify(value)).digest();
}

function stableUuid(value: string): string {
  const bytes = Buffer.from(sha256(value)).subarray(0, 16);
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

async function appendSandboxEvent(
  transaction: Queryable,
  input: InstanceRecord,
  suffix: string,
  kind: string,
  payload: Readonly<Record<string, PublicValue>>,
): Promise<void> {
  const id = stableUuid(`sandbox-event:${input.id}:${input.runId}:${suffix}`);
  const exists = await transaction.query(
    "SELECT 1 FROM oao.product_events WHERE organization_id=$1 AND project_id=$2 AND id=$3",
    [input.organizationId, input.projectId, id],
  );
  if (exists.rowCount) return;
  await transaction.query(
    "SELECT oao.append_product_event($1,$2,$3,'run',$4,$5,$6,clock_timestamp())",
    [input.organizationId, input.projectId, id, input.runId, kind, payload],
  );
}

export class PostgresSandboxRepository implements SandboxRepository {
  constructor(
    private readonly pool: PgPool,
    private readonly providerType: SandboxProviderType = "daytona",
  ) {}

  async reserveInstance(
    input: TenantContext & {
      readonly id: string;
      readonly runId: RunId;
      readonly threadId: ThreadId;
      readonly sessionId: SessionId;
      readonly creationKey: string;
      readonly egress: SandboxEgressPolicy;
      readonly targetPreference?: string;
    },
  ): Promise<InstanceRecord> {
    assertPublicPayload(input.egress as unknown as PublicValue);
    return withTenantTransaction(this.pool, input, async (transaction) => {
      await transaction.query(
        `INSERT INTO oao.sandbox_instances (
          organization_id,project_id,id,run_id,thread_id,session_id,provider,state,
          creation_key,egress_policy,target_preference
        ) VALUES ($1,$2,$3,$4,$5,$6,$10,'creating',$7,$8,$9)
        ON CONFLICT (organization_id,project_id,creation_key) DO NOTHING`,
        [
          input.organizationId,
          input.projectId,
          input.id,
          input.runId,
          input.threadId,
          input.sessionId,
          input.creationKey,
          input.egress,
          input.targetPreference ?? "provider-default",
          this.providerType,
        ],
      );
      const result = await transaction.query(
        `SELECT provider,organization_id,project_id,id,run_id,thread_id,session_id,creation_key,
          creation_fence,state,provider_ref,target_preference,provider_target,egress_policy
          FROM oao.sandbox_instances
         WHERE organization_id=$1 AND project_id=$2 AND creation_key=$3 FOR UPDATE`,
        [input.organizationId, input.projectId, input.creationKey],
      );
      let row = result.rows[0] as Record<string, unknown>;
      if (row.provider !== this.providerType)
        throw new Error("Sandbox provider conflict");
      const requestedTarget = input.targetPreference ?? "provider-default";
      if (
        row.provider_ref &&
        row.provider_target == null &&
        row.target_preference !== requestedTarget
      ) {
        const reconciled = await transaction.query(
          `UPDATE oao.sandbox_instances
              SET provider_target=target_preference,target_preference=$5,
                  updated_at=clock_timestamp()
            WHERE organization_id=$1 AND project_id=$2 AND id=$3
              AND creation_fence=$4 AND provider_target IS NULL
          RETURNING organization_id,project_id,id,run_id,thread_id,session_id,
                    creation_key,creation_fence,state,provider_ref,
                    target_preference,provider_target,egress_policy`,
          [
            input.organizationId,
            input.projectId,
            row.id,
            String(row.creation_fence),
            requestedTarget,
          ],
        );
        if (!reconciled.rowCount)
          throw new Error("Stale sandbox target reconciliation fence");
        row = reconciled.rows[0] as Record<string, unknown>;
      }
      if (
        this.providerType === "boxd" &&
        row.target_preference !== requestedTarget
      )
        throw new SandboxPolicyError(
          "This workspace uses a different region. Start a new thread or restore the original boxd region.",
        );
      if (
        row.thread_id !== input.threadId ||
        row.session_id !== input.sessionId ||
        row.target_preference !== requestedTarget ||
        !isDeepStrictEqual(row.egress_policy, input.egress)
      )
        throw new Error("Sandbox creation idempotency conflict");
      if (row.state === "failed") {
        const recovery = await transaction.query(
          `UPDATE oao.sandbox_instances
              SET state='recovering',creation_fence=creation_fence+1,
                  provider_ref=NULL,provider_target=NULL,safe_error=NULL,
                  updated_at=clock_timestamp()
            WHERE organization_id=$1 AND project_id=$2 AND id=$3
              AND creation_fence=$4 AND state='failed'
          RETURNING organization_id,project_id,id,run_id,thread_id,session_id,
                    creation_key,creation_fence,state,provider_ref,
                    target_preference,provider_target,egress_policy`,
          [
            input.organizationId,
            input.projectId,
            row.id,
            String(row.creation_fence),
          ],
        );
        if (!recovery.rowCount) throw new Error("Stale sandbox recovery fence");
        row = recovery.rows[0] as Record<string, unknown>;
      }
      const instance = this.mapInstance(row, input.runId);
      if (instance.creatorRunId === input.runId)
        await appendSandboxEvent(
          transaction,
          instance,
          "created",
          "sandbox.created",
          { sandboxId: instance.id, targetPreference: instance.target },
        );
      return instance;
    });
  }

  async markRunning(
    instance: InstanceRecord,
    handle: SandboxHandle,
  ): Promise<InstanceRecord> {
    return withTenantTransaction(this.pool, instance, async (transaction) => {
      const result = await transaction.query(
        `UPDATE oao.sandbox_instances SET state='running',provider_ref=$5,
          provider_target=$6,updated_at=clock_timestamp()
         WHERE organization_id=$1 AND project_id=$2 AND id=$3
           AND creation_fence=$4 AND state IN ('creating','recovering','running') RETURNING *`,
        [
          instance.organizationId,
          instance.projectId,
          instance.id,
          instance.fence.toString(),
          handle.providerRef,
          handle.target,
        ],
      );
      if (!result.rowCount) throw new Error("Stale sandbox creation fence");
      const running = this.mapInstance(
        result.rows[0] as Record<string, unknown>,
        instance.runId,
      );
      await appendSandboxEvent(
        transaction,
        running,
        "started",
        "sandbox.started",
        { sandboxId: running.id, target: running.target },
      );
      return running;
    });
  }

  async markFailed(instance: InstanceRecord): Promise<void> {
    await withTenantTransaction(this.pool, instance, async (transaction) => {
      await transaction.query(
        `UPDATE oao.sandbox_instances SET state='failed',safe_error=$5,
          updated_at=clock_timestamp() WHERE organization_id=$1 AND project_id=$2
          AND id=$3 AND creation_fence=$4`,
        [
          instance.organizationId,
          instance.projectId,
          instance.id,
          instance.fence.toString(),
          {
            code: "sandbox_creation_failed",
            message: "Sandbox creation failed",
          },
        ],
      );
      await appendSandboxEvent(
        transaction,
        instance,
        "failed",
        "sandbox.failed",
        { sandboxId: instance.id },
      );
    });
  }

  async markStopped(instance: InstanceRecord): Promise<void> {
    await withTenantTransaction(this.pool, instance, async (transaction) => {
      await transaction.query(
        `UPDATE oao.sandbox_instances SET state='stopped',stopped_at=clock_timestamp(),
          updated_at=clock_timestamp() WHERE organization_id=$1 AND project_id=$2 AND id=$3
          AND creation_fence=$4`,
        [
          instance.organizationId,
          instance.projectId,
          instance.id,
          instance.fence.toString(),
        ],
      );
      await appendSandboxEvent(
        transaction,
        instance,
        "stopped",
        "sandbox.stopped",
        { sandboxId: instance.id },
      );
    });
  }

  async reserveCommand(
    input: InstanceRecord & {
      readonly commandId: string;
      readonly commandKey: string;
      readonly safeCommand: Readonly<Record<string, PublicValue>>;
    },
  ): Promise<CommandRecord> {
    assertPublicPayload(input.safeCommand);
    return withTenantTransaction(this.pool, input, async (transaction) => {
      const hash = sha256(input.safeCommand);
      await transaction.query(
        `INSERT INTO oao.sandbox_commands (
          organization_id,project_id,id,sandbox_id,run_id,command_key,request_hash,state,safe_command
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,'reserved',$8)
        ON CONFLICT (organization_id,project_id,command_key) DO NOTHING`,
        [
          input.organizationId,
          input.projectId,
          input.commandId,
          input.id,
          input.runId,
          input.commandKey,
          hash,
          input.safeCommand,
        ],
      );
      const result = await transaction.query(
        `SELECT * FROM oao.sandbox_commands WHERE organization_id=$1 AND project_id=$2
          AND command_key=$3 FOR UPDATE`,
        [input.organizationId, input.projectId, input.commandKey],
      );
      const row = result.rows[0] as Record<string, unknown>;
      if (
        Buffer.compare(
          Buffer.from(row.request_hash as Uint8Array),
          Buffer.from(hash),
        ) !== 0
      )
        throw new Error("Sandbox command idempotency conflict");
      return this.mapCommand(row);
    });
  }

  async markCommandRunning(
    input: InstanceRecord,
    command: CommandRecord,
  ): Promise<CommandRecord> {
    return withTenantTransaction(this.pool, input, async (transaction) => {
      const result = await transaction.query(
        `UPDATE oao.sandbox_commands SET state='running',started_at=COALESCE(started_at,clock_timestamp()),
          execution_fence=execution_fence+1 WHERE organization_id=$1 AND project_id=$2 AND id=$3
          AND execution_fence=$4 AND state IN ('reserved','running') RETURNING *`,
        [
          input.organizationId,
          input.projectId,
          command.id,
          command.fence.toString(),
        ],
      );
      if (!result.rowCount) throw new Error("Stale sandbox command fence");
      const running = this.mapCommand(
        result.rows[0] as Record<string, unknown>,
      );
      await appendSandboxEvent(
        transaction,
        input,
        `command:${command.id}:started`,
        "sandbox.command_started",
        { sandboxId: input.id, commandId: command.id },
      );
      return running;
    });
  }

  async completeCommand(
    input: InstanceRecord,
    command: CommandRecord,
    resultValue: {
      readonly exitCode: number;
      readonly redactedOutput: string;
      readonly output?: PublicValue;
    },
  ): Promise<CommandRecord> {
    return withTenantTransaction(this.pool, input, async (transaction) => {
      const result = await transaction.query(
        `UPDATE oao.sandbox_commands SET state='completed',safe_result=$5,completed_at=clock_timestamp()
         WHERE organization_id=$1 AND project_id=$2 AND id=$3 AND execution_fence=$4
           AND state='running' RETURNING *`,
        [
          input.organizationId,
          input.projectId,
          command.id,
          command.fence.toString(),
          resultValue,
        ],
      );
      if (!result.rowCount)
        throw new Error("Stale sandbox command result fence");
      const completed = this.mapCommand(
        result.rows[0] as Record<string, unknown>,
      );
      await appendSandboxEvent(
        transaction,
        input,
        `command:${command.id}:completed`,
        "sandbox.command_completed",
        {
          sandboxId: input.id,
          commandId: command.id,
          exitCode: resultValue.exitCode,
        },
      );
      return completed;
    });
  }

  async failCommand(
    input: InstanceRecord,
    command: CommandRecord,
  ): Promise<CommandRecord> {
    return withTenantTransaction(this.pool, input, async (transaction) => {
      const result = await transaction.query(
        `UPDATE oao.sandbox_commands SET state='failed',safe_result=$5,
          completed_at=clock_timestamp() WHERE organization_id=$1 AND project_id=$2
          AND id=$3 AND execution_fence=$4 AND state='running' RETURNING *`,
        [
          input.organizationId,
          input.projectId,
          command.id,
          command.fence.toString(),
          { exitCode: -1, redactedOutput: "Sandbox command failed" },
        ],
      );
      if (!result.rowCount)
        throw new Error("Stale sandbox command failure fence");
      await appendSandboxEvent(
        transaction,
        input,
        `command:${command.id}:failed`,
        "sandbox.command_failed",
        { sandboxId: input.id, commandId: command.id },
      );
      return this.mapCommand(result.rows[0] as Record<string, unknown>);
    });
  }

  async recordArtifact(
    input: InstanceRecord &
      SandboxArtifactRecord & { readonly commandId?: string },
  ): Promise<void> {
    if (input.sha256.byteLength !== 32)
      throw new TypeError("Artifact SHA-256 must be 32 bytes");
    await withTenantTransaction(this.pool, input, (transaction) =>
      transaction.query(
        `INSERT INTO oao.sandbox_artifacts (
          organization_id,project_id,id,sandbox_id,run_id,command_id,artifact_key,
          artifact_ref,content_type,size_bytes,sha256
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
        ON CONFLICT (organization_id,project_id,artifact_key) DO NOTHING`,
        [
          input.organizationId,
          input.projectId,
          input.artifactId,
          input.id,
          input.runId,
          input.commandId ?? null,
          input.artifactKey,
          input.artifactRef,
          input.contentType,
          input.sizeBytes,
          input.sha256,
        ],
      ),
    );
  }

  private mapInstance(
    row: Record<string, unknown>,
    activeRunId = row.run_id as RunId,
  ): InstanceRecord {
    return {
      organizationId: row.organization_id as InstanceRecord["organizationId"],
      projectId: row.project_id as InstanceRecord["projectId"],
      id: row.id as string,
      runId: activeRunId,
      creatorRunId: row.run_id as RunId,
      threadId: row.thread_id as ThreadId,
      sessionId: row.session_id as SessionId,
      creationKey: row.creation_key as string,
      fence: BigInt(row.creation_fence as string),
      state: row.state as InstanceRecord["state"],
      ...(row.provider_ref ? { providerRef: row.provider_ref as string } : {}),
      target: (row.provider_target ?? row.target_preference) as string,
    };
  }

  private mapCommand(row: Record<string, unknown>): CommandRecord {
    const safeResult = row.safe_result as {
      exitCode: number;
      redactedOutput: string;
      output?: PublicValue;
    } | null;
    return {
      id: row.id as string,
      fence: BigInt(row.execution_fence as string),
      state: row.state as CommandRecord["state"],
      ...(safeResult ? { result: safeResult } : {}),
    };
  }
}

export class ManagedSandboxLifecycle {
  constructor(
    private readonly repository: SandboxRepository,
    private readonly provider: SandboxProviderPort,
  ) {}

  async ensure(
    input: TenantContext & {
      readonly sandboxId: string;
      readonly runId: RunId;
      readonly threadId: ThreadId;
      readonly sessionId: SessionId;
      readonly creationKey: string;
      readonly snapshotId: string;
      readonly egress: SandboxEgressPolicy;
      readonly targetPreference?: string;
    },
  ): Promise<{
    readonly record: InstanceRecord;
    readonly handle: SandboxHandle;
    readonly created: boolean;
  }> {
    this.validateEgress(input.egress);
    let record = await this.repository.reserveInstance({
      id: input.sandboxId,
      ...input,
    });
    let handle: SandboxHandle;
    let created = false;
    try {
      const existing = await this.provider.findByCreationKey(
        input.creationKey,
        input.egress,
        input.snapshotId,
      );
      if (existing) handle = existing;
      else {
        created = true;
        handle = await this.provider.create({
          creationKey: input.creationKey,
          snapshotId: input.snapshotId,
          egress: input.egress,
          ...(input.targetPreference
            ? { targetPreference: input.targetPreference }
            : {}),
        });
      }
    } catch (error) {
      await this.repository.markFailed(record);
      throw safeSandboxError(error, "Sandbox creation failed");
    }
    record = await this.repository.markRunning(record, handle);
    return { record, handle, created };
  }

  async execute(
    instance: {
      readonly record: InstanceRecord;
      readonly handle: SandboxHandle;
    },
    input: {
      readonly commandId: string;
      readonly commandKey: string;
      readonly command: string;
      readonly timeoutMs: number;
    },
  ): Promise<{ readonly exitCode: number; readonly redactedOutput: string }> {
    let command = await this.repository.reserveCommand({
      ...instance.record,
      commandId: input.commandId,
      commandKey: input.commandKey,
      safeCommand: { commandName: safeCommandName(input.command) },
    });
    if (command.state === "completed" && command.result) return command.result;
    command = await this.repository.markCommandRunning(
      instance.record,
      command,
    );
    let result: { readonly exitCode: number; readonly redactedOutput: string };
    try {
      result = await this.provider.execute({
        sandbox: instance.handle,
        command: input.command,
        timeoutMs: input.timeoutMs,
      });
    } catch (error) {
      await this.repository.failCommand(instance.record, command);
      throw safeSandboxError(error, "Sandbox command failed");
    }
    const committed = await this.repository.completeCommand(
      instance.record,
      command,
      result,
    );
    if (!committed.result)
      throw new Error("Sandbox command result was not committed");
    return committed.result;
  }

  async recordArtifact(
    instance: { readonly record: InstanceRecord },
    artifact: SandboxArtifactRecord & { readonly commandId?: string },
  ): Promise<void> {
    await this.repository.recordArtifact({ ...instance.record, ...artifact });
  }

  async stop(instance: {
    readonly record: InstanceRecord;
    readonly handle: SandboxHandle;
  }): Promise<void> {
    await this.provider.stop(instance.handle);
    await this.repository.markStopped(instance.record);
  }

  private validateEgress(policy: SandboxEgressPolicy): void {
    if (
      policy.mode === "none" &&
      (policy.allowedDomains?.length || policy.allowedCidrs?.length)
    )
      throw new TypeError("Network-none policy cannot include allowlists");
    if (
      policy.mode === "restricted" &&
      !policy.allowedDomains?.length &&
      !policy.allowedCidrs?.length
    )
      throw new TypeError(
        "Restricted egress requires a domain or CIDR allowlist",
      );
  }
}

type SandboxTool = ReturnType<NonNullable<SandboxFactory["tools"]>>[number];

export interface BrowserSnapshot {
  readonly accessibilityTree: unknown;
  readonly screenshotBase64?: string;
}

export type BrowserInteraction =
  | { readonly action: "click"; readonly nodeId: string }
  | {
      readonly action: "set_value";
      readonly nodeId: string;
      readonly value: string;
    }
  | {
      readonly action: "press";
      readonly key: string;
      readonly modifiers?: readonly string[];
    }
  | {
      readonly action: "scroll";
      readonly direction: "up" | "down";
      readonly amount?: number;
    };

export interface SandboxBrowserController {
  navigate(url: string, signal?: AbortSignal): Promise<void>;
  snapshot(signal?: AbortSignal): Promise<BrowserSnapshot>;
  interact(input: BrowserInteraction, signal?: AbortSignal): Promise<void>;
}

export function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw signal.reason ?? new Error("Operation aborted");
}

class FakeBrowserController implements SandboxBrowserController {
  #url = "about:blank";

  async navigate(url: string, signal?: AbortSignal): Promise<void> {
    throwIfAborted(signal);
    this.#url = url;
  }

  async snapshot(signal?: AbortSignal): Promise<BrowserSnapshot> {
    throwIfAborted(signal);
    return {
      accessibilityTree: {
        role: "document",
        name: `Deterministic browser at ${this.#url}`,
      },
    };
  }

  async interact(
    _input: BrowserInteraction,
    signal?: AbortSignal,
  ): Promise<void> {
    throwIfAborted(signal);
  }
}

const PACKAGED_SKILLS_ROOT = "/.flue/packaged-skills/";

type ReadTool = ReturnType<typeof createReadTool>;

function readResultText(path: string, description: string): string {
  return `${JSON.stringify(path)} ${description}`;
}

function binaryReadResult(
  path: string,
  sizeBytes: number,
  mimeType: string,
  description: string,
  shellEnabled: boolean,
): Awaited<ReturnType<ReadTool["execute"]>> {
  return {
    content: [
      {
        type: "text",
        text: readResultText(
          path,
          `is a binary file (${mimeType}, ${description}, ${sizeBytes} bytes). The read tool returns only text and images. ${
            shellEnabled
              ? "Inspect or convert it with the bash tool instead."
              : "This agent has no shell tool, so it cannot inspect this file."
          }`,
        ),
      },
    ],
    details: { path, binary: true, mimeType, sizeBytes },
  } as Awaited<ReturnType<ReadTool["execute"]>>;
}

/**
 * Flue's `read` decodes every file as UTF-8. This version reads the bytes once,
 * detects the type from the leading bytes, returns PNG, JPEG, WebP, GIF, and
 * TIFF files as resized image content, names other binary files, and hands
 * text to Flue's own formatter so truncation and offsets are unchanged.
 */
function createModelReadTool(
  sandbox: Sandbox,
  shellEnabled: boolean,
): SandboxTool {
  const textRead = createReadTool(sandbox);
  return {
    ...textRead,
    description: `${textRead.description} PNG, JPEG, WebP, GIF, and TIFF images are returned as images, downscaled to at most ${MODEL_IMAGE_MAX_DIMENSION} px on the long side. Other binary files are identified by type instead of being returned as text.`,
    async execute(toolCallId, params, signal, onUpdate) {
      // Packaged Skill resources exist only in Flue's text readFile overlay.
      if (params.path.startsWith(PACKAGED_SKILLS_ROOT))
        return textRead.execute(toolCallId, params, signal, onUpdate);
      throwIfAborted(signal);
      const bytes = await sandbox.readFileBuffer(params.path);
      throwIfAborted(signal);
      const content = classifyFileContent(bytes);
      if (content.kind === "text")
        return createReadTool({
          ...sandbox,
          readFile: async () => content.text,
        }).execute(toolCallId, params, signal, onUpdate);
      if (content.kind === "binary")
        return binaryReadResult(
          params.path,
          bytes.byteLength,
          content.mimeType,
          content.description,
          shellEnabled,
        );
      let image: Awaited<ReturnType<typeof prepareModelImage>>;
      try {
        image = await prepareModelImage(bytes);
      } catch (error) {
        if (!(error instanceof ModelImageError)) throw error;
        return binaryReadResult(
          params.path,
          bytes.byteLength,
          content.mimeType,
          `an image that cannot be shown: ${error.message}`,
          shellEnabled,
        );
      }
      const source = `${image.sourceMimeType}, ${image.sourceWidth}x${image.sourceHeight} px`;
      return {
        content: [
          {
            type: "text",
            text: readResultText(
              params.path,
              image.converted
                ? `is an image (${source}), shown below as ${image.mimeType} at ${image.width}x${image.height} px.`
                : `is an image (${source}), shown below.`,
            ),
          },
          { type: "image", data: image.data, mimeType: image.mimeType },
        ],
        details: {
          path: params.path,
          mimeType: image.sourceMimeType,
          sizeBytes: bytes.byteLength,
          width: image.sourceWidth,
          height: image.sourceHeight,
          shownWidth: image.width,
          shownHeight: image.height,
        },
      } as Awaited<ReturnType<ReadTool["execute"]>>;
    },
  } as ReadTool as SandboxTool;
}

export function composeSandboxTools(
  sandbox: Sandbox,
  capabilities: readonly SandboxCapability[],
  browser?: SandboxBrowserController,
): SandboxTool[] {
  const enabled = new Set(capabilities);
  const tools: SandboxTool[] = [];
  if (enabled.has("filesystem_read"))
    tools.push(createModelReadTool(sandbox, enabled.has("shell")));
  if (enabled.has("filesystem_write"))
    tools.push(createWriteTool(sandbox), createEditTool(sandbox));
  if (enabled.has("shell"))
    tools.push(
      createBashTool(sandbox),
      createGrepTool(sandbox),
      createGlobTool(sandbox),
    );
  if (enabled.has("browser")) {
    if (!browser)
      throw new Error("This sandbox does not support browser tools");
    tools.push(
      {
        name: "browser_navigate",
        label: "Navigate browser",
        description:
          "Navigate the sandbox browser to an allowed absolute HTTP(S) URL.",
        parameters: Type.Object({ url: Type.String() }),
        async execute(
          _id: string,
          params: { readonly url: string },
          signal?: AbortSignal,
        ) {
          await browser.navigate(params.url, signal);
          return {
            content: [{ type: "text", text: `Navigated to ${params.url}` }],
            details: { url: params.url },
          };
        },
      } as SandboxTool,
      {
        name: "browser_snapshot",
        label: "Inspect browser",
        description:
          "Return the browser accessibility tree and a compressed screenshot.",
        parameters: Type.Object({}),
        async execute(_id: string, _params: unknown, signal?: AbortSignal) {
          const result = await browser.snapshot(signal);
          const serialized = JSON.stringify(result.accessibilityTree);
          const content: Array<
            | { readonly type: "text"; readonly text: string }
            | {
                readonly type: "image";
                readonly data: string;
                readonly mimeType: string;
              }
          > = [
            {
              type: "text",
              text:
                serialized.length > 30_000
                  ? `${serialized.slice(0, 30_000)}\n[truncated]`
                  : serialized,
            },
          ];
          if (result.screenshotBase64)
            content.push({
              type: "image",
              data: result.screenshotBase64,
              mimeType: "image/jpeg",
            });
          return {
            content,
            details: { screenshotIncluded: Boolean(result.screenshotBase64) },
          };
        },
      } as SandboxTool,
      {
        name: "browser_interact",
        label: "Interact with browser",
        description:
          "Click or fill an accessibility node, press a key, or scroll.",
        parameters: Type.Union([
          Type.Object({
            action: Type.Literal("click"),
            nodeId: Type.String(),
          }),
          Type.Object({
            action: Type.Literal("set_value"),
            nodeId: Type.String(),
            value: Type.String(),
          }),
          Type.Object({
            action: Type.Literal("press"),
            key: Type.String(),
            modifiers: Type.Optional(Type.Array(Type.String())),
          }),
          Type.Object({
            action: Type.Literal("scroll"),
            direction: Type.Union([Type.Literal("up"), Type.Literal("down")]),
            amount: Type.Optional(Type.Number({ minimum: 1, maximum: 20 })),
          }),
        ]),
        executionMode: "sequential",
        async execute(
          _id: string,
          params: BrowserInteraction,
          signal?: AbortSignal,
        ) {
          await browser.interact(params, signal);
          return {
            content: [{ type: "text", text: `${params.action} completed` }],
            details: { action: params.action },
          };
        },
      } as SandboxTool,
    );
  }
  return tools;
}

export function withDurableToolAudit(
  tools: readonly SandboxTool[],
  repository: SandboxRepository,
  instance: { readonly record: InstanceRecord },
): SandboxTool[] {
  return tools.map(
    (tool) =>
      ({
        ...tool,
        async execute(
          toolCallId: string,
          params: unknown,
          signal?: AbortSignal,
          onUpdate?: Parameters<SandboxTool["execute"]>[3],
        ) {
          let command = await repository.reserveCommand({
            ...instance.record,
            commandId: stableUuid(
              `sandbox-tool:${instance.record.id}:${toolCallId}`,
            ),
            commandKey: `sandbox-tool:${instance.record.runId}:${toolCallId}`,
            safeCommand: safeSandboxToolCommand(tool.name, params),
          });
          if (command.state === "completed")
            return {
              content: [
                {
                  type: "text",
                  text: "Sandbox tool call was already completed.",
                },
              ],
              details: { replayed: true, toolName: tool.name },
            };
          command = await repository.markCommandRunning(
            instance.record,
            command,
          );
          let result: Awaited<ReturnType<SandboxTool["execute"]>>;
          try {
            result = await tool.execute(toolCallId, params, signal, onUpdate);
          } catch (error) {
            // Keep the tool's own error for the model even if the log write fails.
            await repository
              .failCommand(instance.record, command)
              .catch(() => undefined);
            throw error;
          }
          // The tool succeeded: a log write failure must not become a tool error.
          try {
            await repository.completeCommand(instance.record, command, {
              exitCode: 0,
              redactedOutput: "Sandbox tool completed",
              output: transcriptValue(result),
            });
          } catch {
            // Never leave the row running: fall back to a bare completion,
            // then to the failure record the log used before.
            await repository
              .completeCommand(instance.record, command, {
                exitCode: 0,
                redactedOutput:
                  "Sandbox tool completed; its output could not be recorded",
              })
              .catch(() => repository.failCommand(instance.record, command))
              .catch(() => undefined);
          }
          return result;
        },
      }) as SandboxTool,
  );
}

export class FakeSandboxProvider implements FlueSandboxProviderPort {
  readonly calls: string[] = [];
  readonly #sandboxes = new Map<string, SandboxHandle>();

  async findByCreationKey(key: string): Promise<SandboxHandle | undefined> {
    this.calls.push(`find:${key}`);
    return this.#sandboxes.get(key);
  }
  async create(input: {
    readonly creationKey: string;
    readonly targetPreference?: string;
  }): Promise<SandboxHandle> {
    this.calls.push(`create:${input.creationKey}`);
    const handle = {
      providerRef: `fake:${input.creationKey}`,
      target: input.targetPreference ?? "provider-default",
    };
    this.#sandboxes.set(input.creationKey, handle);
    return handle;
  }
  async execute(input: {
    readonly command: string;
  }): Promise<{ readonly exitCode: number; readonly redactedOutput: string }> {
    this.calls.push(`execute:${input.command}`);
    return { exitCode: 0, redactedOutput: "deterministic sandbox output" };
  }
  async stop(sandbox: SandboxHandle): Promise<void> {
    this.calls.push(`stop:${sandbox.providerRef}`);
  }

  flueFactory(
    _sandbox: SandboxHandle,
    options: {
      readonly capabilities: readonly SandboxCapability[];
      readonly egress: SandboxEgressPolicy;
    },
  ): SandboxFactory {
    return createFakeFlueSandbox(options.capabilities);
  }
}

export interface ManagedSandboxFactory extends SandboxFactory {
  persistWorkspace(sandbox: Sandbox): Promise<void>;
}

export function sandboxWorkspaceLifecycleIdentity(input: {
  readonly organizationId: string;
  readonly projectId: string;
  readonly ownerThreadId: string;
}): string {
  return [
    "oao-sandbox-v1",
    input.organizationId,
    input.projectId,
    input.ownerThreadId,
  ].join(":");
}

export function createManagedFlueSandbox(input: {
  readonly pool: PgPool;
  readonly provider: FlueSandboxProviderPort;
  readonly organizationId: TenantContext["organizationId"];
  readonly projectId: TenantContext["projectId"];
  readonly runId: RunId;
  readonly threadId: ThreadId;
  readonly sessionId: SessionId;
  readonly workspaceOwnerRunId?: RunId;
  readonly workspaceOwnerThreadId?: ThreadId;
  readonly workspaceOwnerSessionId?: SessionId;
  readonly snapshotId: string;
  readonly egress: SandboxEgressPolicy;
  readonly targetPreference?: string;
  readonly capabilities?: readonly SandboxCapability[];
  readonly workspaceBackupStore?: WorkspaceBackupStore;
}): ManagedSandboxFactory {
  const repository = new PostgresSandboxRepository(
    input.pool,
    input.provider.providerType,
  );
  const lifecycle = new ManagedSandboxLifecycle(repository, input.provider);
  const capabilities = input.capabilities ?? DEFAULT_SANDBOX_CAPABILITIES;
  let providerFactory: SandboxFactory | undefined;
  let managedInstance:
    | { readonly record: InstanceRecord; readonly handle: SandboxHandle }
    | undefined;
  const persistWorkspace = async () => {
    if (!input.workspaceBackupStore) return;
    if (!managedInstance)
      throw new Error("Managed sandbox instance is unavailable");
    if (!input.provider.captureWorkspace)
      throw new Error("Sandbox provider cannot capture workspace backups");
    const archive = await input.provider.captureWorkspace(
      managedInstance.handle,
    );
    const files = input.provider.listWorkspaceFiles
      ? await input.provider.listWorkspaceFiles(managedInstance.handle)
      : [];
    await input.workspaceBackupStore.save(archive, files);
  };
  return {
    async createSandbox({ id }) {
      const ownerRunId = input.workspaceOwnerRunId ?? input.runId;
      const ownerThreadId = input.workspaceOwnerThreadId ?? input.threadId;
      const ownerSessionId = input.workspaceOwnerSessionId ?? input.sessionId;
      const lifecycleIdentity = sandboxWorkspaceLifecycleIdentity({
        organizationId: input.organizationId,
        projectId: input.projectId,
        ownerThreadId,
      });
      const managed = await lifecycle.ensure({
        organizationId: input.organizationId,
        projectId: input.projectId,
        runId: ownerRunId,
        threadId: ownerThreadId,
        sessionId: ownerSessionId,
        sandboxId: stableUuid(lifecycleIdentity),
        creationKey: lifecycleIdentity,
        snapshotId: input.snapshotId,
        egress: input.egress,
        ...(input.targetPreference
          ? { targetPreference: input.targetPreference }
          : {}),
      });
      managedInstance = {
        ...managed,
        record: { ...managed.record, runId: input.runId },
      };
      if (managed.created && input.workspaceBackupStore) {
        try {
          const archive = await input.workspaceBackupStore.load();
          if (archive) {
            if (!input.provider.restoreWorkspace)
              throw new Error(
                "Sandbox provider cannot restore workspace backups",
              );
            await input.provider.restoreWorkspace(managed.handle, archive);
            await input.workspaceBackupStore.markRestored();
          }
        } catch {
          await repository.markFailed(managed.record);
          throw new Error("Workspace restoration failed");
        }
      }
      providerFactory = input.provider.flueFactory(managed.handle, {
        capabilities,
        egress: input.egress,
      });
      try {
        const sandbox = await providerFactory.createSandbox({ id });
        workspacePersistenceBySandbox.set(sandbox, persistWorkspace);
        return sandbox;
      } catch {
        await repository.markFailed(managed.record);
        throw new Error("Sandbox initialization failed");
      }
    },
    tools: (sandbox, options) => {
      if (!providerFactory?.tools)
        throw new Error("Sandbox tools requested before sandbox creation");
      if (!managedInstance)
        throw new Error("Managed sandbox instance is unavailable");
      return withDurableToolAudit(
        providerFactory.tools(sandbox, options),
        repository,
        managedInstance,
      );
    },
    async persistWorkspace(sandbox) {
      await persistRegisteredWorkspace(sandbox);
    },
  };
}

export function workspaceBackupIdentityForRun(input: {
  readonly organizationId: TenantContext["organizationId"];
  readonly projectId: TenantContext["projectId"];
  readonly runId: RunId;
  readonly threadId: ThreadId;
  readonly sessionId: SessionId;
  readonly workspaceOwnerRunId?: RunId;
  readonly workspaceOwnerThreadId?: ThreadId;
  readonly workspaceOwnerSessionId?: SessionId;
}): WorkspaceBackupIdentity {
  const threadId = input.workspaceOwnerThreadId ?? input.threadId;
  const sessionId = input.workspaceOwnerSessionId ?? input.sessionId;
  const currentRunOwnsWorkspace =
    threadId === input.threadId && sessionId === input.sessionId;
  return {
    organizationId: input.organizationId,
    projectId: input.projectId,
    threadId,
    sessionId,
    runId: currentRunOwnsWorkspace
      ? input.runId
      : (input.workspaceOwnerRunId ?? input.runId),
  };
}

export function createProjectFlueSandbox(input: {
  readonly resolveProvider: (
    type: SandboxProviderType,
    options: { apiKey: string; target?: string },
    capabilities: readonly SandboxCapability[],
  ) => FlueSandboxProviderPort;
  readonly pool: PgPool;
  readonly credentialCipher: ProviderCredentialCipher;
  readonly providerKey: string;
  readonly organizationId: TenantContext["organizationId"];
  readonly projectId: TenantContext["projectId"];
  readonly runId: RunId;
  readonly threadId: ThreadId;
  readonly sessionId: SessionId;
  readonly workspaceOwnerRunId?: RunId;
  readonly workspaceOwnerThreadId?: ThreadId;
  readonly workspaceOwnerSessionId?: SessionId;
  readonly snapshotId: string;
  readonly network: "none" | "restricted";
  readonly capabilities: readonly SandboxCapability[];
  readonly workspaceBackupResolver?: {
    resolve(
      identity: WorkspaceBackupIdentity,
    ): Promise<WorkspaceBackupStore | undefined>;
  };
}): ManagedSandboxFactory {
  let resolved: ManagedSandboxFactory | undefined;
  return {
    async createSandbox(options) {
      const configuration = await withTenantTransaction(
        input.pool,
        input,
        async (transaction) => {
          const result = await transaction.query<{
            readonly id: string;
            readonly provider_type: string;
            readonly encrypted_api_key: Buffer;
            readonly encryption_nonce: Buffer;
            readonly encryption_tag: Buffer;
            readonly encryption_key_version: number;
            readonly target: string | null;
            readonly restricted_egress: {
              readonly allowedDomains?: readonly string[];
              readonly allowedCidrs?: readonly string[];
            };
          }>(
            `SELECT id,provider_type,encrypted_api_key,encryption_nonce,
                    encryption_tag,encryption_key_version,target,restricted_egress
               FROM oao.project_sandbox_providers
              WHERE organization_id=$1 AND provider_key=$2`,
            [input.organizationId, input.providerKey],
          );
          const row = result.rows[0];
          if (!row)
            throw new Error(
              `Sandbox provider ${input.providerKey} is not configured for this organization`,
            );
          return row;
        },
      );
      if (
        configuration.provider_type !== "daytona" &&
        configuration.provider_type !== "boxd"
      )
        throw new Error("Unsupported sandbox provider type");
      const providerId = String(configuration.id);
      const apiKey = input.credentialCipher.decrypt(
        {
          ciphertext: configuration.encrypted_api_key,
          nonce: configuration.encryption_nonce,
          tag: configuration.encryption_tag,
          keyVersion: configuration.encryption_key_version,
        },
        {
          organizationId: input.organizationId,
          providerId,
          providerType: configuration.provider_type,
        },
      );
      const restricted = configuration.restricted_egress;
      const egress: SandboxEgressPolicy =
        input.network === "none"
          ? { mode: "none" }
          : {
              mode: "restricted",
              allowedDomains: restricted.allowedDomains ?? [],
              allowedCidrs: restricted.allowedCidrs ?? [],
            };
      const provider = input.resolveProvider(
        configuration.provider_type,
        {
          apiKey,
          ...(configuration.target
            ? { target: String(configuration.target) }
            : {}),
        },
        input.capabilities,
      );
      const workspaceBackupStore = await input.workspaceBackupResolver?.resolve(
        workspaceBackupIdentityForRun(input),
      );
      resolved = createManagedFlueSandbox({
        ...input,
        provider,
        egress,
        ...(configuration.target
          ? { targetPreference: String(configuration.target) }
          : {}),
        ...(workspaceBackupStore ? { workspaceBackupStore } : {}),
      });
      return resolved.createSandbox(options);
    },
    tools(sandbox, options) {
      if (!resolved?.tools)
        throw new Error("Sandbox tools requested before provider resolution");
      return resolved.tools(sandbox, options);
    },
    async persistWorkspace(sandbox) {
      await persistRegisteredWorkspace(sandbox);
    },
  };
}

export function createFakeFlueSandbox(
  capabilities: readonly SandboxCapability[] = DEFAULT_SANDBOX_CAPABILITIES,
): SandboxFactory {
  const browser = new FakeBrowserController();
  return {
    async createSandbox() {
      const files = new Map<string, Uint8Array>();
      const driver: SandboxDriver = {
        async readFile(path) {
          const value = files.get(path);
          if (!value) throw new Error("File not found");
          return Buffer.from(value).toString("utf8");
        },
        async readFileBuffer(path) {
          const value = files.get(path);
          if (!value) throw new Error("File not found");
          return value;
        },
        async writeFile(path, content) {
          files.set(
            path,
            typeof content === "string" ? Buffer.from(content) : content,
          );
        },
        async stat(path): Promise<FileStat> {
          const value = files.get(path);
          if (!value) throw new Error("File not found");
          return {
            isFile: true,
            isDirectory: false,
            size: value.byteLength,
            mtime: new Date(0),
          };
        },
        async readdir(path) {
          const prefix = path.endsWith("/") ? path : `${path}/`;
          return [...files.keys()]
            .filter((entry) => entry.startsWith(prefix))
            .map((entry) => entry.slice(prefix.length).split("/")[0])
            .filter((entry): entry is string => Boolean(entry));
        },
        async exists(path) {
          return files.has(path);
        },
        async mkdir() {},
        async rm(path) {
          files.delete(path);
        },
        async exec(command) {
          return {
            stdout: `deterministic:${command}`,
            stderr: "",
            exitCode: 0,
          };
        },
      };
      return sandboxFromDriver(driver, "/workspace");
    },
    tools: (sandbox) => composeSandboxTools(sandbox, capabilities, browser),
  };
}

/** Managed OAO sessions only mount PostgreSQL-bound Skills through useSkill. */
export function isReservedWorkspaceSkillPath(path: string): boolean {
  const normalized = path.replaceAll(/\/{2,}/gu, "/");
  return /(?:^|\/)\.agents\/skills(?:\/|$)/u.test(normalized);
}
