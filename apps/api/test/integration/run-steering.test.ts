import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { DevelopmentAuthAdapter } from "@oao/auth-core";
import { createPool, migrate, type PgPool } from "@oao/db-postgres";
import {
  brandedId,
  type AuthorizationScope,
  type OrganizationId,
  type Principal,
  type PrincipalId,
  type ProjectId,
} from "@oao/domain";
import {
  isApprovedCatalogModel,
  listApprovedModelCatalog,
} from "@oao/models-openrouter";
import { ProviderCredentialCipher } from "@oao/provider-credentials";
import { createApiApp } from "../../src/app.js";
import {
  PostgresRuntimeCommandPort,
  type RuntimeCommand,
  type RuntimeCommandPort,
} from "../../src/runtime-commands.js";
import { PostgresApiStore } from "../../src/store.js";

const databaseUrl = process.env.DATABASE_URL;
const principal: Principal = {
  id: brandedId<PrincipalId>("00000000-0000-4000-8000-00000000e103"),
  organizationId: brandedId<OrganizationId>(
    "00000000-0000-4000-8000-00000000e101",
  ),
  projectId: brandedId<ProjectId>("00000000-0000-4000-8000-00000000e102"),
  kind: "human",
  subject: "run-steering-user",
  scopes: new Set<AuthorizationScope>(["*"]),
};
const projectPath = `/v1/projects/${principal.projectId}`;
const presetKey = "run-steering-model-v1";
const sandbox = {
  enabled: false,
  provider: "daytona-primary",
  network: "none",
  capabilities: [],
} as const;

class RecordingRuntimeCommands implements RuntimeCommandPort {
  readonly commands: RuntimeCommand[] = [];
  enqueue(_tx: unknown, command: RuntimeCommand): Promise<void> {
    this.commands.push(command);
    return Promise.resolve();
  }
}

function write(
  body: Readonly<Record<string, unknown>>,
  idempotencyKey: string = randomUUID(),
): RequestInit {
  return {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "idempotency-key": idempotencyKey,
    },
    body: JSON.stringify(body),
  };
}

function buildApp(
  pool: PgPool,
  commands: RuntimeCommandPort,
  scopes: readonly AuthorizationScope[] = ["*"],
) {
  return createApiApp({
    store: new PostgresApiStore(pool, "run-steering-pepper"),
    auth: new DevelopmentAuthAdapter({
      principal: { ...principal, scopes: new Set<AuthorizationScope>(scopes) },
    }),
    runtimeCommands: commands,
    credentialCipher: new ProviderCredentialCipher(Buffer.alloc(32, 9)),
    modelCatalog: {
      deploymentPresets: [],
      listCatalog: (input) => listApprovedModelCatalog(input?.providerType),
      isApprovedModel: isApprovedCatalogModel,
    },
  });
}

