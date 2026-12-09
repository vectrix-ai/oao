import assert from "node:assert/strict";
import { fork, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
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
  RunId,
  SessionId,
  ThreadId,
} from "@oao/domain";
import {
  fauxAssistantMessage,
  fauxToolCall,
  type FauxResponseStep,
} from "@oao/models-openrouter";
import { PostgresWakeQueue } from "@oao/queue-postgres";
import { startRuntimeWorker, type RuntimeWorkerHandle } from "../src/main.js";

const databaseUrl = process.env.DATABASE_URL;
const testAdminDatabaseUrl =
  process.env.OAO_TEST_ADMIN_DATABASE_URL ?? databaseUrl;

function uuid(label: string): string {
  const bytes = createHash("sha256").update(label).digest().subarray(0, 16);
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function stableJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  return `{${Object.entries(value as Record<string, unknown>)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, nested]) => `${JSON.stringify(key)}:${stableJson(nested)}`)
    .join(",")}}`;
}

const tenant = {
  organizationId: uuid("repeated-restart-org") as OrganizationId,
  projectId: uuid("repeated-restart-project") as ProjectId,
};
const scope = [tenant.organizationId, tenant.projectId] as const;
const human = uuid("repeated-restart-human") as PrincipalId;
const service = "00000000-0000-4000-8000-000000000099" as PrincipalId;

const approvedTool = {
  schemaVersion: 1,
  name: "caller.approved",
  description: "Approval-gated tool",
  owner: "caller",
  approval: "always",
  inputSchema: {
    type: "object",
    properties: { query: { type: "string" } },
    required: ["query"],
    additionalProperties: false,
  },
  outputSchema: {
    type: "object",
    properties: { ok: { type: "boolean" } },
    required: ["ok"],
    additionalProperties: false,
  },
};

function startChildWorker(url: string): Promise<ChildProcess> {
  const childPath = fileURLToPath(
    new URL("./repeated-restart-child.ts", import.meta.url),
  );
  return new Promise((resolve, reject) => {
    const child = fork(childPath, [], {
      execArgv: ["--import", "tsx"],
      env: { ...process.env, DATABASE_URL: url },
      stdio: ["ignore", "pipe", "pipe", "ipc"],
    });
    let stderr = "";
    child.stderr?.on("data", (chunk) => {
      stderr += String(chunk);
    });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`Timed out starting child worker: ${stderr}`));
    }, 30_000);
    child.once("message", (message) => {
      if ((message as { type?: string }).type === "ready") {
        clearTimeout(timer);
        resolve(child);
      }
    });
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      reject(
        new Error(
          `Child worker exited before ready (code=${code}, signal=${signal}): ${stderr}`,
        ),
      );
    });
  });
}

function stopChildWorker(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("Timed out stopping child worker"));
    }, 15_000);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
    child.kill("SIGTERM");
  });
}

async function waitFor<T extends Record<string, unknown>>(
  pool: PgPool,
  query: string,
  values: readonly unknown[],
  predicate: (rows: readonly T[]) => boolean,
  timeoutMs = 20_000,
): Promise<readonly T[]> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const result = await pool.query<T>(query, [...values]);
    if (predicate(result.rows)) return result.rows;
    if (Date.now() >= deadline)
      throw new Error(
        `Condition timed out for query ${query}: last=${JSON.stringify(result.rows)}`,
      );
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

