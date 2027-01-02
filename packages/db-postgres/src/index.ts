import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import type {
  EventId,
  OrganizationId,
  PrincipalId,
  ProjectId,
  PublicValue,
  RunId,
  RunState,
  ThreadId,
  ToolCallId,
} from "@oao/domain";
import { assertPublicPayload } from "@oao/domain";
import type {
  AppendedProductEvent,
  AtomicEventAppender,
  ProductEventInput,
  WakeOnlyNotifier,
  WakeSubscriptionScope,
} from "@oao/events";
import pg from "pg";

const { Pool } = pg;
export type PgPool = pg.Pool;
export type PgClient = pg.PoolClient;

export interface TenantContext {
  readonly organizationId: OrganizationId;
  readonly projectId: ProjectId;
}

export interface Queryable {
  query(text: string, values?: readonly unknown[]): Promise<pg.QueryResult>;
}

export interface MigrationResult {
  readonly applied: readonly string[];
  readonly alreadyApplied: readonly string[];
}

export interface CreatePoolOptions {
  /** Most connections the pool opens. Defaults to 10. */
  readonly max?: number;
  /** How long a query waits for a free connection before it fails. Defaults to 10 seconds. */
  readonly connectionTimeoutMillis?: number;
  /**
   * Called when PostgreSQL closes a connection while it sits idle in the pool,
   * for example on a server restart, a failover or a forced database drop.
   * The pool has already discarded that connection and opens a new one for the
   * next query. Defaults to ignoring the error.
   */
  readonly onIdleClientError?: (error: Error) => void;
  /**
   * Called when a connection fails while a caller has it checked out, for
   * example when its backend is terminated in the middle of a transaction.
   * The caller's pending query rejects with the same error; this hook only
   * reports it. Defaults to ignoring the error.
   */
  readonly onClientError?: (error: Error) => void;
}

/** Reads `DATABASE_POOL_MAX`: an integer from 1 to 200, 10 when unset. */
export function databasePoolMax(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.DATABASE_POOL_MAX?.trim();
  if (!raw) return 10;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > 200)
    throw new Error("DATABASE_POOL_MAX must be an integer from 1 to 200");
  return value;
}

export function createPool(
  connectionString: string,
  options: CreatePoolOptions = {},
): PgPool {
  const pool = new Pool({
    connectionString,
    max: options.max ?? 10,
    idleTimeoutMillis: 10_000,
    connectionTimeoutMillis: options.connectionTimeoutMillis ?? 10_000,
  });
  // pg-pool re-emits an idle connection's error on the pool. Without a
  // listener Node treats that as an uncaught exception and the process exits.
  const onIdleClientError = options.onIdleClientError ?? (() => undefined);
  pool.on("error", (error) => onIdleClientError(error));
  // A connection that fails while checked out emits 'error' on the client
  // itself, which pg-pool does not forward. Without a listener there the
  // process exits; the caller's query still rejects with the error.
  // Idle errors already reach onIdleClientError, so only checked-out clients
  // are reported here.
  const onClientError = options.onClientError ?? (() => undefined);
  const checkedOut = new WeakSet<pg.PoolClient>();
  pool.on("acquire", (client) => checkedOut.add(client));
  pool.on("release", (_error, client) => checkedOut.delete(client));
  pool.on("connect", (client) => {
    client.on("error", (error) => {
      if (checkedOut.has(client)) onClientError(error);
    });
  });
  return pool;
}

