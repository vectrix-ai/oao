import { randomUUID } from "node:crypto";
import type { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import {
  ChatCompletionRequestSchema,
  CompletionStatusSchema,
  ModelRoutingPolicySchema,
  ModelGenerationSettingsSchema,
  type ChatCompletionRequest,
  type CompletionSummary,
} from "@oao/contracts";
import {
  findModelPresetPrice,
  PROJECT_MODEL_PRESET_SQL,
  type PgClient,
} from "@oao/db-postgres";
import {
  isAuthorized,
  jsonbSafeText,
  modelCallCost,
  safeDiagnostic,
  type CompletionEvent,
  type CompletionPort,
  type ModelCallUsage,
  type Principal,
} from "@oao/domain";
import type { ProjectModelPresetInput } from "@oao/models-openrouter";
import { enqueueProblem } from "@oao/observability-sentry";
import * as v from "valibot";
import type { ApiContext, ApiDependencies, Variables } from "./app.js";
import { HttpApiError } from "./errors.js";
import { decodeListCursor, parseLimit } from "./http.js";

export type ChatPort = CompletionPort<
  ProjectModelPresetInput,
  ChatCompletionRequest
>;
const prefix = "/v1/projects/:projectId";
const openai = prefix + "/openai/v1";
export const isOpenAIPath = (path: string) =>
  /^\/v1\/projects\/[^/]+\/openai(?:\/|$)/u.test(path);

function errorBody(
  status: number,
  code: string,
  message: string,
  param: string | null = null,
) {
  const type =
    status === 401
      ? "authentication_error"
      : status === 403
        ? "permission_error"
        : status === 429
          ? "rate_limit_error"
          : status >= 500
            ? "api_error"
            : "invalid_request_error";
  return { error: { message, type, param, code } };
}
export function openAIError(
  status: number,
  code: string,
  message: string,
  param: string | null = null,
) {
  return Response.json(errorBody(status, code, message, param), {
    status,
    headers: {
      "cache-control": "no-store",
      ...(status === 504 ? { "x-should-retry": "false" } : {}),
      ...(status === 429 ? { "retry-after": "1" } : {}),
    },
  });
}
function unsupported(param: string) {
  return openAIError(
    400,
    "unsupported_parameter",
    `Unsupported or invalid parameter: ${param}`,
    param,
  );
}
const missingModel = () =>
  openAIError(404, "model_not_found", "Model preset not found", "model");

/** Start of the last user message: how the console names a stored call. */
function preview(messages: ChatCompletionRequest["messages"]) {
  const content = messages.findLast(({ role }) => role === "user")?.content;
  const text =
    typeof content === "string"
      ? content
      : content?.map((part) => part.text).join("");
  return text
    ? jsonbSafeText(
        [...text.slice(0, 1000).replace(/\s+/gu, " ").trim()]
          .slice(0, 120)
          .join(""),
      ) || null
    : null;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const dropNulls = (value: unknown): unknown =>
  isObject(value)
    ? Object.fromEntries(
        Object.entries(value).filter(([, item]) => item !== null),
      )
    : value;

/** OpenAI's optional fields are nullable, and clients send null for "unset". */
function withoutNulls(raw: unknown) {
  const body = dropNulls(raw);
  if (!isObject(body)) return body;
  if (Array.isArray(body.messages))
    body.messages = body.messages.map(dropNulls);
  if (body.stream_options) body.stream_options = dropNulls(body.stream_options);
  // The schema itself is the caller's data, so only its wrapper is cleaned.
  if (isObject(body.response_format) && body.response_format.json_schema)
    body.response_format = {
      ...body.response_format,
      json_schema: dropNulls(body.response_format.json_schema),
    };
  return body;
}

async function parseRequest(req: Request) {
  const limit = 1024 * 1024;
  if (
    !req.headers
      .get("content-type")
      ?.toLowerCase()
      .includes("application/json") ||
    !req.body
  )
    return openAIError(400, "invalid_request", "Expected a JSON body");
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  while (true) {
    const part = await reader.read();
    if (part.done) break;
    bytes += part.value.byteLength;
    if (bytes > limit) {
      void reader.cancel().catch(() => {});
      return openAIError(
        400,
        "request_too_large",
        "Request body exceeds 1 MiB",
      );
    }
    chunks.push(part.value);
  }
  try {
    const raw: unknown = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)),
    );
    const result = v.safeParse(ChatCompletionRequestSchema, withoutNulls(raw), {
      abortEarly: true,
    });
    if (!result.success) {
      const issue = result.issues[0];
      const path = v.getDotPath(issue) ?? "body";
      return unsupported(path);
    }
    // Reject unrepresentable or excessively nested JSON before opening a transaction.
    JSON.stringify(result.output);
    return result.output;
  } catch {
    return openAIError(400, "invalid_request", "Invalid JSON body");
  }
}

