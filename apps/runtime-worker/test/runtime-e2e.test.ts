import assert from "node:assert/strict";
import { fork, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { inspect } from "node:util";
import test from "node:test";
import {
  createPool,
  withTenantTransaction,
  type PgPool,
  type PgClient,
} from "@oao/db-postgres";
import type {
  OrganizationId,
  PrincipalId,
  ProjectId,
  RunId,
  ThreadId,
  ToolCallId,
} from "@oao/domain";
import {
  fauxAssistantMessage,
  fauxToolCall,
  type FauxResponseStep,
} from "@oao/models-openrouter";
import { PostgresWakeQueue, type RuntimeWakeJob } from "@oao/queue-postgres";
import {
  reserveRunModelTurn,
  runtimeTesting,
  type PlatformToolHandler,
} from "@oao/runtime-flue";
import { ProviderCredentialCipher } from "@oao/provider-credentials";
import { retainedArchive } from "@oao/testkit";
import type { S3ObjectBody, S3ObjectClient } from "@oao/artifact-s3";
import { FakeSandboxProvider, type SandboxHandle } from "@oao/sandbox-daytona";
import { startRuntimeWorker, type RuntimeWorkerHandle } from "../src/main.js";
import {
  runIsolatedScenario,
  withScenarioCleanup,
} from "./support/isolated-scenario.js";

const databaseUrl = process.env.DATABASE_URL;
const testAdminDatabaseUrl =
  process.env.OAO_TEST_ADMIN_DATABASE_URL ?? databaseUrl;

// Flue 2.3.1 renews ownership for 30s and scans expired leases every 15s.
// Its scan also checks elapsed time: a timer tick just before that gate can
// defer reconciliation to the following tick. Allow two scan intervals plus
// child startup/completion grace; lease expiry alone is not a recovery SLA.
const recoveryBudgetMs = 30_000 + 2 * 15_000 + 5_000;

async function startRuntimeChild(url: string): Promise<ChildProcess> {
  const child = fork(
    fileURLToPath(new URL("./runtime-child.ts", import.meta.url)),
    [],
    {
      execArgv: ["--import", "tsx"],
      env: { ...process.env, DATABASE_URL: url },
      stdio: ["ignore", "inherit", "inherit", "ipc"],
    },
  );
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error("Runtime child did not become ready")),
      10_000,
    );
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`Runtime child exited before ready (${code})`));
    });
    child.on("message", (message) => {
      if (
        message &&
        typeof message === "object" &&
        "type" in message &&
        message.type === "ready"
      ) {
        clearTimeout(timer);
        resolve();
      }
    });
  });
  return child;
}

async function stopRuntimeChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill("SIGTERM");
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("Runtime child did not stop"));
    }, 10_000);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

function uuid(label: string): string {
  const bytes = createHash("sha256").update(label).digest().subarray(0, 16);
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

const tenant = {
  organizationId: uuid("runtime-e2e-org") as OrganizationId,
  projectId: uuid("runtime-e2e-project") as ProjectId,
};
const human = uuid("runtime-e2e-human") as PrincipalId;
const service = "00000000-0000-4000-8000-000000000099" as PrincipalId;

const objectSchema = (properties: Record<string, Record<string, unknown>>) => ({
  type: "object" as const,
  properties,
  required: Object.keys(properties).sort(),
  additionalProperties: false as const,
});

const modelRetryCalls = new Map<string, number>();
const fakeResponse: FauxResponseStep = (context, options) => {
  const transcript = JSON.stringify(context.messages);
  if (transcript.includes("stream-admission-regression"))
    return fauxAssistantMessage("stream fragment ".repeat(150));
  for (const marker of [
    "model-timeout-recover",
    "model-timeout-exhaust",
    "model-auth-failure",
  ]) {
    if (!transcript.includes(marker)) continue;
    if (
      marker === "model-timeout-recover" &&
      !context.messages.some((message) => message.role === "toolResult")
    )
      return fauxAssistantMessage(
        [fauxToolCall("platform.retry_marker", { query: marker })],
        { stopReason: "toolUse" },
      );
    const calls = (modelRetryCalls.get(marker) ?? 0) + 1;
    modelRetryCalls.set(marker, calls);
    if (marker === "model-auth-failure")
      return fauxAssistantMessage("", {
        stopReason: "error",
        errorMessage: "401 Unauthorized",
      });
    if (marker === "model-timeout-recover" && calls === 4)
      return fauxAssistantMessage("timeout-recovered");
    return new Promise((resolve) => {
      const finish = () =>
        resolve(
          fauxAssistantMessage("late response", { stopReason: "aborted" }),
        );
      if (options?.signal?.aborted) finish();
      else options?.signal?.addEventListener("abort", finish, { once: true });
    });
  }
  if (transcript.includes("harness-sequence exact")) {
    if (transcript.includes("Execute the Harness Operation")) {
      if (!transcript.includes("SKILL-ACTIVATED-TOKEN"))
        return fauxAssistantMessage(
          [fauxToolCall("activate_skill", { name: "shipment-extraction" })],
          { stopReason: "toolUse" },
        );
      if (!transcript.includes("shipment_reference=SHP-4815"))
        return fauxAssistantMessage(
          [fauxToolCall("read", { path: "shipment.txt" })],
          { stopReason: "toolUse" },
        );
      if (!transcript.includes("sandbox-multi-turn-ok"))
        return fauxAssistantMessage(
          [fauxToolCall("bash", { command: "printf sandbox-multi-turn-ok" })],
          { stopReason: "toolUse" },
        );
      return fauxAssistantMessage(
        [
          fauxToolCall("finish", {
            shipmentReference: "SHP-4815",
            skillActivated: true,
            sequentialToolTurns: 3,
          }),
        ],
        { stopReason: "toolUse" },
      );
    }
    if (!transcript.includes("shipment_reference=SHP-4815"))
      return fauxAssistantMessage(
        [
          fauxToolCall("write", {
            path: "shipment.txt",
            content: "shipment_reference=SHP-4815",
          }),
        ],
        { stopReason: "toolUse" },
      );
    if (!transcript.includes('"shipmentReference":"SHP-4815"'))
      return fauxAssistantMessage(
        [
          fauxToolCall("extract_shipment", {
            task: "harness-sequence exact: read shipment.txt using the shipment-extraction Skill and verify it with a second sandbox tool turn.",
          }),
        ],
        { stopReason: "toolUse" },
      );
    return fauxAssistantMessage("harness-sequence:completed");
  }
  if (transcript.includes("turn-two: recall alpha")) {
    if (!transcript.includes("memory:alpha"))
      throw new Error("Second run did not receive first-turn history");
    return fauxAssistantMessage("continuity:alpha");
  }
  if (transcript.includes("turn-one: alpha"))
    return fauxAssistantMessage("memory:alpha");
  if (transcript.includes("daytona exact"))
    return fauxAssistantMessage("daytona:ok");
  if (transcript.includes("content-filter exact"))
    return fauxAssistantMessage("filtered partial response", {
      stopReason: "error",
      errorMessage: "Provider finish_reason: content_filter",
    });

  const toolResult = context.messages.some(
    (message) => message.role === "toolResult",
  );
  for (const [marker, prompt] of [
    ["approval-parent exact", "approval-middle exact"],
    ["approval-middle exact", "approval-24h exact"],
  ] as const) {
    if (!transcript.includes(marker)) continue;
    return toolResult
      ? fauxAssistantMessage(`finished:${marker}`)
      : fauxAssistantMessage(
          [fauxToolCall("delegate_agent", { agent: "reviewer", prompt })],
          { stopReason: "toolUse" },
        );
  }
  const scenarios = [
    ["caller-tool exact", "caller.lookup"],
    ["approval-deny exact", "caller.approved"],
    ["approval-24h exact", "caller.approved"],
    ["approval-expire exact", "caller.approved"],
    ["platform-tool exact", "platform.echo"],
    ["deadline exact", "caller.lookup"],
    ["corruption exact", "caller.lookup"],
  ] as const;
  for (const [marker, tool] of scenarios) {
    if (!transcript.includes(marker)) continue;
    if (!toolResult)
      return fauxAssistantMessage(
        [
          // The model explains the gated change in the same turn.
          ...(marker === "approval-deny exact"
            ? [{ type: "text" as const, text: "explained:approval-deny" }]
            : []),
          fauxToolCall(tool, { query: marker }),
        ],
        { stopReason: "toolUse" },
      );
    return fauxAssistantMessage(`finished:${marker}`);
  }
  throw new Error(`Unexpected fake-model context: ${transcript}`);
};

const fakeResponses = Array.from({ length: 64 }, () => fakeResponse);

interface Fixture {
  readonly runId: RunId;
  readonly threadId: ThreadId;
  readonly sessionId: string;
  readonly versionId: string;
  readonly input: string;
}

async function seedBase(pool: PgPool): Promise<void> {
  await pool.query(
    "INSERT INTO oao.organizations (id,slug,name) VALUES ($1,'runtime-e2e','Runtime E2E')",
    [tenant.organizationId],
  );
  await pool.query(
    "INSERT INTO oao.projects (organization_id,id,slug,name) VALUES ($1,$2,'runtime','Runtime')",
    [tenant.organizationId, tenant.projectId],
  );
  await pool.query(
    `INSERT INTO oao.principals (organization_id,project_id,id,kind,subject,scopes)
     VALUES ($1,$2,$3,'human','runtime-e2e-human',ARRAY['*']),
            ($1,$2,$4,'service','runtime-e2e-service',ARRAY['*'])`,
    [tenant.organizationId, tenant.projectId, human, service],
  );
}

function stableJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  return `{${Object.entries(value as Record<string, unknown>)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, nested]) => `${JSON.stringify(key)}:${stableJson(nested)}`)
    .join(",")}}`;
}

