import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import OpenAI from "openai";
import { DevelopmentAuthAdapter } from "@oao/auth-core";
import { COMPLETIONS_AGENT_ID, CompletionDetailSchema } from "@oao/contracts";
import { createPool, migrate, withTenantTransaction } from "@oao/db-postgres";
import { brandedId, type Principal } from "@oao/domain";
import {
  listApprovedModelCatalog,
  isApprovedCatalogModel,
} from "@oao/models-openrouter";
import { ProviderCredentialCipher } from "@oao/provider-credentials";
import * as v from "valibot";
import { createApiApp } from "../../src/app.js";
import type { ChatPort } from "../../src/completions.js";
import { PostgresApiStore } from "../../src/store.js";

const databaseUrl = process.env.DATABASE_URL;
test(
  "one-shot calls, storage, OpenAI clients, cancellation, project accounting and isolation",
  { skip: !databaseUrl },
  async (t) => {
    const pool = createPool(databaseUrl!);
    t.after(() => pool.end());
    await migrate(pool);
    const actor: Principal = {
      id: brandedId(randomUUID()),
      organizationId: brandedId(randomUUID()),
      projectId: brandedId(randomUUID()),
      kind: "human",
      subject: "completion-tests",
      scopes: new Set(["*"]),
    };
    await pool.query(
      "SELECT oao.bootstrap_project($1,'completion-tests','Completion tests',$2,'primary','Primary',$3,$4,'development')",
      [actor.organizationId, actor.projectId, actor.id, actor.subject],
    );
    const key = "sk-private-provider-key";
    const usage = {
      input: 12,
      output: 4,
      cacheRead: 10,
      cacheWrite: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    };
    let calls = 0;
    const provider: ChatPort = {
      prepare(preset, request) {
        assert.equal(preset.apiKey, key);
        if (request.stop) return { unsupported: "stop" };
        return {
          async *stream(signal) {
            calls++;
            if (request.user === "reject") {
              yield {
                type: "error",
                usage: null,
                badRequest:
                  "Invalid schema " + key + " Bearer hidden " + "x".repeat(900),
              };
              return;
            }
            if (request.user === "exception")
              throw new Error("private-exception " + key);
            if (request.user === "timeout") {
              await delay(1000, null, { signal });
              return;
            }
            yield { type: "start" };
            yield {
              type: "text",
              ...(request.user === "cancel" ? { usage } : {}),
              delta:
                request.user === "json"
                  ? '{"ok":true}'
                  : request.store === false
                    ? "private-answer"
                    : "Hello",
            };
            if (request.user === "cancel") {
              await delay(1000, null, { signal });
              return;
            }
            if (request.user === "fail") {
              yield { type: "error", usage };
              return;
            }
            yield { type: "done", usage, finishReason: "stop" };
          },
        };
      },
    };
    const errors: unknown[] = [];
    const dependencies = {
      onError: ({ error }: { error: unknown }) => errors.push(String(error)),
      onSystemError: (operation: string, error: unknown) =>
        errors.push([operation, String(error)]),
      store: new PostgresApiStore(pool, "completion-test-pepper"),
      auth: new DevelopmentAuthAdapter({ principal: actor }),
      runtimeCommands: { enqueue: async () => {} },
      credentialCipher: new ProviderCredentialCipher(Buffer.alloc(32, 7)),
      modelCatalog: {
        deploymentPresets: [],
        listCatalog: () => listApprovedModelCatalog("openrouter"),
        isApprovedModel: isApprovedCatalogModel,
      },
      completions: provider,
      completionConcurrency: 1,
    };
    const app = createApiApp(dependencies);
    const create = async (path: string, body: unknown, token?: string) => {
      const res = await app.request(path, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "idempotency-key": randomUUID(),
          ...(token ? { authorization: "Bearer " + token } : {}),
        },
        body: JSON.stringify(body),
      });
      assert.equal(res.status, 201, await res.clone().text());
      return res.json();
    };
    const project = await create("/v1/projects", {
      slug: "calls",
      name: "Calls",
    });
    const path = "/v1/projects/" + project.id;
    const base = path + "/openai/v1";
    const endpoint = base + "/chat/completions";
    const connection = await create(path + "/model-providers", {
      key: "connection",
      displayName: "Connection",
      providerType: "openrouter",
      apiKey: key,
    });
    const model = "small-v1";
    const preset = await create(path + "/model-presets", {
      key: model,
      displayName: "Small",
      providerId: connection.id,
      model: listApprovedModelCatalog("openrouter")[0]!.model,
      price: {
        inputUsdPerMillion: 2,
        cachedInputUsdPerMillion: 0.1,
        cacheWriteUsdPerMillion: 2.5,
        outputUsdPerMillion: 10,
      },
    });
    const admin = await create(
      "/v1/projects/" + actor.projectId + "/api-keys",
      { name: "Admin", scopes: ["*"] },
    );
    const { secret } = await create(
      path + "/api-keys",
      { name: "Caller", access: "project", scopes: ["completion:create"] },
      admin.secret,
    );
    const { secret: reader } = await create(
      path + "/api-keys",
      { name: "Reader", access: "project", scopes: ["session:read"] },
      admin.secret,
    );
    const headers = (token: string) => ({
      authorization: "Bearer " + token,
      "content-type": "application/json",
    });
    const messages = [{ role: "user" as const, content: "Write text" }];
    const post = (
      extra: Record<string, unknown> = {},
      token = secret,
      api = app,
    ) =>
      api.request(endpoint, {
        method: "POST",
        headers: headers(token),
        body: JSON.stringify({ model, messages, ...extra }),
      });
    const get = async (url: string) => {
      const response = await app.request(path + url, {
        headers: headers(reader),
      });
      assert.equal(response.status, 200, await response.clone().text());
      return response.json();
    };
    const list = () => get("/completions");
    const detail = async (id: string) =>
      v.parse(CompletionDetailSchema, await get("/completions/" + id));
    const client = new OpenAI({
      apiKey: secret,
      baseURL: "https://api.example.test" + base,
      maxRetries: 0,
      fetch: async (url, init) => app.request(String(url), init as RequestInit),
    });
    assert.equal((await client.models.list()).data[0]?.id, model);
    assert.equal((await client.models.retrieve(model)).owned_by, "oao");
    const result = await client.chat.completions.create({ model, messages });
    assert.equal(result.choices[0]?.message.content, "Hello");
    assert.equal(result.usage?.prompt_tokens, 24);
    assert.equal(result.usage?.total_tokens, 28);
    const stored = await detail(result.id.slice(9));
    assert.equal(stored.outputText, "Hello");
    assert.equal(stored.costMicrounits, 70);
    assert.equal(stored.preview, "Write text");
    assert.equal(stored.apiKeyName, "Caller");
    assert.equal(
      (await app.request(path + "/completions", { headers: headers(secret) }))
        .status,
      403,
    );
    assert.equal((await post({}, reader)).status, 403);
    const other = "/v1/projects/" + actor.projectId;
    assert.equal(
      (await app.request(other + "/completions/" + result.id)).status,
      404,
    );
    assert.ok(
      [401, 403].includes(
        (
          await app.request(other + "/openai/v1/models", {
            headers: headers(secret),
          })
        ).status,
      ),
    );
    await withTenantTransaction(pool, actor, async (tx) =>
      assert.equal(
        (await tx.query("SELECT * FROM oao.completions")).rowCount,
        0,
      ),
    );
    for (const [url, code] of [
      [base + "/unknown", 404],
      [base + "/models", 401],
      [path + "/unknown", 404],
    ] as const) {
      const response = await app.request(url, {
        headers: headers(code === 401 ? "oao_invalid" : secret),
      });
      assert.equal(response.status, code);
      const { error } = await response.json();
      assert.equal("param" in error, url.startsWith(base));
      assert.equal("requestId" in error, !url.startsWith(base));
    }
    assert.equal((await post({ model: "missing" })).status, 404);
    const rejected = [
      "tools",
      "tool_choice",
      "functions",
      "function_call",
      "parallel_tool_calls",
      "reasoning_effort",
      "verbosity",
      "service_tier",
      "modalities",
      "audio",
      "prediction",
      "web_search_options",
      "provider",
      "models",
      "plugins",
      "reasoning",
      "usage",
      "cache_control",
      "unknown",
      "stop",
      "n",
    ];
    for (const field of rejected) {
      const response = await post({
        [field]: field === "tools" ? [{}] : "unsupported",
      });
      assert.equal(response.status, 400, field);
      assert.equal((await response.json()).error.param, field);
    }
    for (const bad of [
      { messages: [{ role: "tool", content: "x" }] },
      { messages: [{ role: "assistant", tool_calls: [], content: "x" }] },
      ...["image_url", "input_audio", "file"].map((type) => ({
        messages: [{ role: "user", content: [{ type }] }],
      })),
      { max_tokens: 2, max_completion_tokens: 3 },
      { stream_options: { include_usage: true } },
      { user: "x".repeat(1024 * 1024) },
    ]) {
      const response = await post(bad);
      assert.equal(response.status, 400);
    }
    assert.equal(calls, 1);
    const nulls = { stop: null, temperature: null, tools: null, stream: null };
    assert.equal((await post(nulls)).status, 200);
    const history = {
      messages: [
        ...messages,
        { role: "assistant", content: "Hi", refusal: null },
        ...messages,
      ],
      stream: true,
      stream_options: { include_usage: null },
      response_format: {
        type: "json_schema",
        json_schema: { name: "x", strict: null, schema: { default: null } },
      },
    };
    const resumed = await post(history);
    assert.equal(resumed.status, 200);
    await resumed.text();
    assert.deepEqual((await detail((await list()).data[0].id)).responseFormat, {
      type: "json_schema",
      json_schema: { name: "x", schema: { default: null } },
    });
    for (const include_usage of [true, false]) {
      const chunks = [];
      for await (const chunk of await client.chat.completions.create({
        model,
        messages,
        stream: true,
        stream_options: { include_usage },
      }))
        chunks.push(chunk);
      assert.equal(chunks[0]?.choices[0]?.delta.role, "assistant");
      assert.equal(chunks[1]?.choices[0]?.delta.content, "Hello");
      assert.equal(chunks[2]?.choices[0]?.finish_reason, "stop");
      assert.equal(chunks.length, include_usage ? 4 : 3);
      if (include_usage) assert.equal(chunks[3]?.usage?.total_tokens, 28);
    }
    const response_format = {
      type: "json_schema",
      json_schema: {
        name: "response",
        schema: {
          type: "object",
          properties: { private_schema: { type: "string" } },
        },
        strict: true,
      },
    };
    for (const user of ["json", "invalid"]) {
      const response = await post({
        response_format,
        user,
        metadata: { example: "value" },
      });
      assert.equal(response.status, 200);
      const row = await detail((await response.json()).id);
      assert.equal(row.parsedJson, user === "json");
      assert.deepEqual(row.responseFormat, response_format);
    }
    const privateResponse = await post({
      store: false,
      messages: [{ role: "user", content: "private-prompt" }],
      metadata: { title: "private-metadata" },
      user: "private-user",
      response_format,
    });
    const privateId = (await privateResponse.json()).id;
    const privateRow = await detail(privateId);
    assert.equal(privateRow.contentStored, false);
    assert.equal(privateRow.preview, null);
    const raw = await pool.query(
      "SELECT c,m FROM oao.completions c JOIN oao.model_invocations m USING(organization_id,project_id,id) WHERE c.id=$1",
      [privateId.slice(9)],
    );
    assert.doesNotMatch(
      JSON.stringify([raw.rows, privateRow, await list()]),
      /private[-_]/u,
    );
    const refused = await post({ user: "reject", stream: true });
    assert.equal(refused.status, 400);
    const rejection = (await refused.json()).error.message;
    assert.match(rejection, /Invalid schema/u);
    assert.doesNotMatch(rejection, /hidden|private-provider/u);
    assert.ok(rejection.length <= 512);
    const exception = await post({
      user: "exception",
      store: false,
      stream: true,
    });
    assert.equal(exception.status, 502);
    assert.doesNotMatch(await exception.text(), /private/u);
    assert.doesNotMatch(JSON.stringify(errors), /private|Invalid schema/u);
    const failure = await post({ user: "fail", stream: true });
    const text = await failure.text();
    assert.match(text, /"error"/u);
    assert.doesNotMatch(text, /\[DONE\]/u);
    const partial = await detail((await list()).data[0].id);
    assert.equal(partial.status, "failed");
    assert.equal(partial.outputText, "Hello");
    assert.equal(partial.costMicrounits, 70);
    const timeout = await post(
      { user: "timeout" },
      secret,
      createApiApp({ ...dependencies, completionTimeoutMs: 10 }),
    );
    assert.equal(timeout.status, 504);
    assert.equal(timeout.headers.get("x-should-retry"), "false");
    const live = await post({ user: "cancel", stream: true });
    const stream = live.body!.getReader();
    await stream.read();
    await stream.read();
    assert.equal((await post()).status, 429);
    await stream.cancel();
    for (
      let i = 0;
      i < 100 && (await list()).data[0].status === "in_progress";
      i++
    )
      await delay(10);
    const cancelled = await detail((await list()).data[0].id);
    assert.equal(cancelled.status, "cancelled");
    assert.equal(cancelled.outputText, "Hello");
    assert.equal(cancelled.costMicrounits, 70);
    const shutdown = new AbortController();
    const stopping = await post(
      { user: "cancel", stream: true },
      secret,
      createApiApp({ ...dependencies, shutdown: shutdown.signal }),
    );
    shutdown.abort();
    assert.match(await stopping.text(), /"shutdown"/u);
    const stopped = await detail((await list()).data[0].id);
    assert.equal(stopped.status, "failed");
    assert.equal(stopped.failureCode, "shutdown");
    const day = stopped.startedAt.slice(0, 10);
    assert.ok(
      (await get("/completions?createdOn=" + day)).data.some(
        (row: { id: string }) => row.id === stopped.id,
      ),
    );
    assert.equal(
      (await get("/completions?createdOn=2000-01-01")).data.length,
      0,
    );
    const page = await get(
      "/completions?limit=1&modelPreset=small-v1&status=completed",
    );
    assert.equal(page.data.length, 1);
    assert.ok(page.pageInfo.nextCursor);
    assert.notEqual(
      (
        await get(
          "/completions?limit=1&status=completed&cursor=" +
            page.pageInfo.nextCursor,
        )
      ).data[0].id,
      page.data[0].id,
    );
    const metrics = await pool.query(
      "SELECT * FROM oao.model_invocations WHERE project_id=$1",
      [project.id],
    );
    assert.equal(metrics.rowCount, calls);
    const storedRecords = await pool.query(
      "SELECT * FROM oao.completions WHERE project_id=$1",
      [project.id],
    );
    assert.doesNotMatch(
      JSON.stringify([metrics.rows, storedRecords.rows]),
      /Invalid schema|private-provider|private-exception/u,
    );
    for (const table of ["hourly", "daily"]) {
      const {
        rows: [row],
      } = await pool.query(
        `SELECT sum(model_calls) calls,sum(runs_started) runs FROM oao.model_usage_${table} WHERE project_id=$1 AND agent_id=$2`,
        [project.id, COMPLETIONS_AGENT_ID],
      );
      assert.equal(Number(row.calls), calls);
      assert.equal(Number(row.runs), 0);
    }
    const rawUsage = await (
      await app.request(path + "/usage?groupBy=agent")
    ).json();
    assert.equal(rawUsage.data[0].label, "Completions");
    assert.equal(rawUsage.totals.modelCalls, calls);
    const dashboard = await (
      await app.request(
        path + "/usage/dashboard?agentId=" + COMPLETIONS_AGENT_ID,
      )
    ).json();
    assert.equal(dashboard.byAgent[0].agentName, "Completions");
    assert.equal(dashboard.summary.modelCalls, calls);
    assert.equal(dashboard.summary.runsStarted, 0);
    await pool.query(
      "INSERT INTO oao.sentry_connections(organization_id,project_id,environment,minimum_level,ciphertext,nonce,tag,key_version,fingerprint) VALUES ($1,$2,'test','error','','','',1,'test')",
      [actor.organizationId, project.id],
    );
    const store = new PostgresApiStore(pool, "completion-test-pepper");
    const transaction = store.transaction.bind(store);
    let writes = 0;
    store.transaction = async (principal, scope, work) => {
      if (scope === "completion:create" && ++writes === 2)
        throw new Error("private-record-failure");
      return transaction(principal, scope, work);
    };
    const unrecorded = await post(
      { stream: true },
      secret,
      createApiApp({ ...dependencies, store }),
    );
    assert.equal(unrecorded.status, 200);
    assert.match(await unrecorded.text(), /"internal_error"/u);
    let problems: unknown[] = [];
    for (let i = 0; i < 100 && !problems.length; i++) {
      await delay(10);
      problems = (
        await pool.query(
          "SELECT kind,diagnostic FROM oao.observations WHERE project_id=$1",
          [project.id],
        )
      ).rows;
    }
    assert.equal(problems.length, 1);
    assert.match(JSON.stringify(problems), /api\.internal_error/u);
    assert.doesNotMatch(JSON.stringify(problems), /private/u);
    const interrupted = randomUUID();
    await pool.query(
      `INSERT INTO oao.completions(organization_id,project_id,id,created_by_principal_id,model_preset,provider_model,streamed,format,content_stored,started_at) VALUES ($1,$2,$3,$4,'small-v1','example',false,'text',false,now()-interval '6 minutes')`,
      [actor.organizationId, project.id, interrupted, actor.id],
    );
    assert.equal((await detail(interrupted)).status, "interrupted");
    assert.equal((await get("/completions?status=interrupted")).data.length, 1);
    await pool.query(
      "UPDATE oao.project_model_presets SET archived_at=now() WHERE id=$1",
      [preset.id],
    );
    assert.equal((await post()).status, 404);
    assert.equal((await client.models.list()).data.length, 0);
    const deleted = await app.request(path, {
      method: "DELETE",
      headers: { "idempotency-key": randomUUID() },
    });
    assert.equal(deleted.status, 200, await deleted.clone().text());
    assert.equal(
      (
        await pool.query("SELECT * FROM oao.completions WHERE project_id=$1", [
          project.id,
        ])
      ).rowCount,
      0,
    );
  },
);