export async function migrate(
  pool: PgPool,
  directory = fileURLToPath(new URL("../migrations", import.meta.url)),
): Promise<MigrationResult> {
  const client = await pool.connect();
  const applied: string[] = [];
  const alreadyApplied: string[] = [];
  try {
    await client.query("SELECT pg_advisory_lock($1)", [1_849_665_221]);
    await client.query(`
      CREATE TABLE IF NOT EXISTS public.oao_schema_migrations (
        name text PRIMARY KEY,
        checksum text NOT NULL,
        applied_at timestamptz NOT NULL DEFAULT clock_timestamp()
      )
    `);
    const names = (await readdir(directory))
      .filter((name) => /^\d+_.+\.sql$/u.test(name))
      .sort();
    for (const name of names) {
      const sql = await readFile(`${directory}/${name}`, "utf8");
      const checksum = createHash("sha256").update(sql).digest("hex");
      const existing = await client.query<{ checksum: string }>(
        "SELECT checksum FROM public.oao_schema_migrations WHERE name = $1",
        [name],
      );
      if (existing.rowCount) {
        if (existing.rows[0]?.checksum !== checksum)
          throw new Error(`Applied migration was modified: ${name}`);
        alreadyApplied.push(name);
        continue;
      }
      await client.query("BEGIN");
      try {
        await client.query(sql);
        await client.query(
          "INSERT INTO public.oao_schema_migrations (name, checksum) VALUES ($1, $2)",
          [name, checksum],
        );
        await client.query("COMMIT");
        applied.push(name);
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      }
    }
    return { applied, alreadyApplied };
  } finally {
    await client
      .query("SELECT pg_advisory_unlock($1)", [1_849_665_221])
      .catch(() => undefined);
    client.release();
  }
}

export interface TenantTransactionOptions {
  /** Optional opaque request ID for activity correlated with an API call. */
  readonly requestId?: string;
  /**
   * A read-only, repeatable-read transaction: every query sees the same
   * snapshot, so related tables read in separate queries stay consistent.
   */
  readonly snapshot?: boolean;
}

export async function withTenantTransaction<T>(
  pool: PgPool,
  tenant: TenantContext,
  callback: (transaction: PgClient) => Promise<T>,
  options: TenantTransactionOptions = {},
): Promise<T> {
  const client = await pool.connect();
  // A connection whose ROLLBACK fails is broken; destroy it instead of
  // returning it to the pool for the next caller.
  let broken = false;
  try {
    await client.query(
      options.snapshot
        ? "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY"
        : "BEGIN",
    );
    await client.query("SET LOCAL ROLE oao_app");
    const ids = [tenant.organizationId, tenant.projectId];
    if (options.requestId)
      await client.query(
        "SELECT oao.set_tenant_context($1, $2), set_config('oao.request_id',$3,true)",
        [...ids, options.requestId],
      );
    else await client.query("SELECT oao.set_tenant_context($1, $2)", ids);
    const result = await callback(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {
      broken = true;
    });
    throw error;
  } finally {
    client.release(broken);
  }
}

export interface CreateRunInput extends TenantContext {
  readonly id: RunId;
  readonly threadId: ThreadId;
  readonly sessionId: string;
  readonly agentVersionId: string;
  readonly createdByPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly inputPublic: Readonly<Record<string, PublicValue>>;
}

export interface RunRecord extends TenantContext {
  readonly id: RunId;
  readonly threadId: ThreadId;
  readonly state: RunState;
  readonly admittedAt?: Date;
  readonly cancellationRequestedAt?: Date;
}

export interface RunRepository {
  create(transaction: Queryable, input: CreateRunInput): Promise<RunRecord>;
  transition(
    transaction: Queryable,
    tenant: TenantContext,
    runId: RunId,
    state: RunState,
  ): Promise<RunRecord>;
  requestCancellation(
    transaction: Queryable,
    tenant: TenantContext,
    runId: RunId,
  ): Promise<
    "cancelled_pre_admission" | "reconcile_and_abort" | "already_settled"
  >;
}

export interface AdmissionRepository {
  reserve(
    transaction: Queryable,
    input: TenantContext & {
      readonly threadId: ThreadId;
      readonly runId: RunId;
      readonly admissionKey: string;
      readonly requestHash: Uint8Array;
    },
  ): Promise<{
    readonly runId: RunId;
    readonly state: "reserved" | "ambiguous" | "admitted";
    readonly fence: bigint;
  }>;
}

