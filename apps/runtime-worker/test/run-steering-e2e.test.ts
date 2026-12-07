import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import test from "node:test";
import {
  createPool,
  withTenantTransaction,
  type PgPool,
} from "@oao/db-postgres";
import type {
  OrganizationId,
  PrincipalId,
  ProjectId,
  PublicValue,
  RunId,
  ThreadId,
} from "@oao/domain";
import {
  fauxAssistantMessage,
  fauxToolCall,
  type FauxResponseStep,
} from "@oao/models-openrouter";
import { runtimeTesting, type PlatformToolHandler } from "@oao/runtime-flue";
import { startRuntimeWorker, type RuntimeWorkerHandle } from "../src/main.js";

const databaseUrl = process.env.DATABASE_URL;
const testAdminDatabaseUrl =
  process.env.OAO_TEST_ADMIN_DATABASE_URL ?? databaseUrl;

function uuid(label: string): string {
  const bytes = createHash("sha256")
    .update(`run-steering-e2e/${label}`)
    .digest()
    .subarray(0, 16);
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

const tenant = {
  organizationId: uuid("org") as OrganizationId,
  projectId: uuid("project") as ProjectId,
};
const human = uuid("human") as PrincipalId;
const service = uuid("service") as PrincipalId;

const objectSchema = (properties: Record<string, unknown>) => ({
  type: "object",
  properties,
  required: Object.keys(properties),
  additionalProperties: false,
});

const holdTool = {
  schemaVersion: 1,
  name: "platform.hold",
  description: "Wait for a test gate.",
  owner: "platform",
  approval: "never",
  inputSchema: objectSchema({ tag: { type: "string" } }),
  outputSchema: objectSchema({ ok: { type: "boolean" } }),
};

const releaseTool = {
  schemaVersion: 1,
  name: "platform.release",
  description: "Gated release action.",
  owner: "platform",
  approval: "always",
  inputSchema: objectSchema({ order: { type: "string" } }),
  outputSchema: objectSchema({ released: { type: "boolean" } }),
};

const disabledSandbox = {
  enabled: false,
  provider: "daytona-primary",
  network: "none",
  capabilities: [],
};

/** Gate map for deterministic tool holds: tag -> { started, release } */
const toolStarted = new Map<string, () => void>();
const toolRelease = new Map<string, () => void>();

function prepareToolGate(tag: string): {
  readonly started: Promise<void>;
  readonly release: () => void;
} {
  let resolveStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    resolveStarted = resolve;
  });
  let resolveGate!: () => void;
  const gate = new Promise<void>((resolve) => {
    resolveGate = resolve;
  });
  toolStarted.set(tag, resolveStarted);
  toolRelease.set(tag, resolveGate);
  // Keep reference to gate on the map via closure below.
  pendingGates.set(tag, gate);
  return {
    started,
    release: () => {
      resolveGate();
    },
  };
}
const pendingGates = new Map<string, Promise<void>>();

const platformTools = new Map<string, PlatformToolHandler>([
  [
    "platform.hold",
    async (args, context) => {
      const tag = String(args.tag ?? "");
      toolStarted.get(tag)?.();
      const gate = pendingGates.get(tag);
      if (gate) {
        await Promise.race([
          gate,
          new Promise<void>((resolve) => {
            const signal = context.signal;
            if (!signal) return;
            if (signal.aborted) resolve();
            else
              signal.addEventListener("abort", () => resolve(), { once: true });
          }),
        ]);
      }
      return { ok: true };
    },
  ],
  [
    "platform.release",
    async () => ({
      released: true,
    }),
  ],
]);

const respond: FauxResponseStep = async (context) => {
  const transcript = JSON.stringify(context.messages);
  const toolResults = context.messages.filter(
    (message) => message.role === "toolResult",
  ).length;

  // Scenario 1: live mid-run steer between tool calls.
  if (transcript.includes("scenario-live-steer")) {
    if (toolResults === 0) {
      return fauxAssistantMessage(
        [
          { type: "text" as const, text: "Checking EUR rate first." },
          fauxToolCall("platform.hold", { tag: "live-steer" }),
        ],
        { stopReason: "toolUse" },
      );
    }
    if (transcript.includes("Switch to CHF instead")) {
      return fauxAssistantMessage("Switched to CHF as requested.");
    }
    return fauxAssistantMessage("Stayed on EUR.");
  }

  // Scenario 2: steer with cancelPendingApprovals unblocks waiting_for_approval.
  if (transcript.includes("scenario-approval-steer")) {
    if (toolResults === 0) {
      return fauxAssistantMessage(
        [
          { type: "text" as const, text: "Requesting release approval." },
          fauxToolCall("platform.release", { order: "ORD-900" }),
        ],
        { stopReason: "toolUse" },
      );
    }
    if (transcript.includes("Abort release and send credit note")) {
      return fauxAssistantMessage("Release aborted; sending credit note.");
    }
    return fauxAssistantMessage("Finished after approval resolution.");
  }

  // Scenario 3: queue + interrupt priority ordering.
  if (transcript.includes("scenario-priority-initial")) {
    if (transcript.includes("priority-interrupt-run")) {
      return fauxAssistantMessage("Handled urgent interrupt first.");
    }
    if (transcript.includes("priority-queued-followup")) {
      return fauxAssistantMessage("Handled queued follow-up second.");
    }
    if (toolResults === 0) {
      return fauxAssistantMessage(
        [fauxToolCall("platform.hold", { tag: "priority-hold" })],
        { stopReason: "toolUse" },
      );
    }
    return fauxAssistantMessage("Initial work done.");
  }

  // Scenario 4: settlement race promotes to a successor run.
  if (transcript.includes("scenario-settled-race")) {
    if (transcript.includes("Late steering instruction")) {
      return fauxAssistantMessage("Handled promoted steering run.");
    }
    return fauxAssistantMessage("Quick initial completion.");
  }

  // Scenario 5: replay steer wake with cancelPendingApprovals does not deny later approvals.
  if (transcript.includes("scenario-replay-approval-steer")) {
    if (toolResults === 0) {
      return fauxAssistantMessage(
        [fauxToolCall("platform.hold", { tag: "replay-approval-hold" })],
        { stopReason: "toolUse" },
      );
    }
    return fauxAssistantMessage("Finished replay-approval scenario.");
  }

  return fauxAssistantMessage("Default reply.");
};