async function seedHarnessSkill(pool: PgPool, label: string): Promise<string> {
  const skillId = uuid(`${label}:skill`);
  const versionId = uuid(`${label}:skill-version`);
  const instructions =
    "SKILL-ACTIVATED-TOKEN: read the shipment fixture from the shared sandbox and verify it with another sandbox tool before returning the result.";
  const canonical = {
    schemaVersion: 1,
    name: "shipment-extraction",
    description: "Extract shipment references from materialized documents.",
    instructions,
    metadata: {},
    files: [],
  };
  const contentHash = createHash("sha256")
    .update(stableJson(canonical))
    .digest();
  await pool.query(
    `INSERT INTO oao.skills (
       organization_id,project_id,id,skill_key,display_name,created_by_principal_id
     ) VALUES ($1,$2,$3,'shipment-extraction','Shipment extraction',$4)`,
    [tenant.organizationId, tenant.projectId, skillId, human],
  );
  await pool.query(
    `INSERT INTO oao.skill_versions (
       organization_id,project_id,id,skill_id,version,skill_name,description,
       instructions,metadata,content_hash,total_bytes,created_by_principal_id
     ) VALUES ($1,$2,$3,$4,1,'shipment-extraction',$5,$6,'{}'::jsonb,$7,$8,$9)`,
    [
      tenant.organizationId,
      tenant.projectId,
      versionId,
      skillId,
      canonical.description,
      instructions,
      contentHash,
      Buffer.byteLength(instructions),
      human,
    ],
  );
  await pool.query(
    `INSERT INTO oao.skill_version_lifecycle (
       organization_id,project_id,skill_version_id,status,updated_by_principal_id
     ) VALUES ($1,$2,$3,'active',$4)`,
    [tenant.organizationId, tenant.projectId, versionId, human],
  );
  await pool.query(
    `UPDATE oao.skills SET latest_version_id=$4
      WHERE organization_id=$1 AND project_id=$2 AND id=$3`,
    [tenant.organizationId, tenant.projectId, skillId, versionId],
  );
  return versionId;
}

