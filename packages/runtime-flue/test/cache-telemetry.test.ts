import assert from "node:assert/strict";
import test from "node:test";
import {
  createAssistantMessageEventStream,
  normalizeContext,
  type Provider,
} from "@earendil-works/pi-ai";
import type { FlueExecutionContext, FlueObservation } from "@flue/runtime";
import type { PgPool } from "@oao/db-postgres";
import {
  createDeterministicModelProvider,
  fauxAssistantMessage,
  withModelCallTimeout,
} from "@oao/models-openrouter";
import { PostgresWakeQueue } from "@oao/queue-postgres";
import { RuntimeProjection, runtimeTesting } from "../src/index.js";

function telemetryDatabase() {
  let lastModelInvocationAt: Date | null = null;
  let sessionSummaryWrites = 0;
  let failNextInsert = false;
  const invocations = new Map<
    string,
    {
      readonly attempt: number;
      readonly pricingSnapshot: Record<string, unknown>;
    }
  >();

  const client = {
    async query(sql: string, values: readonly unknown[] = []) {
      if (
        sql.includes("MAX(attempt)") &&
        sql.includes("last_model_invocation_at")
      ) {
        return {
          rows: [
            {
              attempt: String(invocations.size + 1),
              last_model_invocation_at: lastModelInvocationAt,
            },
          ],
          rowCount: 1,
        };
      }
      if (sql.includes("INSERT INTO oao.model_invocations")) {
        if (failNextInsert) {
          failNextInsert = false;
          throw new Error("transient insert failure");
        }
        const id = String(values[2]);
        if (invocations.has(id)) return { rows: [], rowCount: 0 };
        const attempt = invocations.size + 1;
        invocations.set(id, {
          attempt,
          pricingSnapshot: structuredClone(
            values[18] as Record<string, unknown>,
          ),
        });
        return { rows: [{ attempt: String(attempt) }], rowCount: 1 };
      }
      if (sql.includes("INSERT INTO oao.session_summaries")) {
        sessionSummaryWrites += 1;
        const candidate = values[8] as Date | null;
        if (
          candidate instanceof Date &&
          (lastModelInvocationAt === null ||
            candidate.getTime() > lastModelInvocationAt.getTime())
        ) {
          lastModelInvocationAt = candidate;
        }
        return { rows: [], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    },
    release() {},
  };

  const pool = {
    async connect() {
      return client;
    },
    async query() {
      return {
        rows: [
          {
            organization_id: "org-1",
            project_id: "project-1",
            run_id: "run-cache-telemetry",
          },
        ],
      };
    },
  } as unknown as PgPool;

  return {
    projection: new RuntimeProjection(pool, new PostgresWakeQueue(pool)),
    invocations,
    get lastModelInvocationAt() {
      return lastModelInvocationAt;
    },
    get sessionSummaryWrites() {
      return sessionSummaryWrites;
    },
    failNextInsert() {
      failNextInsert = true;
    },
  };
}

function turnObservation(input: {
  readonly turnId: string;
  readonly eventIndex: number;
  readonly completedAt: string;
  readonly durationMs: number;
  readonly isError?: boolean;
  readonly usage?: {
    readonly input: number;
    readonly output: number;
    readonly cacheRead: number;
    readonly cacheWrite: number;
  };
}): Extract<FlueObservation, { type: "turn" }> {
  return {
    v: 3,
    type: "turn",
    eventIndex: input.eventIndex,
    timestamp: input.completedAt,
    conversationId: "conversation-1",
    submissionId: "submission-1",
    turnId: input.turnId,
    purpose: "agent",
    durationMs: input.durationMs,
    isError: input.isError ?? false,
    request: {
      requestedModel: "anthropic/claude-sonnet-4.6",
      providerId: "anthropic",
      providerName: "Anthropic",
      api: "anthropic-messages",
      input: { systemPrompt: "System", messages: [], tools: [] },
    },
    response: {
      finishReason: input.isError ? "error" : "stop",
      ...(input.usage
        ? {
            usage: {
              ...input.usage,
              totalTokens:
                input.usage.input +
                input.usage.output +
                input.usage.cacheRead +
                input.usage.cacheWrite,
              cost: {
                input: 0.0003,
                output: 0.00075,
                cacheRead: input.usage.cacheRead * 0.0000003,
                cacheWrite: input.usage.cacheWrite * 0.00000375,
                total:
                  0.0003 +
                  0.00075 +
                  input.usage.cacheRead * 0.0000003 +
                  input.usage.cacheWrite * 0.00000375,
              },
            },
          }
        : {}),
    },
  } as Extract<FlueObservation, { type: "turn" }>;
}

async function emitProviderCacheWrite(
  turnId: string,
  cacheWrite: number,
  cacheWrite1h: number,
): Promise<void> {
  const base = createDeterministicModelProvider().provider;
  const provider: Provider = {
    ...base,
    streamSimple: () => {
      const stream = createAssistantMessageEventStream();
      queueMicrotask(() => {
        const message = fauxAssistantMessage("ok");
        message.usage.cacheWrite = cacheWrite;
        message.usage.cacheWrite1h = cacheWrite1h;
        stream.push({ type: "done", reason: "stop", message });
        stream.end();
      });
      return stream;
    },
  };
  const model = base.getModels()[0]!;
  const wrapped = withModelCallTimeout(provider, 1_000);
  await runtimeTesting.withManagedPromptCacheScope(
    { type: "model", turnId },
    { instanceId: "instance-cache-telemetry" } as FlueExecutionContext,
    async () => {
      await wrapped
        .streamSimple(model, normalizeContext({ messages: [] }))
        .result();
    },
  );
}

test("carries provider cacheWrite1h and inter-call idle gaps through projectTurn with replay and rollback safety", async () => {
  const db = telemetryDatabase();
  runtimeTesting.rememberRunModelLimits("run-cache-telemetry", {
    contextWindow: 200_000,
    contextWindowSource: "preset",
    maxOutputTokens: 16_384,
    maxOutputTokensSource: "preset",
    presetLimitsId: null,
    promptCacheTtl: "1h",
  });

  // Turn 1: provider reports 5,000 of 6,000 cache-write tokens as 1h.
  await emitProviderCacheWrite("turn-cache-1", 6_000, 5_000);
  await db.projection["project"](
    turnObservation({
      turnId: "turn-cache-1",
      eventIndex: 1,
      completedAt: "2026-11-04T12:00:02.000Z",
      durationMs: 2_000,
      usage: { input: 100, output: 50, cacheRead: 0, cacheWrite: 6_000 },
    }),
  );

  const firstId = runtimeTesting.eventUuid(
    "turn:run-cache-telemetry:turn-cache-1",
  );
  const firstInvocation = db.invocations.get(firstId);
  assert.ok(firstInvocation);
  assert.equal(firstInvocation.pricingSnapshot.cacheWriteTtl, "1h");
  assert.equal(firstInvocation.pricingSnapshot.cacheWrite1hTokens, 5_000);
  assert.equal(firstInvocation.pricingSnapshot.cacheWrite5mTokens, 1_000);
  assert.equal(firstInvocation.pricingSnapshot.cacheHitGapMs, undefined);
  assert.equal(
    db.lastModelInvocationAt?.toISOString(),
    "2026-11-04T12:00:02.000Z",
  );
  assert.equal(db.sessionSummaryWrites, 1);

  // Turn 2: starts 15 minutes (900,000 ms) after Turn 1 completed and hits cache.
  const turn2 = turnObservation({
    turnId: "turn-cache-2",
    eventIndex: 2,
    completedAt: "2026-11-04T12:15:04.000Z",
    durationMs: 2_000,
    usage: { input: 80, output: 40, cacheRead: 5_000, cacheWrite: 0 },
  });
  await db.projection["project"](turn2);

  const secondId = runtimeTesting.eventUuid(
    "turn:run-cache-telemetry:turn-cache-2",
  );
  const secondInvocation = db.invocations.get(secondId);
  assert.ok(secondInvocation);
  assert.equal(secondInvocation.pricingSnapshot.cacheHitGapMs, 900_000);
  assert.equal(
    db.lastModelInvocationAt?.toISOString(),
    "2026-11-04T12:15:04.000Z",
  );
  assert.equal(db.sessionSummaryWrites, 2);

  // Replaying Turn 2 must not duplicate the invocation or update session_summaries.
  await db.projection["project"](turn2);
  assert.equal(db.invocations.size, 2);
  assert.equal(db.sessionSummaryWrites, 2);

  // Turn 3: a transient DB error rolls back before commit; the retry must keep
  // the observed 1h/5m write split instead of losing it on the first attempt.
  await emitProviderCacheWrite("turn-cache-3", 6_000, 4_000);
  const turn3 = turnObservation({
    turnId: "turn-cache-3",
    eventIndex: 3,
    completedAt: "2026-11-04T12:16:05.000Z",
    durationMs: 1_000,
    usage: { input: 50, output: 30, cacheRead: 5_000, cacheWrite: 6_000 },
  });
  db.failNextInsert();
  await assert.rejects(
    () => db.projection["project"](turn3),
    /transient insert failure/u,
  );
  await db.projection["project"](turn3);

  const thirdId = runtimeTesting.eventUuid(
    "turn:run-cache-telemetry:turn-cache-3",
  );
  const thirdInvocation = db.invocations.get(thirdId);
  assert.ok(thirdInvocation);
  assert.equal(thirdInvocation.pricingSnapshot.cacheWrite1hTokens, 4_000);
  assert.equal(thirdInvocation.pricingSnapshot.cacheWrite5mTokens, 2_000);
  assert.equal(thirdInvocation.pricingSnapshot.cacheHitGapMs, 60_000);

  // Turn 4: a failed call with no usage must not advance last_model_invocation_at.
  await db.projection["project"](
    turnObservation({
      turnId: "turn-cache-4",
      eventIndex: 4,
      completedAt: "2026-11-04T12:40:00.000Z",
      durationMs: 500,
      isError: true,
    }),
  );
  assert.equal(
    db.lastModelInvocationAt?.toISOString(),
    "2026-11-04T12:16:05.000Z",
  );
});