async function seedBase(pool: PgPool): Promise<void> {
  await pool.query(
    "INSERT INTO oao.organizations (id,slug,name) VALUES ($1,'run-steering-e2e','Run steering e2e')",
    [tenant.organizationId],
  );
  await pool.query(
    "INSERT INTO oao.projects (organization_id,id,slug,name) VALUES ($1,$2,'run-steering-e2e','Run steering e2e')",
    [tenant.organizationId, tenant.projectId],
  );
  await pool.query(
    `INSERT INTO oao.principals (organization_id,project_id,id,kind,subject,scopes)
     VALUES ($1,$2,$3,'human','run-steering-e2e-human',ARRAY['*']),
            ($1,$2,$4,'service','run-steering-e2e-service',ARRAY['*'])`,
    [tenant.organizationId, tenant.projectId, human, service],
  );
}

async function seedAgent(pool: PgPool, label: string): Promise<string> {
  const agentId = uuid(`${label}:agent`);
  const versionId = uuid(`${label}:version`);
  const config = {
    systemPrompt: "Follow user steering immediately.",
    modelPreset: "local-default",
    tools: [holdTool, releaseTool],
    sandbox: disabledSandbox,
    limits: { maxTurns: 16, timeoutMs: 30_000 },
  };
  await pool.query(
    `INSERT INTO oao.agent_definitions (organization_id,project_id,id,agent_key,name)
     VALUES ($1,$2,$3,$4,$4)`,
    [tenant.organizationId, tenant.projectId, agentId, label],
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
      createHash("sha256").update(JSON.stringify(config)).digest(),
      human,
    ],
  );
  return versionId;
}

interface SeededSession {
  readonly threadId: ThreadId;
  readonly sessionId: string;
  readonly versionId: string;
}

async function seedSession(
  pool: PgPool,
  label: string,
  versionId: string,
): Promise<SeededSession> {
  const threadId = uuid(`${label}:thread`) as ThreadId;
  const sessionId = uuid(`${label}:session`);
  await pool.query(
    "INSERT INTO oao.threads (organization_id,project_id,id,title) VALUES ($1,$2,$3,$4)",
    [tenant.organizationId, tenant.projectId, threadId, label],
  );
  await pool.query(
    `INSERT INTO oao.sessions (organization_id,project_id,id,thread_id,agent_version_id)
     VALUES ($1,$2,$3,$4,$5)`,
    [tenant.organizationId, tenant.projectId, sessionId, threadId, versionId],
  );
  return { threadId, sessionId, versionId };
}