async function seedSkillRun(
  pool: PgPool,
  skillVersionId: string,
  agentVersionId: string,
  label: string,
): Promise<{ runId: RunId; threadId: ThreadId; sessionId: SessionId }> {
  const threadId = uuid(`repeated-restart:${label}:thread`) as ThreadId;
  const sessionId = uuid(`repeated-restart:${label}:session`) as SessionId;
  const runId = uuid(`repeated-restart:${label}:run`) as RunId;
  await pool.query(
    "INSERT INTO oao.threads (organization_id,project_id,id,title) VALUES ($1,$2,$3,$4)",
    [...scope, threadId, label],
  );
  await pool.query(
    "INSERT INTO oao.sessions (organization_id,project_id,id,thread_id,agent_version_id) VALUES ($1,$2,$3,$4,$5)",
    [...scope, sessionId, threadId, agentVersionId],
  );
  await pool.query(
    `INSERT INTO oao.session_skill_bindings (
       organization_id,project_id,session_id,agent_version_id,skill_version_id,skill_name
     ) VALUES ($1,$2,$3,$4,$5,'approval-skill')`,
    [...scope, sessionId, agentVersionId, skillVersionId],
  );
  await pool.query(
    `INSERT INTO oao.runs (
       organization_id,project_id,id,thread_id,session_id,agent_version_id,
       created_by_principal_id,idempotency_key,input_public
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [
      ...scope,
      runId,
      threadId,
      sessionId,
      agentVersionId,
      human,
      `key:${label}`,
      { message: `repeated-restart ${label}` },
    ],
  );
  return { runId, threadId, sessionId };
}

test(
  "waiting_for_approval runs recover and settle across repeated worker restarts",
  { skip: databaseUrl ? false : "DATABASE_URL is required", timeout: 90_000 },
  async () => {
    assert.ok(databaseUrl);
    assert.ok(testAdminDatabaseUrl);
    const admin = createPool(testAdminDatabaseUrl);
    let child: ChildProcess | undefined;
    let worker: RuntimeWorkerHandle | undefined;
    try {
      // Ensure migrations are applied before seeding.
      const bootstrap = await startRuntimeWorker({
        databaseUrl,
        listen: false,
        backgroundWakes: false,
        eventWebhooks: false,
        fakeResponses: [],
      });
      await bootstrap.dispose();

      await admin.query(
        "INSERT INTO oao.organizations (id,slug,name) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING",
        [tenant.organizationId, "repeated-restart-org", "Repeated Restart Org"],
      );
      await admin.query(
        "INSERT INTO oao.projects (organization_id,id,slug,name) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING",
        [...scope, "repeated-restart-proj", "Repeated Restart Project"],
      );
      for (const [id, kind, subject] of [
        [human, "human", "human:repeated-restart"],
        [service, "service", `oao-runtime-worker:${service}`],
      ] as const) {
        await admin.query(
          `INSERT INTO oao.principals (organization_id,project_id,id,kind,subject,scopes)
           VALUES ($1,$2,$3,$4,$5,ARRAY['*']::text[]) ON CONFLICT DO NOTHING`,
          [...scope, id, kind, subject],
        );
      }

      const skillId = uuid("repeated-restart-skill");
      const skillVersionId = uuid("repeated-restart-skill-v1");
      const instructions = "Follow approval-skill instructions.";
      const canonicalSkill = {
        schemaVersion: 1,
        name: "approval-skill",
        description: "Skill required to render ManagedAgent.",
        instructions,
        metadata: {},
        files: [],
      };
      await admin.query(
        `INSERT INTO oao.skills (
           organization_id,project_id,id,skill_key,display_name,created_by_principal_id
         ) VALUES ($1,$2,$3,'approval-skill','Approval skill',$4) ON CONFLICT DO NOTHING`,
        [...scope, skillId, human],
      );
      await admin.query(
        `INSERT INTO oao.skill_versions (
           organization_id,project_id,id,skill_id,version,skill_name,description,
           instructions,metadata,content_hash,total_bytes,created_by_principal_id
         ) VALUES ($1,$2,$3,$4,1,'approval-skill',$5,$6,'{}'::jsonb,$7,$8,$9)
         ON CONFLICT DO NOTHING`,
        [
          ...scope,
          skillVersionId,
          skillId,
          canonicalSkill.description,
          instructions,
          createHash("sha256").update(stableJson(canonicalSkill)).digest(),
          Buffer.byteLength(instructions),
          human,
        ],
      );
      await admin.query(
        `INSERT INTO oao.skill_version_lifecycle (
           organization_id,project_id,skill_version_id,status,updated_by_principal_id
         ) VALUES ($1,$2,$3,'active',$4) ON CONFLICT DO NOTHING`,
        [...scope, skillVersionId, human],
      );
      await admin.query(
        "UPDATE oao.skills SET latest_version_id=$4 WHERE organization_id=$1 AND project_id=$2 AND id=$3",
        [...scope, skillId, skillVersionId],
      );

      const agentId = uuid("repeated-restart-agent");
      const agentVersionId = uuid("repeated-restart-agent-v1");
      const config = {
        systemPrompt: "Use caller.approved.",
        modelPreset: "local-default",
        tools: [approvedTool],
        skillVersionIds: [skillVersionId],
        sandbox: {
          enabled: false,
          provider: "test-daytona",
          network: "none",
          capabilities: [],
        },
        limits: { maxTurns: 8, timeoutMs: 60_000 },
      };
      await admin.query(
        `INSERT INTO oao.agent_definitions (organization_id,project_id,id,agent_key,name)
         VALUES ($1,$2,$3,'repeated-restart-agent','Repeated restart agent') ON CONFLICT DO NOTHING`,
        [...scope, agentId],
      );
      await admin.query(
        `INSERT INTO oao.agent_versions (
           organization_id,project_id,id,agent_definition_id,version,config,content_hash,
           created_by_principal_id
         ) VALUES ($1,$2,$3,$4,1,$5,$6,$7) ON CONFLICT DO NOTHING`,
        [
          ...scope,
          agentVersionId,
          agentId,
          config,
          createHash("sha256").update(JSON.stringify(config)).digest(),
          human,
        ],
      );

      // Seed two runs that will pause in waiting_for_approval on Child Worker 1.
      const expiringRun = await seedSkillRun(
        admin,
        skillVersionId,
        agentVersionId,
        "expire-after-two-restarts",
      );
      const timedOutRun = await seedSkillRun(
        admin,
        skillVersionId,
        agentVersionId,
        "flue-settled-during-startup",
      );

      const queue = new PostgresWakeQueue(admin);
      child = await startChildWorker(databaseUrl);
      for (const fixture of [expiringRun, timedOutRun]) {
        await withTenantTransaction(admin, tenant, (tx) =>
          queue.enqueue(tx, {
            ...tenant,
            id: uuid(`admit:${fixture.runId}`),
            runId: fixture.runId,
            dispatchKey: `admit:${fixture.runId}`,
            kind: "admit",
            payload: { reason: "repeated_restart_test" },
          }),
        );
      }

      // Wait for both runs to reach waiting_for_approval with pending approvals.
      for (const fixture of [expiringRun, timedOutRun]) {
        await waitFor(
          admin,
          `SELECT r.state::text AS state, a.status::text AS approval_status
             FROM oao.runs r
             JOIN oao.approvals a
               ON a.organization_id=r.organization_id
              AND a.project_id=r.project_id
              AND a.run_id=r.id
            WHERE r.organization_id=$1 AND r.project_id=$2 AND r.id=$3`,
          [...scope, fixture.runId],
          (rows) =>
            rows[0]?.state === "waiting_for_approval" &&
            rows[0]?.approval_status === "pending",
        );
      }

      // Restart #1: stop Child 1 and start Child 2 so reconcile:<runId> runs
      // and completes for both runs.
      await stopChildWorker(child);
      child = undefined;
      child = await startChildWorker(databaseUrl);
      for (const fixture of [expiringRun, timedOutRun]) {
        await waitFor(
          admin,
          `SELECT state::text AS state FROM oao.runtime_wake_jobs
            WHERE organization_id=$1 AND project_id=$2 AND dispatch_key=$3`,
          [...scope, `reconcile:${fixture.runId}`],
          (rows) => rows[0]?.state === "completed",
        );
      }
      await stopChildWorker(child);
      child = undefined;

      // Fast-forward both Flue leases so Restart #2 reconciles immediately at
      // startup. For run 1, expire the 24h approval; for run 2, also expire
      // Flue's 48h durability timeout so Flue force-settles it during startup
      // reconciliation (which previously fired before projection.start() while
      // reconcile:<runId> was already completed).
      const dispatches = await admin.query<{
        run_id: string;
        flue_submission_id: string;
      }>(
        `SELECT run_id, flue_submission_id FROM oao.runtime_dispatches
          WHERE organization_id=$1 AND project_id=$2 AND run_id=ANY($3::uuid[])`,
        [...scope, [expiringRun.runId, timedOutRun.runId]],
      );
      const submissionByRun = new Map(
        dispatches.rows.map((row) => [row.run_id, row.flue_submission_id]),
      );
      const expiringSubmission = submissionByRun.get(expiringRun.runId);
      const timedOutSubmission = submissionByRun.get(timedOutRun.runId);
      assert.ok(expiringSubmission);
      assert.ok(timedOutSubmission);

      await admin.query(
        "UPDATE flue_agent_submissions SET lease_expires_at = 1 WHERE submission_id = ANY($1::text[])",
        [[expiringSubmission, timedOutSubmission]],
      );
      await admin.query(
        "UPDATE oao.approvals SET expires_at = clock_timestamp() - interval '1 second' WHERE organization_id=$1 AND project_id=$2 AND run_id=$3",
        [...scope, expiringRun.runId],
      );
      await admin.query(
        "UPDATE flue_agent_submissions SET timeout_at = 1 WHERE submission_id = $1",
        [timedOutSubmission],
      );
      await admin.query(
        "UPDATE oao.runtime_dispatches SET timeout_requested_at = clock_timestamp() WHERE organization_id=$1 AND project_id=$2 AND run_id=$3",
        [...scope, timedOutRun.runId],
      );

      // Restart #2: fresh worker with empty in-memory Skill registry and
      // already-completed reconcile:<runId> wakes for both runs.
      const fakeResponse: FauxResponseStep = (context) => {
        if (context.messages.some((message) => message.role === "toolResult"))
          return fauxAssistantMessage("finished:repeated-restart");
        return fauxAssistantMessage(
          [fauxToolCall("caller.approved", { query: "repeated-restart" })],
          { stopReason: "toolUse" },
        );
      };
      worker = await startRuntimeWorker({
        databaseUrl,
        listen: false,
        eventWebhooks: false,
        env: {
          ...process.env,
          OAO_RUNTIME_SERVICE_PRINCIPAL_ID: service,
        },
        fakeResponses: Array.from({ length: 16 }, () => fakeResponse),
      });

      // Run 1: Skill was pre-warmed before Flue reconciled, approval expired,
      // tool returned approval_expired, and the run completed cleanly.
      await waitFor(
        admin,
        "SELECT state::text AS state, settled_at FROM oao.runs WHERE organization_id=$1 AND project_id=$2 AND id=$3",
        [...scope, expiringRun.runId],
        (rows) =>
          rows[0]?.state === "completed" && rows[0]?.settled_at !== null,
      );
      const expiredApproval = await admin.query<{ status: string }>(
        "SELECT status::text AS status FROM oao.approvals WHERE organization_id=$1 AND project_id=$2 AND run_id=$3",
        [...scope, expiringRun.runId],
      );
      assert.equal(expiredApproval.rows[0]?.status, "expired");

      // Run 2: Flue settled it during startup reconciliation; projection and
      // direct recovery tracking settled oao.runs instead of stranding it in
      // waiting_for_approval forever.
      await waitFor(
        admin,
        "SELECT state::text AS state, settled_at FROM oao.runs WHERE organization_id=$1 AND project_id=$2 AND id=$3",
        [...scope, timedOutRun.runId],
        (rows) => rows[0]?.state === "failed" && rows[0]?.settled_at !== null,
      );
      const closedApproval = await admin.query<{ status: string }>(
        "SELECT status::text AS status FROM oao.approvals WHERE organization_id=$1 AND project_id=$2 AND run_id=$3",
        [...scope, timedOutRun.runId],
      );
      assert.equal(closedApproval.rows[0]?.status, "expired");

      const remainingHeads = await admin.query<{ run_id: string }>(
        "SELECT run_id FROM oao.thread_admission_heads WHERE organization_id=$1 AND project_id=$2 AND run_id=ANY($3::uuid[])",
        [...scope, [expiringRun.runId, timedOutRun.runId]],
      );
      assert.equal(remainingHeads.rowCount, 0);
    } finally {
      if (child) await stopChildWorker(child).catch(() => undefined);
      if (worker) await worker.dispose().catch(() => undefined);
      await admin.end();
    }
  },
);