async function begin(
  tx: PgClient,
  actor: Principal,
  dependencies: ApiDependencies,
  request: ChatCompletionRequest,
) {
  const {
    rows: [row],
  } = await tx.query(
    PROJECT_MODEL_PRESET_SQL +
      " AND p.archived_at IS NULL AND c.archived_at IS NULL",
    [actor.organizationId, actor.projectId, request.model],
  );
  if (!row) return missingModel();
  if (!dependencies.credentialCipher || !dependencies.completions)
    throw new Error("Completions are not configured");
  const apiKey = dependencies.credentialCipher.decrypt(
    {
      ciphertext: row.encrypted_api_key,
      nonce: row.encryption_nonce,
      tag: row.encryption_tag,
      keyVersion: row.encryption_key_version,
    },
    {
      organizationId: actor.organizationId,
      providerId: row.provider_id,
      providerType: row.provider_type,
    },
  );
  const preset: ProjectModelPresetInput = {
    organizationId: actor.organizationId,
    projectId: actor.projectId,
    key: request.model,
    model: row.model,
    providerId: row.provider_id,
    providerType: row.provider_type,
    apiKey,
    credentialVersion: row.encryption_key_version,
    routing: v.parse(ModelRoutingPolicySchema, row.routing ?? {}),
    settings:
      row.settings == null
        ? null
        : v.parse(ModelGenerationSettingsSchema, row.settings),
    limits: {
      id: row.limits_id,
      contextWindow: row.context_window,
      maxOutputTokens: row.max_output_tokens,
      promptCacheTtl: row.prompt_cache_ttl,
    },
  };
  const call = dependencies.completions.prepare(preset, request);
  if ("unsupported" in call) return unsupported(call.unsupported);
  const id = randomUUID(),
    startedAt = new Date();
  const { messages, response_format, metadata, user, ...settings } = request;
  const keep = request.store !== false;
  const price = await findModelPresetPrice(tx, {
    organizationId: actor.organizationId,
    projectId: actor.projectId,
    modelPreset: request.model,
    at: startedAt,
  });
  await tx.query(
    `INSERT INTO oao.completions
 (organization_id,project_id,id,created_by_principal_id,model_preset,provider_model,streamed,format,content_stored,messages,response_format,settings,metadata,end_user,started_at,preview)
 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
    [
      actor.organizationId,
      actor.projectId,
      id,
      actor.id,
      request.model,
      preset.model,
      request.stream ?? false,
      response_format?.type ?? "text",
      keep,
      keep ? JSON.stringify(messages) : null,
      keep ? JSON.stringify(response_format) : null,
      keep ? JSON.stringify(settings) : null,
      keep ? JSON.stringify(metadata) : null,
      keep ? user : null,
      startedAt,
      keep ? preview(messages) : null,
    ],
  );
  return { id, startedAt, call, preset, price };
}

type Started = Exclude<Awaited<ReturnType<typeof begin>>, Response>;
interface Outcome {
  text: string;
  finishReason: "stop" | "length" | null;
  failureCode: string | null;
  usage: ModelCallUsage | null;
}
async function record(
  tx: PgClient,
  actor: Principal,
  started: Started,
  request: ChatCompletionRequest,
  outcome: Outcome,
) {
  const { id, startedAt, call, preset, price } = started;
  const { text, finishReason, failureCode, usage } = outcome;
  const pricing = usage
    ? modelCallCost(
        usage,
        preset.model,
        price,
        call.promptCacheTtl,
        call.catalogPrice,
        process.env.PI_CACHE_RETENTION === "long",
      )
    : null;
  const status =
    failureCode === "cancelled"
      ? "cancelled"
      : failureCode
        ? "failed"
        : "completed";
  const completedAt = new Date();
  let parsedJson: boolean | null = null;
  if (
    request.response_format &&
    request.response_format.type !== "text" &&
    (text || finishReason)
  ) {
    try {
      JSON.parse(text);
      parsedJson = true;
    } catch {
      parsedJson = false;
    }
  }
  const identity = [actor.organizationId, actor.projectId, id];
  const updated = await tx.query(
    `UPDATE oao.completions SET status=$4,finish_reason=$5,failure_code=$6,parsed_json=$7,output_text=$8,completed_at=$9
 WHERE organization_id=$1 AND project_id=$2 AND id=$3`,
    [
      ...identity,
      status,
      finishReason,
      failureCode,
      parsedJson,
      request.store === false ? null : jsonbSafeText(text),
      completedAt,
    ],
  );
  // A concurrent project purge may already have removed the request.
  if (!updated.rowCount)
    throw new HttpApiError("not_found", "Completion not found");
  await tx.query(
    `INSERT INTO oao.model_invocations
 (organization_id,project_id,id,origin,attempt,model_preset,created_by_principal_id,provider_key,model_key,status,input_tokens,output_tokens,cache_read_tokens,cache_write_tokens,cost_microunits,started_at,completed_at,usage_source,pricing_snapshot)
 VALUES ($1,$2,$3,'completion',1,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)`,
    [
      ...identity,
      request.model,
      actor.id,
      preset.providerType,
      preset.model,
      status,
      usage?.input,
      usage?.output,
      usage?.cacheRead ?? 0,
      usage?.cacheWrite ?? 0,
      pricing?.costMicrounits,
      startedAt,
      completedAt,
      usage ? "provider_reported" : "unavailable",
      pricing?.snapshot ?? {},
    ],
  );
  if (!usage || !pricing) return null;
  const prompt = usage.input + usage.cacheRead + usage.cacheWrite;
  return {
    prompt_tokens: prompt,
    completion_tokens: usage.output,
    total_tokens: prompt + usage.output,
    prompt_tokens_details: { cached_tokens: usage.cacheRead },
    cost: pricing.costMicrounits / 1_000_000,
  };
}

function providerMessage(message: string, secret: string) {
  return (
    message
      .replaceAll(secret, "[redacted]")
      .replace(
        /(?:Bearer\s+|(?:api[_-]?key|authorization|token|secret)["']?\s*[:=]\s*["']?(?:Bearer\s+)?)[^\s"',}]+|(?:sk-|oao_|xai-)[\w-]+/giu,
        "[redacted]",
      )
      .split(/[\r\n]/u)[0]!
      .slice(0, 512) || "Provider rejected the request"
  );
}

// Stop waiting even if the provider or downstream reader ignores cancellation.
async function interruptible<T>(signal: AbortSignal, work: Promise<T>) {
  signal.throwIfAborted();
  const aborted = Promise.withResolvers<never>();
  const cancel = () => aborted.reject(signal.reason);
  signal.addEventListener("abort", cancel, { once: true });
  try {
    return await Promise.race([work, aborted.promise]);
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}

async function execute(
  c: ApiContext,
  dependencies: ApiDependencies,
  actor: Principal,
  started: Started,
  request: ChatCompletionRequest,
  release: () => void,
) {
  const { id, startedAt, call, preset } = started;
  const disconnect = new AbortController();
  const timeout = AbortSignal.timeout(
    Math.min(dependencies.completionTimeoutMs ?? 240000, 240000),
  );
  const signal = AbortSignal.any([
    timeout,
    c.req.raw.signal,
    disconnect.signal,
    ...(dependencies.shutdown ? [dependencies.shutdown] : []),
  ]);
  const base = {
    id: "chatcmpl-" + id,
    created: Math.floor(startedAt.getTime() / 1000),
    model: request.model,
  };
  const outcome: Outcome = {
    text: "",
    finishReason: null,
    failureCode: null,
    usage: null,
  };
  const probabilities: unknown[] = [];
  let rejection: string | undefined;
  let iterator: AsyncIterator<CompletionEvent> | undefined;
  async function next() {
    try {
      signal.throwIfAborted();
      iterator ??= call.stream(signal)[Symbol.asyncIterator]();
      const event = await interruptible(signal, iterator.next());
      if (!event.done) return event.value;
    } catch {
      /* Provider exceptions may include raw request or credential data. */
    }
    return { type: "error" as const, usage: null };
  }
  const first = await next();
  const persist = () =>
    dependencies.store.transaction(actor, "completion:create", (tx) =>
      record(tx, actor, started, request, outcome),
    );
  const logprobs = (content: unknown[]) =>
    request.logprobs ? { content, refusal: null } : null;
  async function consume(send?: (choice: unknown) => Promise<void>) {
    let event: CompletionEvent = first;
    try {
      while (true) {
        if (event.type === "error") {
          outcome.usage = event.usage ?? outcome.usage;
          rejection = event.badRequest;
          break;
        }
        if (event.type === "done") {
          outcome.usage = event.usage ?? outcome.usage;
          outcome.finishReason = event.finishReason;
          break;
        }
        if (event.type === "text") {
          outcome.text += event.delta;
          outcome.usage = event.usage ?? outcome.usage;
          if (!send && event.logprobs) probabilities.push(...event.logprobs);
        }
        if (send)
          await interruptible(
            signal,
            send({
              index: 0,
              delta:
                event.type === "start"
                  ? { role: "assistant", content: "" }
                  : { content: event.delta },
              finish_reason: null,
              logprobs:
                event.type === "text" ? logprobs(event.logprobs ?? []) : null,
            }),
          );
        event = await next();
      }
    } catch {
      /* Aborted while writing a chunk. */
    }
    if (outcome.finishReason) {
      if (send)
        await interruptible(
          signal,
          send({
            index: 0,
            delta: {},
            finish_reason: outcome.finishReason,
            logprobs: null,
          }),
        ).catch(() => {});
      return;
    }
    const status = timeout.aborted ? 504 : rejection !== undefined ? 400 : 502;
    outcome.failureCode = timeout.aborted
      ? "timeout"
      : dependencies.shutdown?.aborted
        ? "shutdown"
        : signal.aborted
          ? "cancelled"
          : status === 400
            ? "provider_rejected"
            : "provider_error";
    return {
      status,
      code: outcome.failureCode,
      message:
        status === 504
          ? "Completion timed out"
          : status === 400
            ? providerMessage(rejection!, preset.apiKey)
            : "Model provider failed",
    };
  }
  if (!request.stream || first.type === "error") {
    const failure = await consume();
    const usage = await persist();
    if (failure)
      return openAIError(failure.status, failure.code, failure.message);
    return c.json({
      ...base,
      object: "chat.completion",
      choices: [
        {
          index: 0,
          message: { role: "assistant", content: outcome.text },
          finish_reason: outcome.finishReason,
          logprobs: logprobs(probabilities),
        },
      ],
      usage,
    });
  }
  c.header("X-Accel-Buffering", "no");
  const response = streamSSE(c, async (stream) => {
    stream.onAbort(() => disconnect.abort());
    // A stalled reader must not hold an admission slot past the deadline.
    // Leave room for an error frame when the client is still reading.
    const closeStalled = () =>
      setTimeout(() => {
        if (!stream.closed) stream.abort();
      }, 1000).unref();
    signal.addEventListener("abort", closeStalled, { once: true });
    const keepalive = setInterval(() => {
      void stream.write(": keepalive\n\n");
    }, 10000);
    const chunk = (choices: unknown[], usage?: unknown) =>
      stream.writeSSE({
        data: JSON.stringify({
          ...base,
          object: "chat.completion.chunk",
          choices,
          ...(request.stream_options?.include_usage
            ? { usage: usage ?? null }
            : {}),
        }),
      });
    try {
      const failure = await consume((choice) => chunk([choice]));
      const usage = await persist();
      if (failure) {
        await stream.writeSSE({
          data: JSON.stringify(
            errorBody(failure.status, failure.code, failure.message),
          ),
        });
        return;
      }
      if (request.stream_options?.include_usage) await chunk([], usage);
      await stream.writeSSE({ data: "[DONE]" });
    } catch (error) {
      const requestId = c.get("requestId");
      // The 200 is already sent, so the middleware that reports a 500 cannot.
      if (!(error instanceof HttpApiError))
        void enqueueProblem(
          dependencies.store.pool,
          actor,
          "api.internal_error",
          safeDiagnostic("api", openai + "/chat/completions", error),
          undefined,
          // Callers choose this header, and the column only takes UUIDs.
          v.is(v.pipe(v.string(), v.uuid()), requestId) ? requestId : undefined,
        );
      await stream.writeSSE({
        data: JSON.stringify(
          errorBody(500, "internal_error", "Unable to record completion"),
        ),
      });
    } finally {
      signal.removeEventListener("abort", closeStalled);
      clearInterval(keepalive);
      release();
    }
  });
  response.headers.set("Cache-Control", "no-store, no-transform");
  return response;
}

const statusSql =
  "CASE WHEN c.status='in_progress' AND c.started_at<now()-interval '5 minutes' THEN 'interrupted' ELSE c.status END";
const summarySql = `SELECT 'chatcmpl-'||c.id AS id,c.model_preset AS "modelPreset",c.provider_model AS "providerModel",
 ${statusSql} AS status,c.streamed,c.format,c.content_stored AS "contentStored",c.preview,
 c.started_at AS "startedAt",c.completed_at AS "completedAt",
 (m.input_tokens+m.cache_read_tokens+m.cache_write_tokens)::float8 AS "inputTokens",
 m.output_tokens::float8 AS "outputTokens",m.cost_microunits::float8 AS "costMicrounits"`;
const fromSql = ` FROM oao.completions c LEFT JOIN oao.model_invocations m
 ON m.organization_id=c.organization_id AND m.project_id=c.project_id AND m.id=c.id AND m.origin='completion'
 WHERE c.organization_id=$1 AND c.project_id=$2`;

export function registerCompletionRoutes(
  app: Hono<{ Variables: Variables }>,
  dependencies: ApiDependencies,
  assertProject: (c: ApiContext) => Principal,
  pagination: (
    items: CompletionSummary[],
    limit: number,
    dateKey: string,
  ) => unknown,
) {
  const { store } = dependencies;
  let active = 0;
  const models = async (c: ApiContext) => {
    const actor = assertProject(c);
    const id = c.req.param("id");
    return store.transaction(actor, "completion:create", async (tx) => {
      const result = await tx.query(
        `SELECT p.preset_key AS id,'model' AS object,floor(extract(epoch from p.created_at))::int AS created,'oao' AS owned_by
 FROM oao.project_model_presets p JOIN oao.project_model_providers c ON c.organization_id=p.organization_id AND c.id=p.provider_id
 WHERE p.organization_id=$1 AND p.project_id=$2 AND p.archived_at IS NULL AND c.archived_at IS NULL AND ($3::text IS NULL OR p.preset_key=$3)
 ORDER BY p.preset_key`,
        [actor.organizationId, actor.projectId, id],
      );
      if (id) return result.rows[0] ? c.json(result.rows[0]) : missingModel();
      return c.json({ object: "list", data: result.rows });
    });
  };
  app.get(openai + "/models", models);
  app.get(openai + "/models/:id", models);
  app.post(openai + "/chat/completions", async (c) => {
    const actor = assertProject(c);
    if (!isAuthorized(actor, "completion:create", actor))
      throw new HttpApiError("forbidden", "Missing completion:create scope");
    if (active >= (dependencies.completionConcurrency ?? 10))
      return openAIError(
        429,
        "rate_limit_exceeded",
        "Too many in-flight completions",
      );
    active++;
    let streaming = false;
    const release = () => {
      active--;
    };
    try {
      const request = await parseRequest(c.req.raw);
      if (request instanceof Response) return request;
      const started = await store.transaction(
        actor,
        "completion:create",
        (tx) => begin(tx, actor, dependencies, request),
      );
      if (started instanceof Response) return started;
      const response = await execute(
        c,
        dependencies,
        actor,
        started,
        request,
        release,
      );
      streaming = request.stream === true && response.status === 200;
      return response;
    } finally {
      if (!streaming) release();
    }
  });
  app.get(prefix + "/completions", async (c) => {
    const actor = assertProject(c);
    const { status, modelPreset, createdOn } = c.req.query();
    if (status !== undefined && !v.is(CompletionStatusSchema, status))
      throw new HttpApiError("bad_request", "Invalid status");
    if (
      createdOn !== undefined &&
      (!v.is(v.pipe(v.string(), v.isoDate()), createdOn) ||
        !Number.isFinite(Date.parse(createdOn)) ||
        new Date(createdOn).toISOString().slice(0, 10) !== createdOn)
    )
      throw new HttpApiError("bad_request", "Invalid createdOn");
    const limit = parseLimit(c.req.query("limit"));
    const cursor = decodeListCursor(c.req.query("cursor"));
    const condition = store.cursorCondition(
      cursor
        ? { ...cursor, id: cursor.id.replace(/^chatcmpl-/u, "") }
        : undefined,
      "c.started_at",
      7,
      "c.id",
    );
    return store.transaction(actor, "session:read", async (tx) => {
      const result = await tx.query(
        `${summarySql}${fromSql}
 AND ($3::text IS NULL OR ${statusSql}=$3) AND ($4::text IS NULL OR c.model_preset=$4)
 AND ($5::date IS NULL OR (c.started_at AT TIME ZONE 'UTC')::date=$5)
 ${condition.sql} ORDER BY c.started_at DESC,c.id DESC LIMIT $6`,
        [
          actor.organizationId,
          actor.projectId,
          status,
          modelPreset,
          createdOn,
          limit + 1,
          ...condition.values,
        ],
      );
      return c.json(
        pagination(
          result.rows.map(
            (row) =>
              ({
                ...row,
                startedAt: row.startedAt.toISOString(),
              }) as CompletionSummary,
          ),
          limit,
          "startedAt",
        ),
      );
    });
  });
  app.get(prefix + "/completions/:completionId", async (c) => {
    const actor = assertProject(c);
    const id = c.req.param("completionId")!.replace(/^chatcmpl-/u, "");
    return store.transaction(actor, "session:read", async (tx) => {
      if (!v.is(v.pipe(v.string(), v.uuid()), id))
        throw new HttpApiError("not_found", "Completion not found");
      const {
        rows: [row],
      } = await tx.query(
        `${summarySql},c.created_by_principal_id AS "createdByPrincipalId",
 (SELECT k.name FROM oao.principals p JOIN oao.api_keys k ON k.organization_id=p.organization_id AND p.subject='api-key:'||k.id::text
  WHERE p.organization_id=c.organization_id AND p.project_id=c.project_id AND p.id=c.created_by_principal_id) AS "apiKeyName",
 c.finish_reason AS "finishReason",c.failure_code AS "failureCode",c.parsed_json AS "parsedJson",
 c.messages,c.response_format AS "responseFormat",c.settings,c.metadata,c.end_user AS "endUser",c.output_text AS "outputText"
 ${fromSql} AND c.id=$3`,
        [actor.organizationId, actor.projectId, id],
      );
      if (!row) throw new HttpApiError("not_found", "Completion not found");
      return c.json(row);
    });
  });
}