export interface IdempotencyRepository {
  claimIdempotency(
    transaction: Queryable,
    input: TenantContext & {
      readonly scope: string;
      readonly key: string;
      readonly requestHash: Uint8Array;
      readonly expiresAt: Date;
    },
  ): Promise<"claimed" | "replayed">;
}

export interface ToolClaimRepository {
  claimToolCall(
    transaction: Queryable,
    input: TenantContext & {
      readonly toolCallId: ToolCallId;
      readonly principalId: PrincipalId;
      readonly leaseMilliseconds: number;
    },
  ): Promise<bigint>;
  beginPlatformExecution(
    transaction: Queryable,
    input: TenantContext & {
      readonly toolCallId: ToolCallId;
      readonly servicePrincipalId: PrincipalId;
      readonly leaseMilliseconds: number;
    },
  ): Promise<bigint>;
  submitResult(
    transaction: Queryable,
    input: TenantContext & {
      readonly toolCallId: ToolCallId;
      readonly principalId: PrincipalId;
      readonly fence: bigint;
      readonly idempotencyKey: string;
      readonly requestHash: Uint8Array;
      readonly safeResult: Readonly<Record<string, PublicValue>>;
    },
  ): Promise<"submitted" | "replayed">;
}

interface RunRow {
  organization_id: OrganizationId;
  project_id: ProjectId;
  id: RunId;
  thread_id: ThreadId;
  state: RunState;
  admitted_at: Date | null;
  cancellation_requested_at: Date | null;
}

function mapRun(row: RunRow): RunRecord {
  return {
    organizationId: row.organization_id,
    projectId: row.project_id,
    id: row.id,
    threadId: row.thread_id,
    state: row.state,
    ...(row.admitted_at ? { admittedAt: row.admitted_at } : {}),
    ...(row.cancellation_requested_at
      ? { cancellationRequestedAt: row.cancellation_requested_at }
      : {}),
  };
}