async function seedRun(
  pool: PgPool,
  session: SeededSession,
  label: string,
  message: string,
  queuePriority: 0 | 1 = 0,
): Promise<RunId> {
  const runId = uuid(`${label}:run`) as RunId;
  await pool.query(
    `INSERT INTO oao.runs (
       organization_id,project_id,id,thread_id,session_id,agent_version_id,
       created_by_principal_id,idempotency_key,input_public,queue_priority
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
    [
      tenant.organizationId,
      tenant.projectId,
      runId,
      session.threadId,
      session.sessionId,
      session.versionId,
      human,
      `run-steering-e2e:${label}`,
      { message },
      queuePriority,
    ],
  );
  await pool.query(
    `INSERT INTO oao.messages (
       organization_id,project_id,id,thread_id,run_id,role,redacted_content
     ) VALUES ($1,$2,$3,$4,$5,'user',$6)`,
    [
      tenant.organizationId,
      tenant.projectId,
      uuid(`${label}:message`),
      session.threadId,
      runId,
      message,
    ],
  );
  return runId;
}

async function seedSteeringMessage(
  pool: PgPool,
  session: SeededSession,
  runId: RunId,
  input: {
    readonly label: string;
    readonly message: string;
    readonly onSettled?: "reject" | "create_run";
    readonly cancelPendingApprovals?: boolean;
  },
): Promise<{ readonly steeringId: string; readonly messageId: string }> {
  const steeringId = uuid(`${input.label}:steer`);
  const messageId = uuid(`${input.label}:steer-message`);
  await pool.query(
    `INSERT INTO oao.run_steering_messages (
       organization_id,project_id,id,run_id,thread_id,session_id,
       message_id,created_by_principal_id,idempotency_key,request_hash,
       mode,on_settled,cancel_pending_approvals,state,input_public
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'steer',$11,$12,'queued',$13)`,
    [
      tenant.organizationId,
      tenant.projectId,
      steeringId,
      runId,
      session.threadId,
      session.sessionId,
      messageId,
      human,
      `run-steering-e2e:${input.label}`,
      createHash("sha256").update(input.label).digest(),
      input.onSettled ?? "create_run",
      input.cancelPendingApprovals ?? false,
      { message: input.message },
    ],
  );
  return { steeringId, messageId };
}

async function waitFor<T>(
  description: string,
  read: () => Promise<T | undefined>,
): Promise<T> {
  const deadline = Date.now() + 45_000;
  for (;;) {
    const value = await read();
    if (value !== undefined) return value;
    if (Date.now() >= deadline)
      throw new Error(`Timed out waiting for ${description}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

async function wake(
  worker: RuntimeWorkerHandle,
  runId: RunId,
  kind: "admit" | "cancel" | "steer",
  payload: Readonly<Record<string, PublicValue>> = {},
  dispatchKey?: string,
): Promise<void> {
  await worker.orchestrator.handleWake({
    ...tenant,
    id: randomUUID(),
    runId,
    dispatchKey: dispatchKey ?? `${kind}:${runId}`,
    kind,
    payload,
    attempts: 1,
    fence: 1n,
  });
}

test(
  "end-to-end mid-run steering, approval unblock, priority interrupt, and settlement promotion",
  { skip: databaseUrl ? false : "DATABASE_URL is required" },
  async (t) => {
    assert.ok(databaseUrl);
    assert.ok(testAdminDatabaseUrl);
    const admin = createPool(testAdminDatabaseUrl);
    let worker: RuntimeWorkerHandle | undefined;
    try {
      await seedBase(admin);
      const versionId = await seedAgent(admin, "steering-e2e-agent");

      worker = await startRuntimeWorker({
        databaseUrl,
        listen: false,
        env: { ...process.env, OAO_RUNTIME_SERVICE_PRINCIPAL_ID: service },
        fakeResponses: Array.from({ length: 64 }, () => respond),
        platformTools,
      });
      const running = worker;

      // 1. Live mid-run steering injected between tool calls inside one run.
      await t.test(
        "steers a live run at turn boundary and preserves exact message ordering without duplication",
        async () => {
          const session = await seedSession(admin, "live-steer", versionId);
          const gate = prepareToolGate("live-steer");
          const runId = await seedRun(
            admin,
            session,
            "live-steer",
            "scenario-live-steer: check EUR rate",
          );
          await wake(running, runId, "admit");
          await gate.started;

          const { steeringId, messageId } = await seedSteeringMessage(
            admin,
            session,
            runId,
            { label: "live-steer-msg", message: "Switch to CHF instead" },
          );
          await wake(running, runId, "steer", {
            steeringMessageId: steeringId,
          });

          // Wait until Flue accepted the dispatch before releasing the tool call.
          await waitFor("steering dispatched", async () => {
            const row = await admin.query<{ state: string }>(
              "SELECT state FROM oao.run_steering_messages WHERE id = $1",
              [steeringId],
            );
            return row.rows[0]?.state === "dispatched" ? true : undefined;
          });

          gate.release();

          const settled = await waitFor("steered run settled", async () => {
            const row = await admin.query<{ state: string }>(
              "SELECT state FROM oao.runs WHERE id = $1",
              [runId],
            );
            return row.rows[0]?.state === "completed" ? row.rows[0] : undefined;
          });
          assert.equal(settled.state, "completed");

          const steerRow = await admin.query<{
            state: string;
            applied_at: Date | null;
            flue_submission_id: string | null;
          }>(
            "SELECT state, applied_at, flue_submission_id FROM oao.run_steering_messages WHERE id = $1",
            [steeringId],
          );
          assert.equal(steerRow.rows[0]?.state, "applied");
          assert.ok(steerRow.rows[0]?.applied_at);
          const dispatchRow = await admin.query<{
            flue_conversation_id: string;
          }>(
            "SELECT flue_conversation_id FROM oao.runtime_dispatches WHERE run_id = $1",
            [runId],
          );
          assert.equal(
            steerRow.rows[0]?.flue_submission_id,
            runtimeTesting.deriveFlueSteeringSubmissionId(
              dispatchRow.rows[0]!.flue_conversation_id,
              runId,
              steeringId,
            ),
          );

          const messages = await admin.query<{
            id: string;
            role: string;
            redacted_content: string;
            delivery_kind: string;
            steering_message_id: string | null;
          }>(
            `SELECT id, role, redacted_content, delivery_kind, steering_message_id
             FROM oao.messages
            WHERE run_id = $1
            ORDER BY created_at ASC, id ASC`,
            [runId],
          );
          assert.deepEqual(
            messages.rows.map((row) => ({
              role: row.role,
              content: row.redacted_content,
              deliveryKind: row.delivery_kind,
              steeringMessageId: row.steering_message_id,
            })),
            [
              {
                role: "user",
                content: "scenario-live-steer: check EUR rate",
                deliveryKind: "initial",
                steeringMessageId: null,
              },
              {
                role: "assistant",
                content: "Checking EUR rate first.",
                deliveryKind: "initial",
                steeringMessageId: null,
              },
              {
                role: "user",
                content: "Switch to CHF instead",
                deliveryKind: "steer",
                steeringMessageId: steeringId,
              },
              {
                role: "assistant",
                content: "Switched to CHF as requested.",
                deliveryKind: "initial",
                steeringMessageId: null,
              },
            ],
          );
          assert.equal(messages.rows[2]?.id, messageId);

          const events = await admin.query<{ event_kind: string }>(
            `SELECT event_kind FROM oao.product_events
            WHERE aggregate_id = $1 AND event_kind = 'run.steering_applied'`,
            [runId],
          );
          assert.equal(events.rowCount, 1);
        },
      );

      // 2. Steer with cancelPendingApprovals: true denies pending approval after Flue dispatch and finishes in same run.
      await t.test(
        "cancelPendingApprovals denies pending approvals after queuing steer and unblocks the run",
        async () => {
          const session = await seedSession(admin, "approval-steer", versionId);
          const runId = await seedRun(
            admin,
            session,
            "approval-steer",
            "scenario-approval-steer: release ORD-900",
          );
          await wake(running, runId, "admit");

          const approvalId = await waitFor("pending approval", async () => {
            const row = await admin.query<{ id: string }>(
              `SELECT id FROM oao.approvals WHERE run_id = $1 AND status = 'pending'`,
              [runId],
            );
            return row.rows[0]?.id;
          });

          const { steeringId } = await seedSteeringMessage(
            admin,
            session,
            runId,
            {
              label: "approval-steer-msg",
              message: "Abort release and send credit note",
              cancelPendingApprovals: true,
            },
          );
          await wake(running, runId, "steer", {
            steeringMessageId: steeringId,
          });

          const finalRun = await waitFor(
            "approval-steered run completed",
            async () => {
              const row = await admin.query<{ state: string }>(
                "SELECT state FROM oao.runs WHERE id = $1",
                [runId],
              );
              return row.rows[0]?.state === "completed"
                ? row.rows[0]
                : undefined;
            },
          );
          assert.equal(finalRun.state, "completed");

          const approvalRow = await admin.query<{ status: string }>(
            "SELECT status FROM oao.approvals WHERE id = $1",
            [approvalId],
          );
          assert.equal(approvalRow.rows[0]?.status, "denied");

          const steerRow = await admin.query<{ state: string }>(
            "SELECT state FROM oao.run_steering_messages WHERE id = $1",
            [steeringId],
          );
          assert.equal(steerRow.rows[0]?.state, "applied");

          const reply = await admin.query<{ redacted_content: string }>(
            `SELECT redacted_content FROM oao.messages
            WHERE run_id = $1 AND role = 'assistant'
            ORDER BY created_at DESC LIMIT 1`,
            [runId],
          );
          assert.equal(
            reply.rows[0]?.redacted_content,
            "Release aborted; sending credit note.",
          );
        },
      );

      // 3. Interrupt run (queue_priority = 1) jumps ahead of an already-queued follow-up run (queue_priority = 0).
      await t.test(
        "interrupt run runs ahead of an already-queued follow-up run without dropping it",
        async () => {
          const session = await seedSession(admin, "priority-order", versionId);
          const gate = prepareToolGate("priority-hold");
          const runA = await seedRun(
            admin,
            session,
            "priority-a",
            "scenario-priority-initial: run A",
            0,
          );
          await wake(running, runA, "admit");
          await gate.started;

          // Queue follow-up run B (priority 0) while A is running.
          const runB = await seedRun(
            admin,
            session,
            "priority-b",
            "scenario-priority-initial: priority-queued-followup",
            0,
          );
          await wake(running, runB, "admit");

          // Confirm B stayed queued (did not fail or steal the thread head).
          const runBState = await admin.query<{ state: string }>(
            "SELECT state FROM oao.runs WHERE id = $1",
            [runB],
          );
          assert.equal(runBState.rows[0]?.state, "queued");

          // Cancel A and insert interrupt run C (priority 1).
          await withTenantTransaction(admin, tenant, async (tx) => {
            await tx.query("SELECT oao.request_run_cancellation($1,$2,$3)", [
              tenant.organizationId,
              tenant.projectId,
              runA,
            ]);
          });
          const runC = await seedRun(
            admin,
            session,
            "priority-c",
            "scenario-priority-initial: priority-interrupt-run",
            1,
          );
          await wake(running, runA, "cancel");
          await wake(running, runC, "admit");
          gate.release();

          // Wait for all three runs to settle.
          const settled = await waitFor(
            "all three priority runs settled",
            async () => {
              const rows = await admin.query<{
                id: string;
                state: string;
                admitted_at: Date | null;
                settled_at: Date | null;
              }>(
                `SELECT id, state, admitted_at, settled_at FROM oao.runs WHERE id = ANY($1::uuid[])`,
                [[runA, runB, runC]],
              );
              if (
                rows.rows.every((row) =>
                  ["completed", "cancelled", "failed", "timed_out"].includes(
                    row.state,
                  ),
                )
              )
                return rows.rows;
              return undefined;
            },
          );

          const byId = new Map(settled.map((row) => [row.id, row]));
          assert.equal(byId.get(runA)?.state, "cancelled");
          assert.equal(byId.get(runC)?.state, "completed");
          assert.equal(byId.get(runB)?.state, "completed");
          assert.ok(byId.get(runC)?.admitted_at);
          assert.ok(byId.get(runB)?.admitted_at);
          assert.ok(
            byId.get(runC)!.admitted_at!.getTime() <=
              byId.get(runB)!.admitted_at!.getTime(),
            "interrupt run C (priority 1) must be admitted before queued run B (priority 0)",
          );
        },
      );

      // 4. Settlement race promotes an unapplied steering message with on_settled = 'create_run'.
      await t.test(
        "promotes a steering message to a new run when target run has already settled",
        async () => {
          const session = await seedSession(admin, "settled-race", versionId);
          const runId = await seedRun(
            admin,
            session,
            "settled-race",
            "scenario-settled-race: quick",
          );
          await wake(running, runId, "admit");
          await waitFor("initial run completed", async () => {
            const row = await admin.query<{ state: string }>(
              "SELECT state FROM oao.runs WHERE id = $1",
              [runId],
            );
            return row.rows[0]?.state === "completed" ? true : undefined;
          });

          const { steeringId } = await seedSteeringMessage(
            admin,
            session,
            runId,
            {
              label: "settled-race-msg",
              message: "scenario-settled-race: Late steering instruction",
              onSettled: "create_run",
            },
          );
          await wake(running, runId, "steer", {
            steeringMessageId: steeringId,
          });

          const promotedRunId = await waitFor("steering promoted", async () => {
            const row = await admin.query<{
              state: string;
              promoted_run_id: string | null;
            }>(
              "SELECT state, promoted_run_id FROM oao.run_steering_messages WHERE id = $1",
              [steeringId],
            );
            return row.rows[0]?.state === "promoted" &&
              row.rows[0]?.promoted_run_id
              ? row.rows[0].promoted_run_id
              : undefined;
          });

          const promotedRun = await waitFor(
            "promoted run completed",
            async () => {
              const row = await admin.query<{ state: string }>(
                "SELECT state FROM oao.runs WHERE id = $1",
                [promotedRunId],
              );
              return row.rows[0]?.state === "completed"
                ? row.rows[0]
                : undefined;
            },
          );
          assert.equal(promotedRun.state, "completed");

          const promotedReply = await admin.query<{ redacted_content: string }>(
            `SELECT redacted_content FROM oao.messages
            WHERE run_id = $1 AND role = 'assistant'`,
            [promotedRunId],
          );
          assert.equal(
            promotedReply.rows[0]?.redacted_content,
            "Handled promoted steering run.",
          );
        },
      );

      // 5. Concurrent admit race: a lower-priority admit wake defers to a higher-priority eligible run on an empty thread.
      await t.test(
        "lower-priority admit wake defers to an eligible interrupt run on an empty thread",
        async () => {
          const session = await seedSession(admin, "admit-defer", versionId);
          const lowPriorityRun = await seedRun(
            admin,
            session,
            "defer-low",
            "scenario-priority-initial: priority-queued-followup",
            0,
          );
          const highPriorityRun = await seedRun(
            admin,
            session,
            "defer-high",
            "scenario-priority-initial: priority-interrupt-run",
            1,
          );

          // Only wake the lower-priority run first; it must stand down and wake
          // the higher-priority run so highPriorityRun runs and settles first.
          await wake(running, lowPriorityRun, "admit");

          const settled = await waitFor(
            "both deferred runs settled",
            async () => {
              const rows = await admin.query<{
                id: string;
                state: string;
                admitted_at: Date | null;
              }>(
                `SELECT id, state, admitted_at FROM oao.runs WHERE id = ANY($1::uuid[])`,
                [[lowPriorityRun, highPriorityRun]],
              );
              if (rows.rows.every((row) => row.state === "completed"))
                return rows.rows;
              return undefined;
            },
          );

          const byId = new Map(settled.map((row) => [row.id, row]));
          assert.ok(byId.get(highPriorityRun)?.admitted_at);
          assert.ok(byId.get(lowPriorityRun)?.admitted_at);
          assert.ok(
            byId.get(highPriorityRun)!.admitted_at!.getTime() <=
              byId.get(lowPriorityRun)!.admitted_at!.getTime(),
            "high-priority run must be admitted before lower-priority run even when low-priority wake fires first",
          );
        },
      );

      // 6. Replaying a steer wake with cancelPendingApprovals: true never denies
      //    approvals created after the steering message was already dispatched.
      await t.test(
        "replayed steer wake does not deny approvals created after initial dispatch",
        async () => {
          const session = await seedSession(
            admin,
            "replay-approval-steer",
            versionId,
          );
          const gate = prepareToolGate("replay-approval-hold");
          const runId = await seedRun(
            admin,
            session,
            "replay-approval-steer",
            "scenario-replay-approval-steer: hold turn boundary",
          );
          await wake(running, runId, "admit");
          await gate.started;

          // Seed approval 1 BEFORE the steer is dispatched.
          const toolCall1 = randomUUID();
          const approval1 = randomUUID();
          await admin.query(
            `INSERT INTO oao.tool_calls (
               organization_id,project_id,id,run_id,tool_name,owner,stage,safe_arguments
             ) VALUES ($1,$2,$3,$4,'platform.release','platform','platform_ready','{"order":"ORD-1"}'::jsonb)`,
            [tenant.organizationId, tenant.projectId, toolCall1, runId],
          );
          await admin.query(
            `INSERT INTO oao.approvals (
               organization_id,project_id,id,run_id,tool_call_id,status,summary,expires_at
             ) VALUES ($1,$2,$3,$4,$5,'pending','Approval 1',clock_timestamp() + interval '1 hour')`,
            [
              tenant.organizationId,
              tenant.projectId,
              approval1,
              runId,
              toolCall1,
            ],
          );

          const { steeringId } = await seedSteeringMessage(
            admin,
            session,
            runId,
            {
              label: "replay-approval-msg",
              message: "Change course without denying future approvals",
              cancelPendingApprovals: true,
            },
          );
          await wake(running, runId, "steer", {
            steeringMessageId: steeringId,
          });

          // Confirm approval 1 was denied and steer is dispatched with dispatched_at set.
          const afterFirst = await admin.query<{
            status: string;
          }>("SELECT status FROM oao.approvals WHERE id = $1", [approval1]);
          assert.equal(afterFirst.rows[0]?.status, "denied");
          const steerMeta = await admin.query<{
            state: string;
            dispatched_at: Date | null;
          }>(
            "SELECT state, dispatched_at FROM oao.run_steering_messages WHERE id = $1",
            [steeringId],
          );
          assert.equal(steerMeta.rows[0]?.state, "dispatched");
          assert.ok(steerMeta.rows[0]?.dispatched_at);

          // Seed approval 2 AFTER the steer has already been dispatched, then replay the wake.
          const toolCall2 = randomUUID();
          const approval2 = randomUUID();
          await admin.query(
            `INSERT INTO oao.tool_calls (
               organization_id,project_id,id,run_id,tool_name,owner,stage,safe_arguments
             ) VALUES ($1,$2,$3,$4,'platform.release','platform','platform_ready','{"order":"ORD-2"}'::jsonb)`,
            [tenant.organizationId, tenant.projectId, toolCall2, runId],
          );
          await admin.query(
            `INSERT INTO oao.approvals (
               organization_id,project_id,id,run_id,tool_call_id,status,summary,expires_at
             ) VALUES ($1,$2,$3,$4,$5,'pending','Approval 2',clock_timestamp() + interval '1 hour')`,
            [
              tenant.organizationId,
              tenant.projectId,
              approval2,
              runId,
              toolCall2,
            ],
          );

          await wake(
            running,
            runId,
            "steer",
            { steeringMessageId: steeringId },
            `steer:${runId}:${steeringId}:replay`,
          );

          const afterReplay = await admin.query<{ status: string }>(
            "SELECT status FROM oao.approvals WHERE id = $1",
            [approval2],
          );
          assert.equal(
            afterReplay.rows[0]?.status,
            "pending",
            "replayed steer wake must not deny approvals created after initial dispatch",
          );

          gate.release();
          await waitFor("replay-approval run settled", async () => {
            const row = await admin.query<{ state: string }>(
              "SELECT state FROM oao.runs WHERE id = $1",
              [runId],
            );
            return row.rows[0]?.state === "completed" ? true : undefined;
          });
        },
      );

      // 7. Standalone unjoined steering submission is rejected by useAgentStart before
      //    mutating OAO state (O1), and a late steer wake reconciles stale Flue receipts
      //    even after the steering record is already promoted (S1).
      await t.test(
        "rejects standalone unjoined steer execution in useAgentStart and neutralizes late Flue rows",
        async () => {
          const session = await seedSession(
            admin,
            "unjoined-steer-guard",
            versionId,
          );
          const runId = await seedRun(
            admin,
            session,
            "unjoined-steer-guard",
            "scenario-settled-race: quick",
          );
          await wake(running, runId, "admit");
          await waitFor("host run settled in Flue and OAO", async () => {
            const row = await admin.query<{ state: string }>(
              "SELECT state FROM oao.runs WHERE id = $1",
              [runId],
            );
            return row.rows[0]?.state === "completed" ? true : undefined;
          });

          // Simulate the O1 window where Flue has no active host submission on
          // the thread while OAO's run/dispatch row is still `running`/`dispatched`.
          const priorDispatch = await admin.query<{
            flue_conversation_id: string;
            flue_instance_uid: string;
            snapshot_hash: Buffer;
          }>(
            `SELECT flue_conversation_id, flue_instance_uid, snapshot_hash
               FROM oao.runtime_dispatches WHERE run_id = $1`,
            [runId],
          );
          const d0 = priorDispatch.rows[0]!;
          const hostRunId = await seedRun(
            admin,
            session,
            "unjoined-steer-host",
            "Host run whose Flue submission already settled",
          );
          await admin.query(
            `UPDATE oao.runs SET state = 'running', admitted_at = clock_timestamp() WHERE id = $1`,
            [hostRunId],
          );
          await admin.query(
            `INSERT INTO oao.runtime_dispatches (
               organization_id,project_id,run_id,thread_id,admission_key,
               request_hash,snapshot_hash,state,fence,flue_conversation_id,
               flue_submission_id,flue_instance_uid,flue_accepted_at,deadline_at
             ) VALUES (
               $1,$2,$3,$4,$5,decode(repeat('11',32),'hex'),$6,'admitted',1,
               $7,'sub_already_settled_host',$8,clock_timestamp(),
               clock_timestamp() + interval '5 minutes'
             )`,
            [
              tenant.organizationId,
              tenant.projectId,
              hostRunId,
              session.threadId,
              `admit:${hostRunId}`,
              d0.snapshot_hash,
              d0.flue_conversation_id,
              d0.flue_instance_uid,
            ],
          );

          const { steeringId } = await seedSteeringMessage(
            admin,
            session,
            hostRunId,
            {
              label: "unjoined-steer-o1",
              message: "Must never run standalone in Flue",
            },
          );
          await wake(running, hostRunId, "steer", {
            steeringMessageId: steeringId,
          });

          const steerRow = await admin.query<{
            flue_submission_id: string | null;
          }>(
            "SELECT flue_submission_id FROM oao.run_steering_messages WHERE id = $1",
            [steeringId],
          );
          const steerSubId = steerRow.rows[0]?.flue_submission_id;
          assert.ok(steerSubId, "steer dispatch recorded flue_submission_id");

          // Flue starts the unjoined submission standalone; useAgentStart must reject it
          // without marking the steer applied or inserting a user message.
          const settledFlue = await waitFor(
            "standalone steering submission rejected by useAgentStart",
            async () => {
              const row = await admin.query<{
                status: string;
                joined_into: string | null;
                error: string | null;
              }>(
                `SELECT status, joined_into, error FROM flue_agent_submissions
                  WHERE submission_id = $1`,
                [steerSubId],
              );
              return row.rows[0]?.status === "settled"
                ? row.rows[0]
                : undefined;
            },
          );
          assert.equal(settledFlue.joined_into, null);
          assert.match(
            settledFlue.error ?? "",
            /did not join its target host submission/u,
          );

          const afterO1Steer = await admin.query<{ state: string }>(
            "SELECT state FROM oao.run_steering_messages WHERE id = $1",
            [steeringId],
          );
          assert.equal(afterO1Steer.rows[0]?.state, "dispatched");
          const leakedMessages = await admin.query(
            "SELECT 1 FROM oao.messages WHERE steering_message_id = $1",
            [steeringId],
          );
          assert.equal(leakedMessages.rowCount, 0);

          // S1: Settle hostRunId, mark steering record already promoted,
          // reset the Flue row to queued (simulating a late unjoined Flue receipt),
          // and confirm a steer wake neutralizes it even though state is promoted.
          await admin.query(
            `UPDATE oao.runs SET state = 'completed', settled_at = clock_timestamp() WHERE id = $1`,
            [hostRunId],
          );
          await admin.query(
            `UPDATE oao.runtime_dispatches SET state = 'settled' WHERE run_id = $1`,
            [hostRunId],
          );
          const promotedRunId = await seedRun(
            admin,
            session,
            "unjoined-steer-promoted",
            "Promoted replacement",
          );
          await admin.query(
            `UPDATE oao.run_steering_messages
                SET state = 'promoted', promoted_run_id = $2
              WHERE id = $1`,
            [steeringId, promotedRunId],
          );
          await admin.query(
            `UPDATE flue_agent_submissions
                SET status = 'queued', joined_into = NULL, attempt_id = NULL,
                    canonical_ready_at = NULL, input_applied_at = NULL,
                    started_at = NULL, settled_at = NULL, error = NULL,
                    owner_id = NULL, lease_expires_at = 0
              WHERE submission_id = $1`,
            [steerSubId],
          );

          await wake(
            running,
            hostRunId,
            "steer",
            { steeringMessageId: steeringId },
            `steer:${hostRunId}:${steeringId}:late-reconcile`,
          );

          const neutralized = await admin.query<{
            status: string;
            error: string | null;
          }>(
            `SELECT status, error FROM flue_agent_submissions WHERE submission_id = $1`,
            [steerSubId],
          );
          assert.equal(neutralized.rows[0]?.status, "settled");
          assert.match(neutralized.rows[0]?.error ?? "", /superseded/u);

          // Concurrent Flue claim race (Sol R2 #2): force a transaction to hold
          // the row lock while transitioning `queued -> running`, then verify
          // `reconcileFlueSteeringSubmission` observes `running` atomically and
          // sets `abort_requested_at`.
          await admin.query(
            `UPDATE flue_agent_submissions
                SET status = 'queued', joined_into = NULL, attempt_id = NULL,
                    canonical_ready_at = NULL, input_applied_at = NULL,
                    started_at = NULL, settled_at = NULL, error = NULL,
                    abort_requested_at = NULL, owner_id = NULL, lease_expires_at = 0
              WHERE submission_id = $1`,
            [steerSubId],
          );
          const locker = await admin.connect();
          let reconcilePromise: Promise<"joined" | "unjoined"> | undefined;
          try {
            await locker.query("BEGIN");
            await locker.query(
              `SELECT status FROM flue_agent_submissions
                WHERE submission_id = $1 FOR UPDATE`,
              [steerSubId],
            );
            reconcilePromise = runtimeTesting.reconcileFlueSteeringSubmission(
              admin,
              steerSubId,
              "sub_already_settled_host",
            );
            // Give reconcile a moment to block on the FOR UPDATE row lock.
            await new Promise((resolve) => setTimeout(resolve, 40));
            // Simulate Flue concurrently claiming the queued row as standalone running.
            await locker.query(
              `UPDATE flue_agent_submissions
                  SET status = 'running', attempt_id = 'attempt_concurrent_claim',
                      started_at = $2, owner_id = 'worker-race',
                      lease_expires_at = $3
                WHERE submission_id = $1`,
              [steerSubId, Date.now(), Date.now() + 60_000],
            );
            await locker.query("COMMIT");
          } catch (error) {
            await locker.query("ROLLBACK").catch(() => undefined);
            throw error;
          } finally {
            locker.release();
          }
          assert.equal(await reconcilePromise, "unjoined");
          const afterRace = await admin.query<{
            status: string;
            abort_requested_at: string | null;
          }>(
            `SELECT status, abort_requested_at FROM flue_agent_submissions
              WHERE submission_id = $1`,
            [steerSubId],
          );
          assert.equal(afterRace.rows[0]?.status, "running");
          assert.ok(
            afterRace.rows[0]?.abort_requested_at !== null,
            "reconcileFlueSteeringSubmission must set abort_requested_at when Flue claims the row concurrently",
          );
          // Settle the synthetic test row cleanly so worker shutdown sees no active row.
          await admin.query(
            `UPDATE flue_agent_submissions
                SET status = 'settled', settled_at = $2,
                    error = 'Test cleanup'
              WHERE submission_id = $1`,
            [steerSubId, Date.now()],
          );
        },
      );

      // Stop the primary worker first so the single-connection worker owns
      // every Flue submission, steer wake, and settlement on its own pool.
      await worker.stop();
      worker = undefined;

      // 8. Pool-size=1 regression test (Sol R2 #1): steering dispatch and
      //    settlement with pending steering must complete cleanly with
      //    DATABASE_POOL_MAX=1 (no nested pool acquisitions).
      await t.test(
        "steering dispatch and settlement with pending steering succeed under DATABASE_POOL_MAX=1",
        async () => {
          const singlePoolWorker = await startRuntimeWorker({
            databaseUrl,
            listen: false,
            env: {
              ...process.env,
              DATABASE_POOL_MAX: "1",
              OAO_RUNTIME_SERVICE_PRINCIPAL_ID: service,
            },
            fakeResponses: Array.from({ length: 16 }, () => respond),
            platformTools,
          });
          try {
            // 8a. Live mid-run steer on a 1-connection pool.
            const session = await seedSession(admin, "pool-max-1", versionId);
            const gate = prepareToolGate("live-steer");
            const runId = await seedRun(
              admin,
              session,
              "pool-max-1",
              "scenario-live-steer: check EUR rate",
            );
            await wake(singlePoolWorker, runId, "admit");
            await gate.started;

            const { steeringId } = await seedSteeringMessage(
              admin,
              session,
              runId,
              { label: "pool-max-1-msg", message: "Switch to CHF instead" },
            );
            await wake(singlePoolWorker, runId, "steer", {
              steeringMessageId: steeringId,
            });
            gate.release();

            await waitFor("pool-max-1 steered run completed", async () => {
              const row = await admin.query<{ state: string }>(
                "SELECT state FROM oao.runs WHERE id = $1",
                [runId],
              );
              return row.rows[0]?.state === "completed" ? true : undefined;
            });
            const steerRow = await admin.query<{ state: string }>(
              "SELECT state FROM oao.run_steering_messages WHERE id = $1",
              [steeringId],
            );
            assert.equal(steerRow.rows[0]?.state, "applied");

            // 8b. Settlement reconciling an unapplied pending steering row on a 1-connection pool.
            const settleSession = await seedSession(
              admin,
              "pool-max-1-settle",
              versionId,
            );
            const settleGate = prepareToolGate("live-steer");
            const settleRunId = await seedRun(
              admin,
              settleSession,
              "pool-max-1-settle",
              "scenario-live-steer: check EUR rate",
            );
            await wake(singlePoolWorker, settleRunId, "admit");
            await settleGate.started;

            // Insert a queued steering row WITHOUT waking steer so settlement
            // itself must reconcile & promote it under DATABASE_POOL_MAX=1.
            const { steeringId: pendingSteerId } = await seedSteeringMessage(
              admin,
              settleSession,
              settleRunId,
              {
                label: "pool-max-1-settle-msg",
                message: "scenario-settled-race: Late steering instruction",
                onSettled: "create_run",
              },
            );
            settleGate.release();

            const promotedRunId = await waitFor(
              "pool-max-1 pending steer promoted by settlement",
              async () => {
                const row = await admin.query<{
                  state: string;
                  promoted_run_id: string | null;
                }>(
                  "SELECT state, promoted_run_id FROM oao.run_steering_messages WHERE id = $1",
                  [pendingSteerId],
                );
                return row.rows[0]?.state === "promoted" &&
                  row.rows[0]?.promoted_run_id
                  ? row.rows[0].promoted_run_id
                  : undefined;
              },
            );
            await waitFor("pool-max-1 promoted run completed", async () => {
              const row = await admin.query<{ state: string }>(
                "SELECT state FROM oao.runs WHERE id = $1",
                [promotedRunId],
              );
              return row.rows[0]?.state === "completed" ? true : undefined;
            });
          } finally {
            await singlePoolWorker.stop();
          }
        },
      );
    } finally {
      for (const release of toolRelease.values()) release();
      await worker?.stop();
      await admin.end();
    }
  },
);