async function seedFixture(
  pool: PgPool,
  label: string,
  input: string,
  tools: readonly Record<string, unknown>[],
  options: {
    readonly existing?: Fixture;
    readonly maxTurns?: number;
    readonly timeoutMs?: number;
    readonly sandboxEnabled?: boolean;
    readonly retentionMinutes?: number;
    readonly sandboxProvider?: string;
    readonly harnessOperations?: readonly Record<string, unknown>[];
    readonly skillVersionIds?: readonly string[];
    readonly delegates?: readonly Record<string, unknown>[];
  } = {},
): Promise<Fixture> {
  const runId = uuid(`${label}:run`) as RunId;
  const existing = options.existing;
  const threadId = existing?.threadId ?? (uuid(`${label}:thread`) as ThreadId);
  const sessionId = existing?.sessionId ?? uuid(`${label}:session`);
  const versionId = existing?.versionId ?? uuid(`${label}:version`);
  if (!existing) {
    const agentId = uuid(`${label}:agent`);
    const config = {
      systemPrompt: "Execute the deterministic scenario.",
      modelPreset: "local-default",
      tools,
      harnessOperations: options.harnessOperations ?? [],
      skillVersionIds: options.skillVersionIds ?? [],
      delegates: options.delegates ?? [],
      sandbox: {
        enabled: options.sandboxEnabled ?? false,
        retentionMinutes: options.retentionMinutes,
        provider: options.sandboxProvider ?? "test-daytona",
        ...((options.sandboxEnabled ?? false)
          ? { snapshotId: uuid(`${label}:snapshot`) }
          : {}),
        network: "none",
        capabilities: ["filesystem_read", "filesystem_write", "shell"],
      },
      limits: {
        maxTurns: options.maxTurns ?? 32,
        timeoutMs: options.timeoutMs ?? 20_000,
      },
    };
    const encoded = JSON.stringify(config);
    await pool.query(
      `INSERT INTO oao.agent_definitions (organization_id,project_id,id,agent_key,name)
       VALUES ($1,$2,$3,$4,$5)`,
      [tenant.organizationId, tenant.projectId, agentId, label, label],
    );
    await pool.query(
      `INSERT INTO oao.agent_versions (
         organization_id,project_id,id,agent_definition_id,version,config,content_hash,
         created_by_principal_id
       ) VALUES ($1,$2,$3,$4,1,$5,$6,$7)`,
      [
        tenant.organizationId,
        tenant.projectId,
        versionId,
        agentId,
        config,
        createHash("sha256").update(encoded).digest(),
        human,
      ],
    );
    for (const skillVersionId of options.skillVersionIds ?? [])
      await pool.query(
        `INSERT INTO oao.agent_version_skill_bindings (
           organization_id,project_id,agent_version_id,skill_version_id,skill_name
         )
         SELECT $1,$2,$3,id,skill_name FROM oao.skill_versions
          WHERE organization_id=$1 AND project_id=$2 AND id=$4`,
        [tenant.organizationId, tenant.projectId, versionId, skillVersionId],
      );
    await pool.query(
      "INSERT INTO oao.threads (organization_id,project_id,id,title) VALUES ($1,$2,$3,$4)",
      [tenant.organizationId, tenant.projectId, threadId, label],
    );
    await pool.query(
      `INSERT INTO oao.sessions (organization_id,project_id,id,thread_id,agent_version_id)
       VALUES ($1,$2,$3,$4,$5)`,
      [tenant.organizationId, tenant.projectId, sessionId, threadId, versionId],
    );
    for (const skillVersionId of options.skillVersionIds ?? [])
      await pool.query(
        `INSERT INTO oao.session_skill_bindings (
           organization_id,project_id,session_id,agent_version_id,
           skill_version_id,skill_name
         )
         SELECT $1,$2,$3,$4,id,skill_name FROM oao.skill_versions
          WHERE organization_id=$1 AND project_id=$2 AND id=$5`,
        [
          tenant.organizationId,
          tenant.projectId,
          sessionId,
          versionId,
          skillVersionId,
        ],
      );
  }
  await pool.query(
    `INSERT INTO oao.runs (
       organization_id,project_id,id,thread_id,session_id,agent_version_id,
       created_by_principal_id,idempotency_key,input_public
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [
      tenant.organizationId,
      tenant.projectId,
      runId,
      threadId,
      sessionId,
      versionId,
      human,
      `e2e:${label}`,
      { message: input },
    ],
  );
  await pool.query(
    `INSERT INTO oao.messages (
       organization_id,project_id,id,thread_id,run_id,role,redacted_content
     ) VALUES ($1,$2,$3,$4,$5,'user',$6)`,
    [
      tenant.organizationId,
      tenant.projectId,
      uuid(`${label}:api-user-message`),
      threadId,
      runId,
      input,
    ],
  );
  await pool.query(
    "SELECT oao.append_product_event($1,$2,$3,'run',$4,'message.created',$5,clock_timestamp())",
    [
      tenant.organizationId,
      tenant.projectId,
      uuid(`${label}:api-user-event`),
      runId,
      { role: "user" },
    ],
  );
  return { runId, threadId, sessionId, versionId, input };
}

async function enqueue(
  worker: RuntimeWorkerHandle,
  fixture: Fixture,
): Promise<void> {
  await worker.orchestrator.handleWake({
    ...tenant,
    id: uuid(`wake:${fixture.runId}`),
    runId: fixture.runId,
    dispatchKey: `admit:${fixture.runId}`,
    kind: "admit",
    payload: { reason: "integration_test" },
    attempts: 1,
    fence: 1n,
  });
}

async function waitFor(
  pool: PgPool,
  query: string,
  values: readonly unknown[],
  predicate: (rows: readonly Record<string, unknown>[]) => boolean,
  timeoutMs = 20_000,
): Promise<readonly Record<string, unknown>[]> {
  const deadline = Date.now() + timeoutMs;
  let lastRows: readonly Record<string, unknown>[];
  for (;;) {
    const result = await pool.query<Record<string, unknown>>(query, [
      ...values,
    ]);
    lastRows = result.rows;
    if (predicate(result.rows)) return result.rows;
    if (Date.now() >= deadline)
      throw new Error(
        `Timed out waiting for: ${query}; last rows: ${JSON.stringify(lastRows)}`,
      );
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

async function waitRun(
  pool: PgPool,
  runId: RunId,
  state: string,
  timeoutMs = 20_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const result = await pool.query<{ state: string }>(
      "SELECT state FROM oao.runs WHERE organization_id=$1 AND project_id=$2 AND id=$3",
      [tenant.organizationId, tenant.projectId, runId],
    );
    const actual = result.rows[0]?.state;
    if (actual === state) return;
    if (
      actual &&
      ["completed", "failed", "cancelled", "timed_out"].includes(actual)
    ) {
      const diagnostic = await pool.query(
        `SELECT r.input_public,
          (SELECT jsonb_build_object('status',submission.status,'error',to_jsonb(submission)->'error','settlement',submission.settlement_record)
           FROM oao.runtime_dispatches dispatch
           JOIN public.flue_agent_submissions submission ON submission.submission_id=dispatch.flue_submission_id
           WHERE dispatch.organization_id=r.organization_id AND dispatch.project_id=r.project_id AND dispatch.run_id=r.id) AS flue_settlement,
          (SELECT call.stage FROM oao.tool_calls call
            WHERE call.organization_id=r.organization_id
              AND call.project_id=r.project_id AND call.run_id=r.id
            ORDER BY call.created_at DESC LIMIT 1) AS tool_stage,
          (SELECT approval.status FROM oao.approvals approval
            WHERE approval.organization_id=r.organization_id
              AND approval.project_id=r.project_id AND approval.run_id=r.id
            ORDER BY approval.created_at DESC LIMIT 1) AS approval_status,
          (SELECT entry.safe_detail FROM oao.timeline_entries entry
            WHERE entry.organization_id=r.organization_id
              AND entry.project_id=r.project_id AND entry.run_id=r.id
            ORDER BY entry.entry_sequence DESC LIMIT 1) AS timeline_detail,
          (SELECT jsonb_build_object(
             'kind',event.event_kind,'payload',event.public_payload
           ) FROM oao.product_events event
            WHERE event.organization_id=r.organization_id
              AND event.project_id=r.project_id AND event.aggregate_id=r.id
            ORDER BY event.project_position DESC LIMIT 1) AS latest_event
         FROM oao.runs r
        WHERE r.organization_id=$1 AND r.project_id=$2 AND r.id=$3`,
        [tenant.organizationId, tenant.projectId, runId],
      );
      throw new Error(
        `Run reached ${actual} while waiting for ${state}: ${JSON.stringify(diagnostic.rows[0])}`,
      );
    }
    if (Date.now() >= deadline)
      throw new Error(`Timed out waiting for run ${runId} to reach ${state}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

const callerTool = {
  name: "caller.lookup",
  description: "Look up a public value",
  owner: "caller",
  approval: "never",
  inputSchema: objectSchema({ query: { type: "string" } }),
  outputSchema: objectSchema({ found: { type: "boolean" } }),
};
const approvedTool = {
  ...callerTool,
  name: "caller.approved",
  approval: "always",
};
const platformTool = {
  ...callerTool,
  name: "platform.echo",
  owner: "platform",
};

async function runRuntimeScenario() {
  assert.ok(databaseUrl);
  assert.ok(testAdminDatabaseUrl);
  const admin = createPool(testAdminDatabaseUrl);
  let worker: RuntimeWorkerHandle | undefined;
  let runtimeChild: ChildProcess | undefined;
  let platformEffects = 0;
  let retryToolEffects = 0;
  let releasePlatform: (() => void) | undefined;
  const platformTools = new Map<string, PlatformToolHandler>([
    [
      "platform.retry_marker",
      async () => {
        retryToolEffects++;
        return { found: true };
      },
    ],
    [
      "platform.echo",
      async () => {
        platformEffects += 1;
        await new Promise<void>((resolve) => {
          releasePlatform = resolve;
        });
        return { echoed: true };
      },
    ],
  ]);
  const start = () =>
    startRuntimeWorker({
      databaseUrl,
      listen: false,
      env: {
        ...process.env,
        OAO_RUNTIME_SERVICE_PRINCIPAL_ID: service,
      },
      fakeResponses,
      fakeModelCallTimeoutMs: 100,
      platformTools,
    });
  await withScenarioCleanup(async () => {
    worker = await start();
    await seedBase(admin);

    const streamed = await seedFixture(
      admin,
      "stream-admission",
      "stream-admission-regression",
      [],
    );
    let admissionLocks = 0;
    let observedDeltas = 0;
    const wrappedClients = new WeakSet<object>();
    const countAdmissions = (client: PgClient) => {
      if (wrappedClients.has(client)) return;
      wrappedClients.add(client);
      const query = client.query;
      client.query = function (...args: unknown[]) {
        if (
          typeof args[0] === "string" &&
          args[0].includes("FOR UPDATE OF r") &&
          Array.isArray(args[1]) &&
          args[1][2] === streamed.runId
        )
          admissionLocks++;
        return Reflect.apply(query, client, args);
      } as typeof client.query;
    };
    worker.pool.on("acquire", countAdmissions);
    const stopObserving = runtimeTesting.observe((event) => {
      if (event.type === "text_delta") observedDeltas++;
    });
    try {
      await enqueue(worker, streamed);
      await waitRun(admin, streamed.runId, "completed");
      assert.ok(
        observedDeltas > 25,
        "exercise the actual Flue stream interception path",
      );
      assert.equal(
        admissionLocks,
        1,
        "stream chunks must not repeat durable admission",
      );
    } finally {
      stopObserving();
      worker.pool.off("acquire", countAdmissions);
    }

    for (const marker of [
      "model-timeout-recover",
      "model-timeout-exhaust",
      "model-auth-failure",
    ]) {
      const fixture = await seedFixture(
        admin,
        marker,
        marker,
        marker === "model-timeout-recover"
          ? [{ ...platformTool, name: "platform.retry_marker" }]
          : [],
      );
      await enqueue(worker, fixture);
      await waitRun(
        admin,
        fixture.runId,
        marker === "model-timeout-recover" ? "completed" : "failed",
      );
      assert.equal(
        modelRetryCalls.get(marker),
        marker === "model-auth-failure" ? 1 : 4,
      );
      const reservedTurns = await admin.query<{ count: string }>(
        "SELECT count(*)::text AS count FROM oao.run_model_turns WHERE organization_id=$1 AND project_id=$2 AND run_id=$3",
        [tenant.organizationId, tenant.projectId, fixture.runId],
      );
      assert.equal(
        Number(reservedTurns.rows[0]?.count),
        marker === "model-timeout-recover"
          ? 5
          : marker === "model-auth-failure"
            ? 1
            : 4,
        "each provider retry consumes a distinct durable model-turn reservation",
      );
      // Settlement and observation projection run independently. Wait for the
      // recorded start events before asserting the complete per-attempt payload.
      await waitFor(
        admin,
        "SELECT count(*)::int AS count FROM oao.product_events WHERE organization_id=$1 AND project_id=$2 AND aggregate_id=$3 AND event_kind='model.invocation_started'",
        [tenant.organizationId, tenant.projectId, fixture.runId],
        (rows) =>
          Number(rows[0]?.count) >= Number(reservedTurns.rows[0]?.count),
      );
      const events = await admin.query<{
        event_kind: string;
        public_payload: Record<string, unknown>;
      }>(
        "SELECT event_kind,public_payload FROM oao.product_events WHERE organization_id=$1 AND project_id=$2 AND aggregate_id=$3 AND event_kind IN ('model.invocation_started','model.retry_scheduled') ORDER BY aggregate_sequence",
        [tenant.organizationId, tenant.projectId, fixture.runId],
      );
      const retries = events.rows.filter(
        (event) => event.event_kind === "model.retry_scheduled",
      );
      assert.deepEqual(
        retries.map((event) => event.public_payload.retry),
        marker === "model-auth-failure" ? [] : [1, 2, 3],
      );
      const starts = events.rows.filter(
        (event) => event.event_kind === "model.invocation_started",
      );
      assert.equal(starts.length, Number(reservedTurns.rows[0]?.count));
      assert.equal(
        new Set(starts.map((event) => event.public_payload.turnId)).size,
        starts.length,
      );
      for (const event of starts) {
        assert.equal(event.public_payload.timeoutMs, 300_000);
        assert.equal(typeof event.public_payload.model, "string");
        assert.equal(typeof event.public_payload.provider, "string");
      }
    }
    assert.equal(
      retryToolEffects,
      1,
      "completed tool must not be replayed by model retries",
    );

    // Two versions share the fake provider but reserve isolated durable budgets.
    const low = await seedFixture(admin, "budget-low", "budget", [], {
      maxTurns: 1,
    });
    const high = await seedFixture(admin, "budget-high", "budget", [], {
      maxTurns: 128,
    });
    const reserve = (runId: RunId, turnId: string) =>
      reserveRunModelTurn(admin, { ...tenant, runId, turnId });
    const concurrent = await Promise.allSettled([
      reserve(low.runId, "one"),
      reserve(low.runId, "two"),
    ]);
    assert.equal(
      concurrent.filter((result) => result.status === "fulfilled").length,
      1,
    );
    const winner = concurrent[0]?.status === "fulfilled" ? "one" : "two";
    await reserve(low.runId, winner); // Replayed reservation consumes no extra turn.
    await assert.rejects(
      reserve(low.runId, "three"),
      /Model turn limit exceeded \(1\)/,
    );
    for (let index = 0; index < 128; index += 1)
      await reserve(high.runId, `turn-${index}`);
    await assert.rejects(
      reserve(high.runId, "overflow"),
      /Model turn limit exceeded \(128\)/,
    );
    // The worker must stop before invoking the provider and publish the safe error.
    await enqueue(worker, low);
    await waitRun(admin, low.runId, "failed");
    const budgetError = await admin.query<{
      public_payload: { errorCode?: string };
    }>(
      "SELECT public_payload FROM oao.product_events WHERE aggregate_id=$1 AND event_kind='model.invocation_failed'",
      [low.runId],
    );
    assert.equal(
      budgetError.rows[0]?.public_payload.errorCode,
      "model_turn_limit_exceeded",
    );

    const first = await seedFixture(
      admin,
      "continuity-one",
      "turn-one: alpha",
      [],
    );
    await enqueue(worker, first);
    await waitRun(admin, first.runId, "completed");
    const second = await seedFixture(
      admin,
      "continuity-two",
      "turn-two: recall alpha",
      [],
      { existing: first },
    );
    await enqueue(worker, second);
    await waitRun(admin, second.runId, "completed");

    const continuity = await admin.query<{
      flue_conversation_id: string;
      flue_instance_uid: string;
    }>(
      `SELECT flue_conversation_id,flue_instance_uid FROM oao.runtime_dispatches
         WHERE organization_id=$1 AND project_id=$2 AND thread_id=$3 ORDER BY created_at`,
      [tenant.organizationId, tenant.projectId, first.threadId],
    );
    assert.equal(continuity.rowCount, 2);
    assert.equal(
      continuity.rows[0]?.flue_conversation_id,
      continuity.rows[1]?.flue_conversation_id,
    );
    assert.equal(
      continuity.rows[0]?.flue_instance_uid,
      continuity.rows[1]?.flue_instance_uid,
    );
    for (const fixture of [first, second]) {
      const messages = await admin.query<{
        role: string;
        redacted_content: string;
      }>(
        `SELECT role,redacted_content FROM oao.messages
           WHERE organization_id=$1 AND project_id=$2 AND run_id=$3 ORDER BY created_at`,
        [tenant.organizationId, tenant.projectId, fixture.runId],
      );
      assert.equal(
        messages.rows.filter((row) => row.role === "user").length,
        1,
      );
      assert.equal(
        messages.rows.filter((row) => row.role === "assistant").length,
        1,
      );
      assert.equal(
        messages.rows.find((row) => row.role === "user")?.redacted_content,
        fixture.input,
      );
    }
    const filtered = await seedFixture(
      admin,
      "content-filter",
      "content-filter exact",
      [],
    );
    await enqueue(worker, filtered);
    await waitRun(admin, filtered.runId, "failed");
    const filteredProjection = await admin.query<{
      invocation_finish_reason: string;
      invocation_provider_finish_reason: string;
      invocation_error_explanation: string;
      timeline_provider_finish_reason: string;
      event_provider_finish_reason: string;
      event_error_explanation: string;
    }>(
      `SELECT m.safe_response->>'finishReason' AS invocation_finish_reason,
                m.safe_response->>'providerFinishReason' AS invocation_provider_finish_reason,
                m.safe_response->>'errorExplanation' AS invocation_error_explanation,
                t.safe_detail->>'providerFinishReason' AS timeline_provider_finish_reason,
                e.public_payload->>'providerFinishReason' AS event_provider_finish_reason,
                e.public_payload->>'errorExplanation' AS event_error_explanation
           FROM oao.model_invocations m
           JOIN oao.timeline_entries t
             ON t.organization_id=m.organization_id
            AND t.project_id=m.project_id
            AND t.run_id=m.run_id
            AND t.entry_type='model_invocation'
           JOIN oao.product_events e
             ON e.organization_id=m.organization_id
            AND e.project_id=m.project_id
            AND e.aggregate_id=m.run_id
            AND e.event_kind='model.invocation_failed'
          WHERE m.organization_id=$1 AND m.project_id=$2 AND m.run_id=$3`,
      [tenant.organizationId, tenant.projectId, filtered.runId],
    );
    const contentFilterExplanation =
      "The provider stopped the response because its content filter was triggered, so OAO treated the partial response as incomplete and failed the run.";
    assert.deepEqual(filteredProjection.rows[0], {
      invocation_finish_reason: "error",
      invocation_provider_finish_reason: "content_filter",
      invocation_error_explanation: contentFilterExplanation,
      timeline_provider_finish_reason: "content_filter",
      event_provider_finish_reason: "content_filter",
      event_error_explanation: contentFilterExplanation,
    });
    const projectionState = async () => {
      const [invocations, timeline, summary] = await Promise.all([
        admin.query<{ count: string }>(
          "SELECT COUNT(*) AS count FROM oao.model_invocations WHERE organization_id=$1 AND project_id=$2 AND run_id=$3",
          [tenant.organizationId, tenant.projectId, first.runId],
        ),
        admin.query<{ count: string }>(
          "SELECT COUNT(*) AS count FROM oao.timeline_entries WHERE organization_id=$1 AND project_id=$2 AND run_id=$3 AND entry_type='model_invocation'",
          [tenant.organizationId, tenant.projectId, first.runId],
        ),
        admin.query<{
          summary_version: string;
          input_tokens: string;
          output_tokens: string;
          cache_read_tokens: string;
          cache_write_tokens: string;
          cost_microunits: string;
        }>(
          "SELECT summary_version,input_tokens,output_tokens,cache_read_tokens,cache_write_tokens,cost_microunits FROM oao.session_summaries WHERE organization_id=$1 AND project_id=$2 AND session_id=$3",
          [tenant.organizationId, tenant.projectId, first.sessionId],
        ),
      ]);
      return {
        invocations: invocations.rows[0]?.count,
        timeline: timeline.rows[0]?.count,
        summary: summary.rows[0],
      };
    };
    const beforeReplay = await projectionState();
    const invocationUsage = await admin.query<{
      cache_read_tokens: string;
      cache_write_tokens: string;
    }>(
      `SELECT COALESCE(SUM(cache_read_tokens),0) AS cache_read_tokens,
                COALESCE(SUM(cache_write_tokens),0) AS cache_write_tokens
           FROM oao.model_invocations m
           JOIN oao.runs r
             ON r.organization_id=m.organization_id
            AND r.project_id=m.project_id
            AND r.id=m.run_id
          WHERE m.organization_id=$1 AND m.project_id=$2 AND r.session_id=$3`,
      [tenant.organizationId, tenant.projectId, first.sessionId],
    );
    assert.equal(
      beforeReplay.summary?.cache_read_tokens,
      invocationUsage.rows[0]?.cache_read_tokens,
    );
    assert.equal(
      beforeReplay.summary?.cache_write_tokens,
      invocationUsage.rows[0]?.cache_write_tokens,
    );
    assert.ok(
      Number(beforeReplay.summary?.cache_read_tokens ?? 0) +
        Number(beforeReplay.summary?.cache_write_tokens ?? 0) >
        0,
      "the provider cache usage should survive runtime projection",
    );
    assert.equal(await worker.projection.replayLastTurn(first.runId), true);
    assert.deepEqual(await projectionState(), beforeReplay);

    const caller = await seedFixture(
      admin,
      "caller-restart",
      "caller-tool exact",
      [callerTool],
      { timeoutMs: 90_000 },
    );
    await worker.dispose();
    worker = undefined;
    runtimeChild = await startRuntimeChild(databaseUrl);
    const recoveryQueue = new PostgresWakeQueue(admin);
    await withTenantTransaction(admin, tenant, (transaction) =>
      recoveryQueue.enqueue(transaction, {
        ...tenant,
        id: uuid(`wake:${caller.runId}`),
        runId: caller.runId,
        dispatchKey: `admit:${caller.runId}`,
        kind: "admit",
        payload: { reason: "integration_test" },
      }),
    );
    const pending = await waitFor(
      admin,
      `SELECT id,stage FROM oao.tool_calls
         WHERE organization_id=$1 AND project_id=$2 AND run_id=$3`,
      [tenant.organizationId, tenant.projectId, caller.runId],
      (rows) => rows[0]?.stage === "caller_pending",
    );
    const callerToolId = pending[0]?.id as ToolCallId;
    const beforeHandoff = await admin.query<{
      flue_submission_id: string;
      flue_instance_uid: string;
    }>(
      "SELECT flue_submission_id,flue_instance_uid FROM oao.runtime_dispatches WHERE organization_id=$1 AND project_id=$2 AND run_id=$3",
      [tenant.organizationId, tenant.projectId, caller.runId],
    );
    await stopRuntimeChild(runtimeChild);
    assert.equal(runtimeChild.exitCode, 0);
    runtimeChild = undefined;
    const fence = await withTenantTransaction(
      admin,
      tenant,
      async (transaction) => {
        const result = await transaction.query<{ fence: string }>(
          "SELECT oao.claim_tool_call($1,$2,$3,$4,interval '1 minute') AS fence",
          [tenant.organizationId, tenant.projectId, callerToolId, human],
        );
        return result.rows[0]?.fence ?? "0";
      },
    );
    const safeResult = {
      version: 1,
      status: "success",
      value: { found: true },
    };
    await withTenantTransaction(admin, tenant, (transaction) =>
      transaction.query(
        "SELECT oao.submit_tool_result($1,$2,$3,$4,$5,$6,$7,$8)",
        [
          tenant.organizationId,
          tenant.projectId,
          callerToolId,
          human,
          fence,
          `result:${caller.runId}`,
          createHash("sha256").update(JSON.stringify(safeResult)).digest(),
          safeResult,
        ],
      ),
    );
    const recoveryStartedAt = Date.now();
    runtimeChild = await startRuntimeChild(databaseUrl);
    await waitRun(
      admin,
      caller.runId,
      "completed",
      recoveryBudgetMs - (Date.now() - recoveryStartedAt),
    );
    const recoveryElapsedMs = Date.now() - recoveryStartedAt;
    assert.ok(
      recoveryElapsedMs <= recoveryBudgetMs,
      `Flue recovery exceeded its ${recoveryBudgetMs}ms lease/scan budget: ${recoveryElapsedMs}ms`,
    );
    const obligation = await admin.query<{
      stage: string;
      committed_at: Date | null;
    }>(
      `SELECT c.stage,r.committed_at FROM oao.tool_calls c
         JOIN oao.tool_call_results r ON r.organization_id=c.organization_id
           AND r.project_id=c.project_id AND r.tool_call_id=c.id
         WHERE c.organization_id=$1 AND c.project_id=$2 AND c.id=$3`,
      [tenant.organizationId, tenant.projectId, callerToolId],
    );
    assert.equal(obligation.rows[0]?.stage, "result_committed");
    assert.ok(obligation.rows[0]?.committed_at);
    const recoveryWake = await admin.query<{
      state: string;
      attempts: number;
      safe_error: unknown;
    }>(
      "SELECT state,attempts,safe_error FROM oao.runtime_wake_jobs WHERE organization_id=$1 AND project_id=$2 AND dispatch_key=$3",
      [tenant.organizationId, tenant.projectId, `reconcile:${caller.runId}`],
    );
    assert.deepEqual(recoveryWake.rows[0], {
      state: "completed",
      attempts: 1,
      safe_error: null,
    });
    const afterRecovery = await admin.query<{
      flue_submission_id: string;
      flue_instance_uid: string;
    }>(
      "SELECT flue_submission_id,flue_instance_uid FROM oao.runtime_dispatches WHERE organization_id=$1 AND project_id=$2 AND run_id=$3",
      [tenant.organizationId, tenant.projectId, caller.runId],
    );
    assert.deepEqual(afterRecovery.rows[0], beforeHandoff.rows[0]);
    const flueRecovery = await admin.query<{
      status: string;
      attempt_count: number;
      outcome: string;
    }>(
      `SELECT status,attempt_count,settlement_record::jsonb->>'outcome' AS outcome
         FROM public.flue_agent_submissions WHERE submission_id=$1`,
      [beforeHandoff.rows[0]?.flue_submission_id],
    );
    assert.deepEqual(flueRecovery.rows[0], {
      status: "settled",
      attempt_count: 2,
      outcome: "completed",
    });
    await stopRuntimeChild(runtimeChild);
    assert.equal(runtimeChild.exitCode, 0);
    runtimeChild = undefined;
    worker = await start();

    for (const [label, input, resolution] of [
      ["approval-deny", "approval-deny exact", "denied"],
      ["approval-expire", "approval-expire exact", "expired"],
    ] as const) {
      const fixture = await seedFixture(admin, label, input, [approvedTool]);
      await enqueue(worker, fixture);
      const approvals = await waitFor(
        admin,
        `SELECT id,status FROM oao.approvals
           WHERE organization_id=$1 AND project_id=$2 AND run_id=$3`,
        [tenant.organizationId, tenant.projectId, fixture.runId],
        (rows) => rows[0]?.status === "pending",
      );
      const assistantMessages = () =>
        admin
          .query<{ redacted_content: string }>(
            `SELECT redacted_content FROM oao.messages
              WHERE organization_id=$1 AND project_id=$2 AND run_id=$3
                AND role='assistant' ORDER BY created_at,id`,
            [tenant.organizationId, tenant.projectId, fixture.runId],
          )
          .then((result) => result.rows.map((row) => row.redacted_content));
      // The explanation is readable while the gate is pending.
      assert.deepEqual(
        await assistantMessages(),
        resolution === "denied" ? ["explained:approval-deny"] : [],
      );
      if (resolution === "denied") {
        await withTenantTransaction(admin, tenant, (transaction) =>
          transaction.query(
            "SELECT oao.resolve_approval($1,$2,$3,'denied',$4,'integration denial')",
            [tenant.organizationId, tenant.projectId, approvals[0]?.id, human],
          ),
        );
      } else {
        await admin.query(
          "UPDATE oao.approvals SET expires_at=clock_timestamp()-interval '1 second' WHERE organization_id=$1 AND project_id=$2 AND id=$3",
          [tenant.organizationId, tenant.projectId, approvals[0]?.id],
        );
      }
      await waitRun(admin, fixture.runId, "completed");
      const obligation = await admin.query<{ stage: string }>(
        "SELECT stage FROM oao.tool_calls WHERE organization_id=$1 AND project_id=$2 AND run_id=$3",
        [tenant.organizationId, tenant.projectId, fixture.runId],
      );
      assert.equal(
        obligation.rows[0]?.stage,
        resolution === "denied" ? "approval_denied" : "approval_expired",
      );
      // The settled reply holds only what followed the committed explanation.
      assert.deepEqual(
        await assistantMessages(),
        resolution === "denied"
          ? ["explained:approval-deny", "finished:approval-deny exact"]
          : ["finished:approval-expire exact"],
      );
    }

    for (const delegated of [false, true]) {
      const label = delegated
        ? "approval-delegated-24h"
        : "approval-direct-24h";
      const leaf = await seedFixture(
        admin,
        `${label}-leaf`,
        "approval-24h exact",
        [approvedTool],
        { timeoutMs: 60_000 },
      );
      let root = leaf;
      if (delegated) {
        const delegate = (versionId: string) => [
          {
            key: "reviewer",
            description: "Review the request",
            agentVersionId: versionId,
          },
        ];
        const middle = await seedFixture(
          admin,
          `${label}-middle`,
          "approval-middle exact",
          [],
          { timeoutMs: 60_000, delegates: delegate(leaf.versionId) },
        );
        root = await seedFixture(
          admin,
          `${label}-parent`,
          "approval-parent exact",
          [],
          { timeoutMs: 60_000, delegates: delegate(middle.versionId) },
        );
        // Mark the tree as started by another agent's OAO tool.
        await admin.query(
          "UPDATE oao.runs SET requested_by_run_id=id WHERE organization_id=$1 AND project_id=$2 AND id=$3",
          [tenant.organizationId, tenant.projectId, root.runId],
        );
      }
      await enqueue(worker, root);
      const gates = await waitFor(
        admin,
        `WITH RECURSIVE tree(run_id) AS (
           SELECT $3::uuid UNION SELECT link.child_run_id FROM oao.delegation_runs link
           JOIN tree ON tree.run_id=link.requested_by_run_id WHERE link.organization_id=$1 AND link.project_id=$2
         ) SELECT a.id,a.run_id,a.tool_call_id,a.status,EXTRACT(EPOCH FROM (a.expires_at-a.created_at)) AS ttl
           FROM oao.approvals a JOIN tree USING (run_id) WHERE a.organization_id=$1 AND a.project_id=$2`,
        [tenant.organizationId, tenant.projectId, root.runId],
        (rows) => rows[0]?.status === "pending",
      );
      assert.ok(Math.abs(Number(gates[0]?.ttl) - 86400) < 1);
      const tree = await admin.query<{ run_id: RunId }>(
        `WITH RECURSIVE tree(run_id) AS (
           SELECT $3::uuid UNION SELECT link.child_run_id FROM oao.delegation_runs link
           JOIN tree ON tree.run_id=link.requested_by_run_id WHERE link.organization_id=$1 AND link.project_id=$2
         ) SELECT run_id FROM tree`,
        [tenant.organizationId, tenant.projectId, root.runId],
      );
      assert.equal(tree.rowCount, delegated ? 3 : 1);
      const runIds = tree.rows.map((row) => row.run_id);
      if (delegated) {
        // Delegated children keep that origin, so they only read OAO.
        const origins = await admin.query<{ origin: string | null }>(
          "SELECT requested_by_run_id AS origin FROM oao.runs WHERE organization_id=$1 AND project_id=$2 AND id=ANY($3::uuid[])",
          [tenant.organizationId, tenant.projectId, runIds],
        );
        assert.deepEqual(
          origins.rows.map((row) => row.origin),
          runIds.map(() => root.runId),
        );
      }
      // Advance only this disposable tree by 23 hours, without a real-day sleep.
      await admin.query(
        "UPDATE oao.approvals SET created_at=created_at-interval '23 hours',expires_at=expires_at-interval '23 hours' WHERE organization_id=$1 AND project_id=$2 AND id=$3",
        [tenant.organizationId, tenant.projectId, gates[0]?.id],
      );
      await admin.query(
        "UPDATE oao.runtime_dispatches SET deadline_at=deadline_at-interval '23 hours' WHERE organization_id=$1 AND project_id=$2 AND run_id=ANY($3::uuid[])",
        [tenant.organizationId, tenant.projectId, runIds],
      );
      for (const runId of runIds) {
        await worker.orchestrator.handleWake({
          ...tenant,
          id: uuid(`delayed:${runId}`),
          runId,
          dispatchKey: `deadline:${runId}`,
          kind: "deadline",
          payload: {},
          attempts: 1,
          fence: 1n,
        });
      }
      const paused = await admin.query(
        "SELECT timeout_requested_at FROM oao.runtime_dispatches WHERE organization_id=$1 AND project_id=$2 AND run_id=ANY($3::uuid[])",
        [tenant.organizationId, tenant.projectId, runIds],
      );
      assert.ok(paused.rows.every((row) => row.timeout_requested_at === null));
      await withTenantTransaction(admin, tenant, async (tx) => {
        await tx.query(
          "SELECT oao.resolve_approval($1,$2,$3,'approved',$4,'accepted after 23 hours')",
          [tenant.organizationId, tenant.projectId, gates[0]?.id, human],
        );
        // Visible inside the resolution transaction: no worker or result is needed.
        const wakes = await tx.query(
          "SELECT run_id FROM oao.runtime_wake_jobs WHERE organization_id=$1 AND project_id=$2 AND dispatch_key LIKE $3",
          [
            tenant.organizationId,
            tenant.projectId,
            `approval-resolved:${gates[0]?.id}:%`,
          ],
        );
        assert.deepEqual(
          wakes.rows.map((row) => row.run_id).sort(),
          [...runIds].sort(),
        );
      });
      await waitFor(
        admin,
        "SELECT DISTINCT run_id FROM oao.runtime_wake_jobs WHERE organization_id=$1 AND project_id=$2 AND run_id=ANY($3::uuid[]) AND dispatch_key LIKE 'approval-deadline:%' AND available_at < clock_timestamp()+interval '2 minutes'",
        [tenant.organizationId, tenant.projectId, runIds],
        (rows) => rows.length === runIds.length,
      );
      const toolId = gates[0]?.tool_call_id;
      const fence = await withTenantTransaction(admin, tenant, (tx) =>
        tx.query(
          "SELECT oao.claim_tool_call($1,$2,$3,$4,interval '1 minute') AS fence",
          [tenant.organizationId, tenant.projectId, toolId, human],
        ),
      );
      await withTenantTransaction(admin, tenant, (tx) =>
        tx.query("SELECT oao.submit_tool_result($1,$2,$3,$4,$5,$6,$7,$8)", [
          tenant.organizationId,
          tenant.projectId,
          toolId,
          human,
          fence.rows[0]?.fence,
          `result:${root.runId}`,
          createHash("sha256").update(JSON.stringify(safeResult)).digest(),
          safeResult,
        ]),
      );
      for (const runId of runIds) await waitRun(admin, runId, "completed");
      const gateCount = await admin.query(
        "SELECT COUNT(*) AS count FROM oao.approvals WHERE organization_id=$1 AND project_id=$2 AND run_id=ANY($3::uuid[])",
        [tenant.organizationId, tenant.projectId, runIds],
      );
      assert.equal(gateCount.rows[0]?.count, "1");
    }

    const unanswered = await seedFixture(
      admin,
      "approval-no-result",
      "approval-24h exact",
      [approvedTool],
      { timeoutMs: 5_000 },
    );
    await enqueue(worker, unanswered);
    const unansweredGates = await waitFor(
      admin,
      "SELECT id,status FROM oao.approvals WHERE organization_id=$1 AND project_id=$2 AND run_id=$3",
      [tenant.organizationId, tenant.projectId, unanswered.runId],
      (rows) => rows[0]?.status === "pending",
    );
    await admin.query(
      "UPDATE oao.approvals SET created_at=created_at-interval '23 hours',expires_at=expires_at-interval '23 hours' WHERE organization_id=$1 AND project_id=$2 AND run_id=$3",
      [tenant.organizationId, tenant.projectId, unanswered.runId],
    );
    await admin.query(
      "UPDATE oao.runtime_dispatches SET deadline_at=deadline_at-interval '23 hours' WHERE organization_id=$1 AND project_id=$2 AND run_id=$3",
      [tenant.organizationId, tenant.projectId, unanswered.runId],
    );
    await worker.orchestrator.handleWake({
      ...tenant,
      id: uuid("unanswered:deadline"),
      runId: unanswered.runId,
      dispatchKey: `deadline:${unanswered.runId}`,
      kind: "deadline",
      payload: {},
      attempts: 1,
      fence: 1n,
    });
    await withTenantTransaction(admin, tenant, (tx) =>
      tx.query(
        "SELECT oao.resolve_approval($1,$2,$3,'approved',$4,'caller never returns')",
        [
          tenant.organizationId,
          tenant.projectId,
          unansweredGates[0]?.id,
          human,
        ],
      ),
    );
    await waitRun(admin, unanswered.runId, "timed_out");

    const platform = await seedFixture(
      admin,
      "platform-replay",
      "platform-tool exact",
      [platformTool],
    );
    await enqueue(worker, platform);
    await waitFor(
      admin,
      "SELECT stage FROM oao.tool_calls WHERE organization_id=$1 AND project_id=$2 AND run_id=$3",
      [tenant.organizationId, tenant.projectId, platform.runId],
      (rows) => rows[0]?.stage === "platform_executing",
    );
    const duplicate: RuntimeWakeJob = {
      ...tenant,
      id: uuid("platform-duplicate-wake"),
      runId: platform.runId,
      dispatchKey: `reconcile:${platform.runId}`,
      kind: "reconcile",
      payload: { reason: "duplicate_delivery" },
      attempts: 1,
      fence: 1n,
    };
    await worker.orchestrator.handleWake(duplicate);
    releasePlatform?.();
    await waitRun(admin, platform.runId, "completed");
    assert.equal(platformEffects, 1);

    const corrupt = await seedFixture(
      admin,
      "uid-corruption",
      "corruption exact",
      [callerTool],
      { timeoutMs: 120_000 },
    );
    await enqueue(worker, corrupt);
    await waitFor(
      admin,
      "SELECT stage FROM oao.tool_calls WHERE organization_id=$1 AND project_id=$2 AND run_id=$3",
      [tenant.organizationId, tenant.projectId, corrupt.runId],
      (rows) => rows[0]?.stage === "caller_pending",
    );
    const wrongUid = "00000000-0000-4000-8000-00000000c0de";
    await admin.query(
      `UPDATE oao.runtime_thread_instances SET flue_instance_uid=$4
         WHERE organization_id=$1 AND project_id=$2 AND thread_id=$3`,
      [tenant.organizationId, tenant.projectId, corrupt.threadId, wrongUid],
    );
    await admin.query(
      `UPDATE oao.runtime_dispatches SET flue_instance_uid=$4
         WHERE organization_id=$1 AND project_id=$2 AND run_id=$3`,
      [tenant.organizationId, tenant.projectId, corrupt.runId, wrongUid],
    );
    await admin.query(
      `UPDATE oao.runs SET cancellation_requested_at=clock_timestamp()
         WHERE organization_id=$1 AND project_id=$2 AND id=$3`,
      [tenant.organizationId, tenant.projectId, corrupt.runId],
    );
    await worker.orchestrator.handleWake({
      ...tenant,
      id: uuid("uid-corruption-cancel"),
      runId: corrupt.runId,
      dispatchKey: `cancel:${corrupt.runId}`,
      kind: "cancel",
      payload: { reason: "integration_uid_mismatch" },
      attempts: 1,
      fence: 1n,
    });
    await waitRun(admin, corrupt.runId, "failed");
    const blockedHead = await admin.query<{
      run_id: string;
      state: string;
      draining_at: Date | null;
    }>(
      "SELECT run_id,state,draining_at FROM oao.thread_admission_heads WHERE organization_id=$1 AND project_id=$2 AND thread_id=$3",
      [tenant.organizationId, tenant.projectId, corrupt.threadId],
    );
    assert.equal(blockedHead.rows[0]?.run_id, corrupt.runId);
    assert.equal(blockedHead.rows[0]?.state, "ambiguous");
    assert.ok(blockedHead.rows[0]?.draining_at);
    const blockedSuccessor = await seedFixture(
      admin,
      "uid-corruption-successor",
      "corruption exact successor",
      [callerTool],
      { existing: corrupt },
    );
    await waitFor(
      admin,
      "SELECT state FROM oao.runtime_dispatches WHERE organization_id=$1 AND project_id=$2 AND run_id=$3",
      [tenant.organizationId, tenant.projectId, corrupt.runId],
      (rows) => rows[0]?.state === "settled",
      30_000,
    );
    const corruptProjection = await admin.query<{
      run_state: string;
      timeline_state: string;
      run_event_state: string;
      summary_event_state: string;
      assistant_count: string;
    }>(
      `SELECT r.state AS run_state,
           t.safe_detail->>'status' AS timeline_state,
           re.public_payload->>'state' AS run_event_state,
           se.public_payload->>'state' AS summary_event_state,
           (SELECT COUNT(*) FROM oao.messages m WHERE m.organization_id=r.organization_id
             AND m.project_id=r.project_id AND m.run_id=r.id AND m.role='assistant') AS assistant_count
         FROM oao.runs r
         JOIN oao.timeline_entries t ON t.organization_id=r.organization_id
           AND t.project_id=r.project_id AND t.run_id=r.id AND t.entry_sequence=1
         JOIN oao.product_events re ON re.organization_id=r.organization_id
           AND re.project_id=r.project_id AND re.id=$4
         JOIN oao.product_events se ON se.organization_id=r.organization_id
           AND se.project_id=r.project_id AND se.id=$5
         WHERE r.organization_id=$1 AND r.project_id=$2 AND r.id=$3`,
      [
        tenant.organizationId,
        tenant.projectId,
        corrupt.runId,
        uuid(`event:${corrupt.runId}:run-settled`),
        uuid(`event:${corrupt.runId}:session-summary`),
      ],
    );
    assert.deepEqual(corruptProjection.rows[0], {
      run_state: "failed",
      timeline_state: "failed",
      run_event_state: "failed",
      summary_event_state: "failed",
      assistant_count: "0",
    });
    const successorState = await admin.query<{ state: string }>(
      "SELECT state FROM oao.runs WHERE organization_id=$1 AND project_id=$2 AND id=$3",
      [tenant.organizationId, tenant.projectId, blockedSuccessor.runId],
    );
    assert.equal(successorState.rows[0]?.state, "queued");
    const successorWakes = await admin.query<{ count: string }>(
      "SELECT COUNT(*) AS count FROM oao.runtime_wake_jobs WHERE organization_id=$1 AND project_id=$2 AND run_id=$3 AND kind='admit'",
      [tenant.organizationId, tenant.projectId, blockedSuccessor.runId],
    );
    assert.equal(successorWakes.rows[0]?.count, "0");
    const stillBlocked = await admin.query<{ run_id: string }>(
      "SELECT run_id FROM oao.thread_admission_heads WHERE organization_id=$1 AND project_id=$2 AND thread_id=$3",
      [tenant.organizationId, tenant.projectId, corrupt.threadId],
    );
    assert.equal(stillBlocked.rows[0]?.run_id, corrupt.runId);
    await enqueue(worker, blockedSuccessor);
    const manuallyBlocked = await admin.query<{ state: string }>(
      "SELECT state FROM oao.runs WHERE organization_id=$1 AND project_id=$2 AND id=$3",
      [tenant.organizationId, tenant.projectId, blockedSuccessor.runId],
    );
    assert.equal(manuallyBlocked.rows[0]?.state, "queued");

    const deadline = await seedFixture(
      admin,
      "deadline",
      "deadline exact",
      [callerTool],
      { timeoutMs: 1_000 },
    );
    await enqueue(worker, deadline);
    await waitRun(admin, deadline.runId, "timed_out");
    const closed = await admin.query<{ stage: string }>(
      "SELECT stage FROM oao.tool_calls WHERE organization_id=$1 AND project_id=$2 AND run_id=$3",
      [tenant.organizationId, tenant.projectId, deadline.runId],
    );
    assert.equal(closed.rows[0]?.stage, "cancelled");

    await worker.stop();
    worker = undefined;
    const key = Buffer.alloc(32, 7);
    const cipher = new ProviderCredentialCipher(key);
    const providerId = uuid("retained-provider");
    const storageId = uuid("retained-storage");
    const encrypted = cipher.encrypt("synthetic", {
      organizationId: tenant.organizationId,
      providerType: "daytona",
      providerId,
      keyVersion: 1,
    });
    await admin.query(
      `INSERT INTO oao.project_sandbox_providers (
      organization_id,id,provider_key,display_name,provider_type,encrypted_api_key,encryption_nonce,encryption_tag,encryption_key_version,credential_fingerprint,created_by_principal_id)
      VALUES ($1,$2,'test-daytona','Test Daytona','daytona',$3,$4,$5,1,$6,$7)`,
      [
        tenant.organizationId,
        providerId,
        encrypted.ciphertext,
        encrypted.nonce,
        encrypted.tag,
        encrypted.fingerprint,
        human,
      ],
    );
    const storage = cipher.encrypt(
      JSON.stringify({ accessKeyId: "test", secretAccessKey: "synthetic" }),
      {
        organizationId: tenant.organizationId,
        providerType: "s3",
        providerId: storageId,
        keyVersion: 1,
      },
    );
    await admin.query(
      `INSERT INTO oao.project_storage_providers(
      organization_id,id,provider_key,display_name,provider_type,region,bucket,is_default,
      encrypted_credential,encryption_nonce,encryption_tag,encryption_key_version,credential_fingerprint,created_by_principal_id)
      VALUES ($1,$2,'test-backup','Test storage','s3','test','test',true,$3,$4,$5,1,$6,$7)`,
      [
        tenant.organizationId,
        storageId,
        storage.ciphertext,
        storage.nonce,
        storage.tag,
        storage.fingerprint,
        human,
      ],
    );
    const objects = new Map<string, S3ObjectBody>();
    const workspaceBackupClient: S3ObjectClient = {
      async putObject(input) {
        objects.set(input.key, input);
        return {};
      },
      async getObject(input) {
        return objects.get(input.key);
      },
      async headObject() {
        throw new Error("unexpected head");
      },
      async listObjects() {
        throw new Error("unexpected list");
      },
      async deleteObject() {
        throw new Error("unexpected delete");
      },
    };
    class RetainedDaytona extends FakeSandboxProvider {
      restored = 0;
      deleted: string[] = [];
      async captureWorkspace() {
        return retainedArchive;
      }
      async restoreWorkspace(_sandbox: SandboxHandle, bytes: Uint8Array) {
        assert.deepEqual(Buffer.from(bytes), retainedArchive);
        this.restored++;
      }
      async destroy(id: string) {
        this.deleted.push(id);
      }
    }
    const fakeDaytona = new RetainedDaytona();
    worker = await startRuntimeWorker({
      databaseUrl,
      listen: false,
      env: {
        ...process.env,
        OAO_RUNTIME_SERVICE_PRINCIPAL_ID: service,
        OAO_CREDENTIAL_ENCRYPTION_KEY: key.toString("base64"),
      },
      workspaceBackupClient,
      daytonaProvider: fakeDaytona,
      fakeResponses,
      platformTools,
    });
    const harnessSkillVersionId = await seedHarnessSkill(
      admin,
      "harness-sequence",
    );
    const harness = await seedFixture(
      admin,
      "harness-sequence",
      "harness-sequence exact",
      [],
      {
        sandboxEnabled: true,
        sandboxProvider: "test-daytona",
        skillVersionIds: [harnessSkillVersionId],
        harnessOperations: [
          {
            key: "extract_shipment",
            description:
              "Extract and verify one shipment document when a structured shipment result is required.",
            instructions:
              "Activate the shipment-extraction Skill, read the already-materialized shipment.txt fixture from the shared sandbox, verify it with another sandbox tool turn, and return the structured extraction.",
            resultSchema: objectSchema({
              shipmentReference: { type: "string" },
              skillActivated: { type: "boolean" },
              sequentialToolTurns: { type: "integer" },
            }),
            timeoutMs: 10_000,
          },
        ],
      },
    );
    await enqueue(worker, harness);
    await waitRun(admin, harness.runId, "completed");
    const harnessEvidence = await admin.query<{
      assistant_reply: string;
      skill_events: string;
      harness_started: string;
      harness_completed: string;
      sandbox_tools: string;
    }>(
      `SELECT
           (SELECT redacted_content FROM oao.messages
             WHERE organization_id=$1 AND project_id=$2 AND run_id=$3
               AND role='assistant' ORDER BY created_at DESC LIMIT 1) AS assistant_reply,
           (SELECT COUNT(*) FROM oao.product_events
             WHERE organization_id=$1 AND project_id=$2 AND aggregate_id=$3
               AND event_kind='skill.activated') AS skill_events,
           (SELECT COUNT(*) FROM oao.product_events
             WHERE organization_id=$1 AND project_id=$2 AND aggregate_id=$3
               AND event_kind='harness.operation_started') AS harness_started,
           (SELECT COUNT(*) FROM oao.product_events
             WHERE organization_id=$1 AND project_id=$2 AND aggregate_id=$3
               AND event_kind='harness.operation_completed') AS harness_completed,
           (SELECT COUNT(*) FROM oao.sandbox_commands
             WHERE organization_id=$1 AND project_id=$2 AND run_id=$3
               AND safe_command->>'toolName' IN ('write','read','bash')) AS sandbox_tools`,
      [tenant.organizationId, tenant.projectId, harness.runId],
    );
    assert.deepEqual(harnessEvidence.rows[0], {
      assistant_reply: "harness-sequence:completed",
      skill_events: "1",
      harness_started: "1",
      harness_completed: "1",
      sandbox_tools: "3",
    });
    const sandboxCreatesBeforeReuse = fakeDaytona.calls.filter((call) =>
      call.startsWith("create:oao-sandbox-v1:"),
    ).length;
    const daytona = await seedFixture(
      admin,
      "daytona-composition-one",
      "daytona exact one",
      [],
      { sandboxEnabled: true, sandboxProvider: "test-daytona" },
    );
    await enqueue(worker, daytona);
    await waitRun(admin, daytona.runId, "completed");
    const daytonaSecond = await seedFixture(
      admin,
      "daytona-composition-two",
      "daytona exact two",
      [],
      {
        existing: daytona,
        sandboxEnabled: true,
        sandboxProvider: "test-daytona",
      },
    );
    await enqueue(worker, daytonaSecond);
    await waitRun(admin, daytonaSecond.runId, "completed");
    assert.equal(
      fakeDaytona.calls.filter((call) =>
        call.startsWith("create:oao-sandbox-v1:"),
      ).length,
      sandboxCreatesBeforeReuse + 1,
    );
    const workspaces = await admin.query<{ count: string }>(
      "SELECT COUNT(*) AS count FROM oao.sandbox_instances WHERE organization_id=$1 AND project_id=$2 AND thread_id=$3",
      [tenant.organizationId, tenant.projectId, daytona.threadId],
    );
    assert.equal(workspaces.rows[0]?.count, "1");
    assert.deepEqual(fakeDaytona.deleted, []);
    const extracted = await seedFixture(
      admin,
      "retained-first",
      "daytona exact extract",
      [],
      { sandboxEnabled: true, retentionMinutes: 0 },
    );
    await enqueue(worker, extracted);
    await waitRun(admin, extracted.runId, "completed");
    await waitFor(
      admin,
      `SELECT s.state,b.generation,m.redacted_content FROM oao.sandbox_instances s
      JOIN oao.thread_workspace_backups b USING(organization_id,project_id,thread_id)
      JOIN oao.messages m USING(organization_id,project_id,thread_id)
      WHERE s.thread_id=$1 AND m.role='assistant'`,
      [extracted.threadId],
      (rows) =>
        rows[0]?.state === "stopped" &&
        rows[0].redacted_content === "daytona:ok",
    );
    assert.equal(fakeDaytona.deleted.length, 1);
    const continued = await seedFixture(
      admin,
      "retained-second",
      "daytona exact continue",
      [],
      { existing: extracted },
    );
    await enqueue(worker, continued);
    await waitRun(admin, continued.runId, "completed");
    assert.equal(fakeDaytona.restored, 1);
    await waitFor(
      admin,
      "SELECT state FROM oao.sandbox_instances WHERE thread_id=$1",
      [extracted.threadId],
      (rows) => rows[0]?.state === "stopped",
    );
    assert.equal(new Set(fakeDaytona.deleted).size, 2);
  }, [
    async () => {
      releasePlatform?.();
      if (runtimeChild) await stopRuntimeChild(runtimeChild);
    },
    async () => {
      await worker?.stop();
    },
    async () => {
      await admin.end();
    },
  ]);
}

if (process.argv.includes("--isolated-runtime-scenario")) {
  // This process owns the scenario's runtime and can exit even when safe
  // in-process disposal refuses to abort an active submission.
  void runRuntimeScenario().then(
    () => process.exit(0),
    (error: unknown) => {
      process.stderr.write(`${inspect(error)}\n`, () => process.exit(1));
    },
  );
} else {
  test(
    "thread continuity, fenced tool recovery, approvals, platform replay, deadline and transcript invariants",
    {
      skip: databaseUrl ? false : "DATABASE_URL is required",
      timeout: 190_000,
    },
    async (context) => {
      await runIsolatedScenario(fileURLToPath(import.meta.url), {
        args: ["--isolated-runtime-scenario"],
        timeoutMs: 180_000,
        signal: context.signal,
      });
    },
  );
}