export class PostgresFoundationRepository
  implements
    RunRepository,
    AdmissionRepository,
    IdempotencyRepository,
    ToolClaimRepository
{
  async create(
    transaction: Queryable,
    input: CreateRunInput,
  ): Promise<RunRecord> {
    assertPublicPayload(input.inputPublic);
    const result = await transaction.query(
      `INSERT INTO oao.runs (
        organization_id, project_id, id, thread_id, session_id, agent_version_id,
        created_by_principal_id, idempotency_key, input_public
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
      [
        input.organizationId,
        input.projectId,
        input.id,
        input.threadId,
        input.sessionId,
        input.agentVersionId,
        input.createdByPrincipalId,
        input.idempotencyKey,
        input.inputPublic,
      ],
    );
    return mapRun(result.rows[0] as RunRow);
  }

  async transition(
    transaction: Queryable,
    tenant: TenantContext,
    runId: RunId,
    state: RunState,
  ): Promise<RunRecord> {
    const result = await transaction.query(
      "UPDATE oao.runs SET state = $4 WHERE organization_id = $1 AND project_id = $2 AND id = $3 RETURNING *",
      [tenant.organizationId, tenant.projectId, runId, state],
    );
    if (!result.rowCount) throw new Error("Run not found");
    return mapRun(result.rows[0] as RunRow);
  }

  async requestCancellation(
    transaction: Queryable,
    tenant: TenantContext,
    runId: RunId,
  ): Promise<
    "cancelled_pre_admission" | "reconcile_and_abort" | "already_settled"
  > {
    const result = await transaction.query(
      "SELECT oao.request_run_cancellation($1,$2,$3) AS outcome",
      [tenant.organizationId, tenant.projectId, runId],
    );
    return (
      result.rows[0] as {
        outcome:
          "cancelled_pre_admission" | "reconcile_and_abort" | "already_settled";
      }
    ).outcome;
  }

  async reserve(
    transaction: Queryable,
    input: TenantContext & {
      readonly threadId: ThreadId;
      readonly runId: RunId;
      readonly admissionKey: string;
      readonly requestHash: Uint8Array;
    },
  ): Promise<{
    readonly runId: RunId;
    readonly state: "reserved" | "ambiguous" | "admitted";
    readonly fence: bigint;
  }> {
    const result = await transaction.query(
      "SELECT (h).run_id AS run_id, (h).state AS state, (h).fence AS fence FROM (SELECT oao.reserve_thread_admission($1,$2,$3,$4,$5,$6) AS h) q",
      [
        input.organizationId,
        input.projectId,
        input.threadId,
        input.runId,
        input.admissionKey,
        input.requestHash,
      ],
    );
    const row = result.rows[0] as {
      run_id: RunId;
      state: "reserved" | "ambiguous" | "admitted";
      fence: string;
    };
    return { runId: row.run_id, state: row.state, fence: BigInt(row.fence) };
  }

  async claimIdempotency(
    transaction: Queryable,
    input: TenantContext & {
      readonly scope: string;
      readonly key: string;
      readonly requestHash: Uint8Array;
      readonly expiresAt: Date;
    },
  ): Promise<"claimed" | "replayed"> {
    const result = await transaction.query(
      "SELECT oao.claim_idempotency($1,$2,$3,$4,$5,$6) AS outcome",
      [
        input.organizationId,
        input.projectId,
        input.scope,
        input.key,
        input.requestHash,
        input.expiresAt,
      ],
    );
    return (result.rows[0] as { outcome: "claimed" | "replayed" }).outcome;
  }

  async claimToolCall(
    transaction: Queryable,
    input: TenantContext & {
      readonly toolCallId: ToolCallId;
      readonly principalId: PrincipalId;
      readonly leaseMilliseconds: number;
    },
  ): Promise<bigint> {
    const result = await transaction.query(
      "SELECT oao.claim_tool_call($1,$2,$3,$4,($5 || ' milliseconds')::interval) AS fence",
      [
        input.organizationId,
        input.projectId,
        input.toolCallId,
        input.principalId,
        input.leaseMilliseconds,
      ],
    );
    return BigInt((result.rows[0] as { fence: string }).fence);
  }

  async beginPlatformExecution(
    transaction: Queryable,
    input: TenantContext & {
      readonly toolCallId: ToolCallId;
      readonly servicePrincipalId: PrincipalId;
      readonly leaseMilliseconds: number;
    },
  ): Promise<bigint> {
    const result = await transaction.query(
      "SELECT oao.begin_platform_tool_execution($1,$2,$3,$4,($5 || ' milliseconds')::interval) AS fence",
      [
        input.organizationId,
        input.projectId,
        input.toolCallId,
        input.servicePrincipalId,
        input.leaseMilliseconds,
      ],
    );
    return BigInt((result.rows[0] as { fence: string }).fence);
  }

  async submitResult(
    transaction: Queryable,
    input: TenantContext & {
      readonly toolCallId: ToolCallId;
      readonly principalId: PrincipalId;
      readonly fence: bigint;
      readonly idempotencyKey: string;
      readonly requestHash: Uint8Array;
      readonly safeResult: Readonly<Record<string, PublicValue>>;
    },
  ): Promise<"submitted" | "replayed"> {
    assertPublicPayload(input.safeResult);
    const result = await transaction.query(
      "SELECT oao.submit_tool_result($1,$2,$3,$4,$5,$6,$7,$8) AS outcome",
      [
        input.organizationId,
        input.projectId,
        input.toolCallId,
        input.principalId,
        input.fence.toString(),
        input.idempotencyKey,
        input.requestHash,
        input.safeResult,
      ],
    );
    return (result.rows[0] as { outcome: "submitted" | "replayed" }).outcome;
  }
}

interface EventRow {
  organization_id: OrganizationId;
  project_id: ProjectId;
  project_position: string;
  id: EventId;
  aggregate_type: string;
  aggregate_id: string;
  aggregate_sequence: string;
  event_kind: string;
  public_payload: Readonly<Record<string, PublicValue>>;
  occurred_at: Date;
}

export class PostgresEventAppender implements AtomicEventAppender<Queryable> {
  async append(
    transaction: Queryable,
    input: ProductEventInput,
  ): Promise<AppendedProductEvent> {
    assertPublicPayload(input.publicPayload);
    const result = await transaction.query(
      "SELECT (event).* FROM (SELECT oao.append_product_event($1,$2,$3,$4,$5,$6,$7,$8) AS event) q",
      [
        input.organizationId,
        input.projectId,
        input.id,
        input.aggregateType,
        input.aggregateId,
        input.kind,
        input.publicPayload,
        input.occurredAt,
      ],
    );
    const row = result.rows[0] as EventRow;
    return {
      ...input,
      aggregateSequence: BigInt(row.aggregate_sequence),
      projectPosition: BigInt(row.project_position),
    };
  }
}

const PRODUCT_EVENT_CHANNEL = "oao_product_events";

function projectWakeKey(
  organizationId: OrganizationId,
  projectId: ProjectId,
): string {
  // Must match the payload written by oao.append_product_event.
  return `${organizationId}/${projectId}`;
}

export interface PostgresWakeNotifierOptions {
  /**
   * The notification channel. Defaults to the product-event channel, whose
   * payload names the project; scoped subscribers only wake for their project.
   */
  readonly channel?: string;
  /** Creates the dedicated LISTEN connection. Defaults to the pool's connection settings. */
  readonly createListenerClient?: () => pg.Client;
  /** First delay before reconnecting a failed listener. Doubles up to the maximum. */
  readonly reconnectDelayMs?: number;
  readonly maxReconnectDelayMs?: number;
  /** How long the listener stays connected after its last subscriber leaves. */
  readonly idleReleaseMs?: number;
  /** Receives listener connection failures. Subscribers fall back to polling meanwhile. */
  readonly onListenerError?: (error: unknown) => void;
}

interface WakeSubscriber {
  readonly onWake: () => void;
  readonly projectKey: string | undefined;
}

/**
 * Fans PostgreSQL product-event notifications out to every in-process subscriber over one
 * dedicated LISTEN connection. The connection lives outside the query pool, so long-lived
 * SSE streams never pin pool clients, and a lost connection degrades to polling and
 * reconnects with backoff instead of surfacing an unhandled client error.
 */
export class PostgresWakeNotifier implements WakeOnlyNotifier {
  readonly #pool: PgPool;
  readonly #channel: string;
  readonly #createListenerClient: () => pg.Client;
  readonly #reconnectDelayMs: number;
  readonly #maxReconnectDelayMs: number;
  readonly #idleReleaseMs: number;
  readonly #onListenerError: (error: unknown) => void;
  readonly #subscribers = new Set<WakeSubscriber>();
  readonly #retiredClients = new WeakSet<pg.Client>();
  #listener: pg.Client | undefined;
  #starting: Promise<void> | undefined;
  #reconnectTimer: NodeJS.Timeout | undefined;
  #idleTimer: NodeJS.Timeout | undefined;
  #failedAttempts = 0;
  #closed = false;

  constructor(pool: PgPool, options: PostgresWakeNotifierOptions = {}) {
    this.#pool = pool;
    this.#channel = options.channel ?? PRODUCT_EVENT_CHANNEL;
    if (!/^[a-z_][a-z0-9_]{0,62}$/u.test(this.#channel))
      throw new Error(
        "Wake notification channel must be a lowercase identifier",
      );
    this.#createListenerClient =
      options.createListenerClient ??
      (() =>
        new pg.Client({
          ...pool.options,
          // pg-pool stores the password as a non-enumerable property.
          password: pool.options.password,
          // Bound connection attempts so a hung connect cannot stall reconnects or shutdown.
          connectionTimeoutMillis: 10_000,
          // An idle LISTEN connection carries no traffic; keepalives detect silent drops.
          keepAlive: true,
        }));
    this.#reconnectDelayMs = options.reconnectDelayMs ?? 1_000;
    this.#maxReconnectDelayMs = options.maxReconnectDelayMs ?? 30_000;
    this.#idleReleaseMs = options.idleReleaseMs ?? 30_000;
    this.#onListenerError = options.onListenerError ?? (() => undefined);
  }

  async notifyProject(
    organizationId: OrganizationId,
    projectId: ProjectId,
  ): Promise<void> {
    await this.#pool.query("SELECT pg_notify($1, $2)", [
      this.#channel,
      projectWakeKey(organizationId, projectId),
    ]);
  }

  subscribe(
    onWake: () => void,
    scope?: WakeSubscriptionScope,
  ): Promise<() => Promise<void>> {
    if (this.#closed) return Promise.resolve(() => Promise.resolve());
    const subscriber: WakeSubscriber = {
      onWake,
      projectKey: scope
        ? projectWakeKey(scope.organizationId, scope.projectId)
        : undefined,
    };
    this.#subscribers.add(subscriber);
    this.#cancelIdleRelease();
    this.#ensureListening();
    let active = true;
    return Promise.resolve(() => {
      if (active) {
        active = false;
        this.#subscribers.delete(subscriber);
        if (this.#subscribers.size === 0) this.#scheduleIdleRelease();
      }
      return Promise.resolve();
    });
  }

  /** Releases the listener connection. Later subscriptions receive no wakes. */
  async close(): Promise<void> {
    this.#closed = true;
    this.#subscribers.clear();
    this.#cancelIdleRelease();
    clearTimeout(this.#reconnectTimer);
    this.#reconnectTimer = undefined;
    await this.#starting;
    if (this.#listener) await this.#retire(this.#listener);
  }

  #ensureListening(): void {
    if (
      this.#closed ||
      this.#listener ||
      this.#starting ||
      this.#reconnectTimer
    )
      return;
    this.#starting = this.#startListening().finally(() => {
      this.#starting = undefined;
      // A connection lost mid-startup schedules its retry at once, and that
      // retry is skipped if startup is still pending when it fires. Retry again
      // once startup settles without a listener.
      if (!this.#listener) this.#scheduleReconnect();
    });
  }

  async #startListening(): Promise<void> {
    let client: pg.Client;
    try {
      client = this.#createListenerClient();
    } catch (error) {
      this.#onListenerError(error);
      this.#scheduleReconnect();
      return;
    }
    // This handler stays attached after retirement so late socket errors are absorbed.
    const lost = (error?: unknown): void => {
      this.#handleListenerLoss(client, error);
    };
    client.on("error", lost);
    client.on("end", () => lost());
    client.on("notification", (message) => {
      if (message.channel === this.#channel) this.#dispatch(message.payload);
    });
    try {
      await client.connect();
      await client.query(`LISTEN ${this.#channel}`);
    } catch (error) {
      lost(error);
      return;
    }
    if (this.#retiredClients.has(client)) return;
    if (this.#closed) {
      await this.#retire(client);
      return;
    }
    const recovered = this.#failedAttempts > 0;
    this.#failedAttempts = 0;
    this.#listener = client;
    // Notifications committed while no listener was connected were never delivered.
    if (recovered) this.#wakeAll();
    if (this.#subscribers.size === 0) this.#scheduleIdleRelease();
  }

  #handleListenerLoss(client: pg.Client, error?: unknown): void {
    if (this.#retiredClients.has(client)) return;
    this.#retiredClients.add(client);
    if (this.#listener === client) this.#listener = undefined;
    this.#onListenerError(
      error ?? new Error("PostgreSQL wake listener connection ended"),
    );
    void client.end().catch(() => undefined);
    // Re-read committed events now instead of waiting for the next poll.
    this.#wakeAll();
    this.#scheduleReconnect();
  }

  async #retire(client: pg.Client): Promise<void> {
    if (this.#retiredClients.has(client)) return;
    this.#retiredClients.add(client);
    if (this.#listener === client) this.#listener = undefined;
    await client.end().catch(() => undefined);
  }

  #scheduleReconnect(): void {
    if (this.#closed || this.#reconnectTimer || this.#subscribers.size === 0)
      return;
    const delay = Math.min(
      this.#reconnectDelayMs * 2 ** this.#failedAttempts,
      this.#maxReconnectDelayMs,
    );
    this.#failedAttempts += 1;
    this.#reconnectTimer = setTimeout(() => {
      this.#reconnectTimer = undefined;
      if (this.#subscribers.size > 0) this.#ensureListening();
    }, delay);
    this.#reconnectTimer.unref();
  }

  #scheduleIdleRelease(): void {
    this.#cancelIdleRelease();
    this.#idleTimer = setTimeout(() => {
      this.#idleTimer = undefined;
      if (this.#subscribers.size > 0) return;
      clearTimeout(this.#reconnectTimer);
      this.#reconnectTimer = undefined;
      if (this.#listener) void this.#retire(this.#listener);
    }, this.#idleReleaseMs);
    this.#idleTimer.unref();
  }

  #cancelIdleRelease(): void {
    clearTimeout(this.#idleTimer);
    this.#idleTimer = undefined;
  }

  #dispatch(payload: string | undefined): void {
    for (const subscriber of [...this.#subscribers]) {
      if (
        subscriber.projectKey === undefined ||
        !payload ||
        payload === subscriber.projectKey
      )
        wakeSubscriber(subscriber);
    }
  }

  #wakeAll(): void {
    for (const subscriber of [...this.#subscribers]) wakeSubscriber(subscriber);
  }
}

function wakeSubscriber(subscriber: WakeSubscriber): void {
  try {
    subscriber.onWake();
  } catch {
    // A wake is only a hint; one failing subscriber must not starve the others.
  }
}

export {
  DEFAULT_APPROVAL_TTL_MS,
  approvalAwareDeadline,
  lockApprovalDeadlines,
  readApprovalAwareDeadline,
  scheduleApprovalDeadline,
} from "./approval-deadline.js";

export {
  findModelPresetPrice,
  findRunModelPresetPrice,
} from "./model-preset-prices.js";

export {
  abortableDelay,
  createProjectWakeWaiter,
  sleepingProjectWakeWatch,
  type ProjectWakeWaiter,
  type ProjectWakeWaiterOptions,
  type ProjectWakeWatch,
} from "./project-wakes.js";

export { isTransientDatabaseError } from "./transient-errors.js";
export * from "./file-references.js";

/** Callers starting a new completion must also exclude archived presets. */
export const PROJECT_MODEL_PRESET_SQL = `SELECT p.preset_key,p.model,p.routing,p.settings,p.provider_id,
                    c.provider_type,c.encrypted_api_key,c.encryption_nonce,
                    c.encryption_tag,c.encryption_key_version,
                    (c.archived_at IS NOT NULL) AS provider_removed,
                    l.id AS limits_id,l.context_window,l.max_output_tokens,
                    l.prompt_cache_ttl,l.created_at AS limits_created_at
             FROM oao.project_model_presets p
             JOIN oao.project_model_providers c
               ON c.organization_id=p.organization_id
              AND c.id=p.provider_id
             LEFT JOIN LATERAL (
               SELECT latest.id,latest.context_window,latest.max_output_tokens,
                      latest.prompt_cache_ttl,latest.created_at
                 FROM oao.model_preset_limits latest
                WHERE latest.organization_id=p.organization_id
                  AND latest.project_id=p.project_id
                  AND latest.preset_id=p.id
                ORDER BY latest.created_at DESC,latest.id DESC LIMIT 1
             ) l ON true
             WHERE p.organization_id=$1 AND p.project_id=$2 AND p.preset_key=$3`;