test(
  "session run delivery modes and run message steering API contracts",
  { skip: databaseUrl ? false : "DATABASE_URL is required" },
  async (t) => {
    assert.ok(databaseUrl);
    const pool = createPool(databaseUrl);
    await migrate(pool);
    t.after(() => pool.end());

    await pool.query(
      `SELECT oao.bootstrap_project(
        $1,'run-steering-org','Run steering organization',
        $2,'run-steering-proj','Run steering project',$3,$4,'development'
      )`,
      [
        principal.organizationId,
        principal.projectId,
        principal.id,
        principal.subject,
      ],
    );

    const commands = new RecordingRuntimeCommands();
    const app = buildApp(pool, commands);

    // Create a model provider + preset + agent so we can start sessions.
    const providerRes = await app.request(
      `${projectPath}/model-providers`,
      write({
        key: "run-steering-openrouter",
        providerType: "openrouter",
        displayName: "Steer Test OpenRouter",
        apiKey: "sk-or-v1-steering-test-key",
      }),
    );
    assert.equal(providerRes.status, 201, await providerRes.clone().text());
    const provider = (await providerRes.json()) as { id: string };

    const catalogModel = listApprovedModelCatalog("openrouter")[0];
    assert.ok(catalogModel);
    const presetRes = await app.request(
      `${projectPath}/model-presets`,
      write({
        key: presetKey,
        displayName: "Steering test model",
        providerId: provider.id,
        model: catalogModel.model,
      }),
    );
    assert.equal(presetRes.status, 201, await presetRes.clone().text());

    const agentRes = await app.request(
      `${projectPath}/agents`,
      write({
        key: "steering-agent",
        name: "Steering Agent",
        config: {
          systemPrompt: "Follow user instructions.",
          modelPreset: presetKey,
          tools: [],
          sandbox,
          limits: { maxTurns: 8, timeoutMs: 60_000 },
        },
      }),
    );
    assert.equal(agentRes.status, 201, await agentRes.clone().text());
    const agent = (await agentRes.json()) as {
      id: string;
      latestVersionId: string;
    };

    const createSession = async (title: string, initialMessage: string) => {
      const res = await app.request(
        `${projectPath}/sessions`,
        write({ agentId: agent.id, title, initialMessage }),
      );
      assert.equal(res.status, 201, await res.clone().text());
      return (await res.json()) as {
        id: string;
        threadId: string;
        latestRunId: string;
      };
    };

    // 1. Default mode ("reject") still returns 409 while a run is active.
    const s1 = await createSession("Reject and steer session", "Initial task");
    const rejected = await app.request(
      `${projectPath}/sessions/${s1.id}/runs`,
      write({ message: "Should conflict" }),
    );
    assert.equal(rejected.status, 409);

    // 2. mode: "steer" attaches to the active run and returns the run + steeringMessage.
    const steerKey = randomUUID();
    const steeredRes = await app.request(
      `${projectPath}/sessions/${s1.id}/runs`,
      write({ message: "Switch to CHF", mode: "steer" }, steerKey),
    );
    assert.equal(steeredRes.status, 202, await steeredRes.clone().text());
    const steeredBody = (await steeredRes.json()) as {
      id: string;
      steeringMessage: {
        id: string;
        runId: string;
        mode: string;
        onSettled: string;
        state: string;
        waitingOn: string | null;
        redactedContent: string;
      };
    };
    assert.equal(steeredBody.id, s1.latestRunId);
    assert.equal(steeredBody.steeringMessage.runId, s1.latestRunId);
    assert.equal(steeredBody.steeringMessage.mode, "steer");
    assert.equal(steeredBody.steeringMessage.onSettled, "create_run");
    assert.equal(steeredBody.steeringMessage.state, "queued");
    assert.equal(steeredBody.steeringMessage.waitingOn, null);
    assert.equal(steeredBody.steeringMessage.redactedContent, "Switch to CHF");

    const steerCmd = commands.commands.find(
      (cmd) =>
        cmd.kind === "steer" &&
        cmd.dispatchKey ===
          `steer:${s1.latestRunId}:${steeredBody.steeringMessage.id}`,
    );
    assert.ok(steerCmd, "steer wake command should be enqueued");

    // 3. Session detail includes steeringMessages by default and with transcript/pendingWork,
    //    and omits it with include=none or include=runs.
    const detailAll = (await (
      await app.request(`${projectPath}/sessions/${s1.id}`)
    ).json()) as { steeringMessages?: readonly { id: string }[] };
    assert.equal(detailAll.steeringMessages?.length, 1);
    assert.equal(
      detailAll.steeringMessages?.[0]?.id,
      steeredBody.steeringMessage.id,
    );

    const detailRunsOnly = (await (
      await app.request(`${projectPath}/sessions/${s1.id}?include=runs`)
    ).json()) as Record<string, unknown>;
    assert.equal("steeringMessages" in detailRunsOnly, false);

    const detailNone = (await (
      await app.request(`${projectPath}/sessions/${s1.id}?include=none`)
    ).json()) as Record<string, unknown>;
    assert.equal("steeringMessages" in detailNone, false);

    // 4. mode: "queue" appends a follow-up run without cancelling the active run.
    const queuedRes = await app.request(
      `${projectPath}/sessions/${s1.id}/runs`,
      write({ message: "Queued follow-up", mode: "queue" }),
    );
    assert.equal(queuedRes.status, 202, await queuedRes.clone().text());
    const queuedRun = (await queuedRes.json()) as {
      id: string;
      state: string;
      interruptedRunId?: string;
    };
    assert.notEqual(queuedRun.id, s1.latestRunId);
    assert.equal(queuedRun.state, "queued");
    assert.equal(queuedRun.interruptedRunId, undefined);

    // 5. mode: "interrupt" requires run:cancel scope, cancels the active run,
    //    and creates a high-priority replacement run (queue_priority = 1).
    const submitOnlyApp = buildApp(pool, commands, ["run:create"]);
    const forbiddenInterrupt = await submitOnlyApp.request(
      `${projectPath}/sessions/${s1.id}/runs`,
      write({ message: "Urgent stop", mode: "interrupt" }),
    );
    assert.equal(forbiddenInterrupt.status, 403);

    const interruptRes = await app.request(
      `${projectPath}/sessions/${s1.id}/runs`,
      write({ message: "Urgent stop", mode: "interrupt" }),
    );
    assert.equal(interruptRes.status, 202, await interruptRes.clone().text());
    const interruptRun = (await interruptRes.json()) as {
      id: string;
      state: string;
      interruptedRunId?: string;
    };
    assert.equal(interruptRun.state, "queued");
    assert.equal(interruptRun.interruptedRunId, s1.latestRunId);

    const priorityCheck = await pool.query<{
      id: string;
      queue_priority: number;
    }>(`SELECT id, queue_priority FROM oao.runs WHERE id = ANY($1::uuid[])`, [
      [queuedRun.id, interruptRun.id],
    ]);
    const byId = new Map(
      priorityCheck.rows.map((row) => [row.id, row.queue_priority]),
    );
    assert.equal(byId.get(queuedRun.id), 0);
    assert.equal(byId.get(interruptRun.id), 1);

    // The pre-admission cancellation of s1.latestRunId also cancelled its queued steering message.
    const steerAfterCancel = await pool.query<{ state: string }>(
      `SELECT state FROM oao.run_steering_messages WHERE id = $1`,
      [steeredBody.steeringMessage.id],
    );
    assert.equal(steerAfterCancel.rows[0]?.state, "cancelled");

    // 6. POST /runs/:runId/messages: approval waitingOn detection + cancelPendingApprovals scope check.
    const s2 = await createSession("Approval steer session", "Do gated work");
    const toolCallId = randomUUID();
    const approvalId = randomUUID();
    await pool.query(
      `UPDATE oao.runs SET state = 'running', admitted_at = clock_timestamp() WHERE id = $1`,
      [s2.latestRunId],
    );
    await pool.query(
      `UPDATE oao.runs SET state = 'waiting_for_approval' WHERE id = $1`,
      [s2.latestRunId],
    );
    await pool.query(
      `INSERT INTO oao.tool_calls (
         organization_id,project_id,id,run_id,tool_name,owner,stage,safe_arguments
       ) VALUES ($1,$2,$3,$4,'platform.release','platform','platform_ready','{}'::jsonb)`,
      [
        principal.organizationId,
        principal.projectId,
        toolCallId,
        s2.latestRunId,
      ],
    );
    await pool.query(
      `INSERT INTO oao.approvals (
         organization_id,project_id,id,run_id,tool_call_id,status,summary,expires_at
       ) VALUES ($1,$2,$3,$4,$5,'pending','Release order',clock_timestamp() + interval '1 hour')`,
      [
        principal.organizationId,
        principal.projectId,
        approvalId,
        s2.latestRunId,
        toolCallId,
      ],
    );

    // Without cancelPendingApprovals: succeeds and reports waitingOn: "approval".
    const msgIdem = randomUUID();
    const waitingSteerRes = await app.request(
      `${projectPath}/runs/${s2.latestRunId}/messages`,
      write({ message: "Hold on, check order 2 instead." }, msgIdem),
    );
    assert.equal(
      waitingSteerRes.status,
      202,
      await waitingSteerRes.clone().text(),
    );
    const waitingSteer = (await waitingSteerRes.json()) as {
      id: string;
      waitingOn: string | null;
      cancelPendingApprovals: boolean;
    };
    assert.equal(waitingSteer.waitingOn, "approval");
    assert.equal(waitingSteer.cancelPendingApprovals, false);

    // Idempotent replay returns the same steering message; mismatched body returns 409.
    const replayRes = await app.request(
      `${projectPath}/runs/${s2.latestRunId}/messages`,
      write({ message: "Hold on, check order 2 instead." }, msgIdem),
    );
    assert.equal(replayRes.status, 202);
    assert.equal(replayRes.headers.get("idempotency-replayed"), "true");
    assert.equal(
      ((await replayRes.json()) as { id: string }).id,
      waitingSteer.id,
    );

    const conflictReplay = await app.request(
      `${projectPath}/runs/${s2.latestRunId}/messages`,
      write({ message: "Different body" }, msgIdem),
    );
    assert.equal(conflictReplay.status, 409);

    // cancelPendingApprovals: true requires approval:resolve scope.
    const forbiddenApprove = await submitOnlyApp.request(
      `${projectPath}/runs/${s2.latestRunId}/messages`,
      write({
        message: "Abort approval and switch",
        cancelPendingApprovals: true,
      }),
    );
    assert.equal(forbiddenApprove.status, 403);

    const cancelApprovalSteerRes = await app.request(
      `${projectPath}/runs/${s2.latestRunId}/messages`,
      write({
        message: "Abort approval and switch",
        cancelPendingApprovals: true,
      }),
    );
    assert.equal(
      cancelApprovalSteerRes.status,
      202,
      await cancelApprovalSteerRes.clone().text(),
    );
    const cancelApprovalSteer = (await cancelApprovalSteerRes.json()) as {
      waitingOn: string | null;
      cancelPendingApprovals: boolean;
    };
    assert.equal(cancelApprovalSteer.waitingOn, null);
    assert.equal(cancelApprovalSteer.cancelPendingApprovals, true);

    // Dynamic waitingOn refresh: after approval resolves and a caller tool call
    // becomes pending, GET /sessions/:sessionId reflects the live wait state.
    await pool.query(
      `UPDATE oao.approvals SET status = 'approved', resolved_at = clock_timestamp() WHERE id = $1`,
      [approvalId],
    );
    const callerToolId = randomUUID();
    await pool.query(
      `INSERT INTO oao.tool_calls (
         organization_id,project_id,id,run_id,tool_name,owner,stage,safe_arguments
       ) VALUES ($1,$2,$3,$4,'caller.lookup','caller','caller_pending','{}'::jsonb)`,
      [
        principal.organizationId,
        principal.projectId,
        callerToolId,
        s2.latestRunId,
      ],
    );
    const refreshedS2 = (await (
      await app.request(`${projectPath}/sessions/${s2.id}`)
    ).json()) as {
      steeringMessages?: readonly { id: string; waitingOn: string | null }[];
    };
    const refreshedWaiting = refreshedS2.steeringMessages?.find(
      (entry) => entry.id === waitingSteer.id,
    );
    assert.equal(refreshedWaiting?.waitingOn, "tool_call");

    await pool.query(
      `UPDATE oao.tool_calls SET stage = 'result_committed' WHERE id = $1`,
      [callerToolId],
    );
    const clearedS2 = (await (
      await app.request(`${projectPath}/sessions/${s2.id}`)
    ).json()) as {
      steeringMessages?: readonly { id: string; waitingOn: string | null }[];
    };
    const clearedWaiting = clearedS2.steeringMessages?.find(
      (entry) => entry.id === waitingSteer.id,
    );
    assert.equal(clearedWaiting?.waitingOn, null);

    // 7. POST /runs/:runId/messages on a settled run: reject by default, create_run when requested.
    const s3 = await createSession("Settled steer session", "Quick work");
    await pool.query(
      `UPDATE oao.runs SET state = 'running', admitted_at = clock_timestamp() WHERE id = $1`,
      [s3.latestRunId],
    );
    await pool.query(
      `UPDATE oao.runs SET state = 'completed', settled_at = clock_timestamp() WHERE id = $1`,
      [s3.latestRunId],
    );
    const settledReject = await app.request(
      `${projectPath}/runs/${s3.latestRunId}/messages`,
      write({ message: "Too late" }),
    );
    assert.equal(settledReject.status, 409);

    const settledInterruptReject = await app.request(
      `${projectPath}/runs/${s3.latestRunId}/messages`,
      write({ message: "Late interrupt", mode: "interrupt" }),
    );
    assert.equal(settledInterruptReject.status, 409);

    const settledPromote = await app.request(
      `${projectPath}/runs/${s3.latestRunId}/messages`,
      write({ message: "Promote me", onSettled: "create_run" }),
    );
    assert.equal(
      settledPromote.status,
      202,
      await settledPromote.clone().text(),
    );
    const promotedBody = (await settledPromote.json()) as {
      state: string;
      promotedRunId: string | null;
      run?: { id: string; state: string };
    };
    assert.equal(promotedBody.state, "promoted");
    assert.ok(promotedBody.promotedRunId);
    assert.equal(promotedBody.run?.id, promotedBody.promotedRunId);
    assert.equal(promotedBody.run?.state, "queued");

    // 8. POST /runs/:runId/messages with mode: "interrupt" cancels target and creates priority run.
    const s4 = await createSession("Run message interrupt", "Start work");
    const runMsgInterruptForbidden = await submitOnlyApp.request(
      `${projectPath}/runs/${s4.latestRunId}/messages`,
      write({ message: "Interrupt via run messages", mode: "interrupt" }),
    );
    assert.equal(runMsgInterruptForbidden.status, 403);

    const runMsgInterrupt = await app.request(
      `${projectPath}/runs/${s4.latestRunId}/messages`,
      write({ message: "Interrupt via run messages", mode: "interrupt" }),
    );
    assert.equal(
      runMsgInterrupt.status,
      202,
      await runMsgInterrupt.clone().text(),
    );
    const runMsgInterruptBody = (await runMsgInterrupt.json()) as {
      state: string;
      mode: string;
      promotedRunId: string | null;
      run?: { id: string; state: string };
    };
    assert.equal(runMsgInterruptBody.mode, "interrupt");
    assert.equal(runMsgInterruptBody.state, "promoted");
    assert.equal(
      runMsgInterruptBody.run?.id,
      runMsgInterruptBody.promotedRunId,
    );

    // 9. Default reject still conflicts when a newer queued run was cancelled but an older run is active.
    const s5 = await createSession("Reject with active older run", "Run A");
    const queuedBRes = await app.request(
      `${projectPath}/sessions/${s5.id}/runs`,
      write({ message: "Queued B", mode: "queue" }),
    );
    assert.equal(queuedBRes.status, 202);
    const queuedB = (await queuedBRes.json()) as { id: string };
    const cancelBRes = await app.request(
      `${projectPath}/runs/${queuedB.id}/cancel`,
      write({}),
    );
    assert.equal(cancelBRes.status, 202);
    const rejectWhileAActive = await app.request(
      `${projectPath}/sessions/${s5.id}/runs`,
      write({ message: "Should still conflict" }),
    );
    assert.equal(rejectWhileAActive.status, 409);

    // 10. Interrupting a run and then calling POST /runs/:id/cancel uses distinct wake keys (no 409).
    const realWakeApp = buildApp(pool, new PostgresRuntimeCommandPort());
    const s6Res = await realWakeApp.request(
      `${projectPath}/sessions`,
      write({
        agentId: agent.id,
        title: "Repeated cancel after interrupt",
        initialMessage: "Start real wake run",
      }),
    );
    assert.equal(s6Res.status, 201);
    const s6 = (await s6Res.json()) as { id: string; latestRunId: string };
    const intRealRes = await realWakeApp.request(
      `${projectPath}/sessions/${s6.id}/runs`,
      write({ message: "Interrupt real wake run", mode: "interrupt" }),
    );
    assert.equal(intRealRes.status, 202, await intRealRes.clone().text());
    const cancelAfterIntRes = await realWakeApp.request(
      `${projectPath}/runs/${s6.latestRunId}/cancel`,
      write({}),
    );
    assert.equal(
      cancelAfterIntRes.status,
      202,
      await cancelAfterIntRes.clone().text(),
    );

    // 11. Deleting a promoted run cascades cleanly without FK/CHECK violation.
    assert.ok(promotedBody.promotedRunId);
    await pool.query("DELETE FROM oao.messages WHERE run_id = $1", [
      promotedBody.promotedRunId,
    ]);
    await pool.query("DELETE FROM oao.runs WHERE id = $1", [
      promotedBody.promotedRunId,
    ]);
    const deletedSteerCheck = await pool.query(
      "SELECT 1 FROM oao.run_steering_messages WHERE promoted_run_id = $1",
      [promotedBody.promotedRunId],
    );
    assert.equal(deletedSteerCheck.rowCount, 0);

    // 12. Same Idempotency-Key across different steering routes and across different callers does not collide.
    const s7 = await createSession("Scoped steering keys", "Run scoped");
    const sharedKey = "shared-steering-key-1";
    const route1Res = await app.request(
      `${projectPath}/sessions/${s7.id}/runs`,
      write({ message: "Via session runs", mode: "steer" }, sharedKey),
    );
    assert.equal(route1Res.status, 202, await route1Res.clone().text());
    const route2Res = await app.request(
      `${projectPath}/runs/${s7.latestRunId}/messages`,
      write({ message: "Via run messages", mode: "steer" }, sharedKey),
    );
    assert.equal(route2Res.status, 202, await route2Res.clone().text());

    const secondMemberRes = await app.request(
      `${projectPath}/members`,
      write({
        subject: "run-steering-user-2",
        role: "member",
        scopes: ["run:create", "run:read"],
      }),
    );
    assert.equal(
      secondMemberRes.status,
      201,
      await secondMemberRes.clone().text(),
    );
    const secondMember = (await secondMemberRes.json()) as {
      principalId?: string;
      id: string;
    };
    const secondPrincipalId = brandedId<PrincipalId>(
      secondMember.principalId ?? secondMember.id,
    );
    const secondCallerApp = createApiApp({
      store: new PostgresApiStore(pool, "run-steering-pepper"),
      auth: new DevelopmentAuthAdapter({
        principal: {
          ...principal,
          id: secondPrincipalId,
          subject: "run-steering-user-2",
          scopes: new Set<AuthorizationScope>(["run:create", "run:read"]),
        },
      }),
      runtimeCommands: commands,
    });
    const caller2Res = await secondCallerApp.request(
      `${projectPath}/runs/${s7.latestRunId}/messages`,
      write({ message: "From second caller", mode: "steer" }, sharedKey),
    );
    assert.equal(caller2Res.status, 202, await caller2Res.clone().text());

    // 13. A second session-level interrupt (or steer) while the admitted head run
    //     is draining cancellation preserves unrelated queued follow-up runs.
    const s8 = await createSession(
      "Draining interrupt head session",
      "Run A active",
    );
    await pool.query(
      `UPDATE oao.runs SET state = 'running', admitted_at = clock_timestamp() WHERE id = $1`,
      [s8.latestRunId],
    );
    await pool.query(
      `INSERT INTO oao.thread_admission_heads (
         organization_id,project_id,thread_id,run_id,admission_key,request_hash,state
       ) VALUES ($1,$2,$3,$4,$5,decode(repeat('00',32),'hex'),'admitted')`,
      [
        principal.organizationId,
        principal.projectId,
        s8.threadId,
        s8.latestRunId,
        `admit-head:${s8.latestRunId}`,
      ],
    );
    const queuedFollowupRes = await app.request(
      `${projectPath}/sessions/${s8.id}/runs`,
      write({ message: "Queued follow-up B", mode: "queue" }),
    );
    assert.equal(
      queuedFollowupRes.status,
      202,
      await queuedFollowupRes.clone().text(),
    );
    const queuedFollowup = (await queuedFollowupRes.json()) as { id: string };

    // First interrupt requests cancellation on draining head A.
    const firstIntRes = await app.request(
      `${projectPath}/sessions/${s8.id}/runs`,
      write({ message: "First interrupt", mode: "interrupt" }),
    );
    assert.equal(firstIntRes.status, 202, await firstIntRes.clone().text());
    const firstInt = (await firstIntRes.json()) as {
      id: string;
      interruptedRunId?: string;
    };
    assert.equal(firstInt.interruptedRunId, s8.latestRunId);

    // Second interrupt while A is still draining must still target A and leave B queued.
    const secondIntRes = await app.request(
      `${projectPath}/sessions/${s8.id}/runs`,
      write({ message: "Second interrupt", mode: "interrupt" }),
    );
    assert.equal(secondIntRes.status, 202, await secondIntRes.clone().text());
    const secondInt = (await secondIntRes.json()) as {
      id: string;
      interruptedRunId?: string;
    };
    assert.equal(secondInt.interruptedRunId, s8.latestRunId);

    // Steer while A is draining must not attach to queued follow-up B.
    const steerWhileDrainingRes = await app.request(
      `${projectPath}/sessions/${s8.id}/runs`,
      write({ message: "Steer while draining", mode: "steer" }),
    );
    assert.equal(
      steerWhileDrainingRes.status,
      202,
      await steerWhileDrainingRes.clone().text(),
    );
    const steerWhileDraining = (await steerWhileDrainingRes.json()) as {
      id: string;
      steeringMessage?: unknown;
    };
    assert.notEqual(steerWhileDraining.id, queuedFollowup.id);
    assert.equal(steerWhileDraining.steeringMessage, undefined);

    const followupState = await pool.query<{
      state: string;
      cancellation_requested_at: Date | null;
    }>(`SELECT state, cancellation_requested_at FROM oao.runs WHERE id = $1`, [
      queuedFollowup.id,
    ]);
    assert.equal(followupState.rows[0]?.state, "queued");
    assert.equal(followupState.rows[0]?.cancellation_requested_at, null);

    // 14. POST /runs/:runId/messages with mode: "interrupt" on a terminal run
    //     and onSettled: "create_run" creates a regular-priority run (queue_priority = 0).
    const terminalInterruptPromote = await app.request(
      `${projectPath}/runs/${s3.latestRunId}/messages`,
      write({
        message: "Interrupt after already settled",
        mode: "interrupt",
        onSettled: "create_run",
      }),
    );
    assert.equal(
      terminalInterruptPromote.status,
      202,
      await terminalInterruptPromote.clone().text(),
    );
    const terminalInterruptBody = (await terminalInterruptPromote.json()) as {
      promotedRunId: string | null;
    };
    assert.ok(terminalInterruptBody.promotedRunId);
    const terminalInterruptPriority = await pool.query<{
      queue_priority: number;
    }>(`SELECT queue_priority FROM oao.runs WHERE id = $1`, [
      terminalInterruptBody.promotedRunId,
    ]);
    assert.equal(terminalInterruptPriority.rows[0]?.queue_priority, 0);
  },
);
