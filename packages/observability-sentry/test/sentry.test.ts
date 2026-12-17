import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { createWebhookTransport } from "@oao/event-webhooks";
import { safeDiagnostic, type Observation } from "@oao/domain";
import {
  SentryOAuth,
  startObservations,
  SentryPlugin,
  parseDsn,
  operatorReporter,
  sentryBody,
  subscribed,
} from "../src/index.js";

function event(): Observation {
  const e = Object.assign(new Error("secret_email_content"), {
    statusCode: 503,
    cause: new Error("secret_nested"),
    headers: { Authorization: "secret_header" },
    code: "secret_provider",
    prompt: "secret_prompt",
  });
  e.stack =
    "Error: secret_email_content\n    at fn (/app/packages/sandbox-daytona/dist/index.js:18:2)\n    at fn (/private/secret_path:4:2)";
  return {
    id: randomUUID(),
    timestamp: new Date(),
    level: "error",
    type: "sandbox.failed",
    service: "runtime-worker",
    requestId: "secret_request",
    runId: randomUUID(),
    outcome: "failed",
    diagnostic: {
      ...safeDiagnostic("sandbox", "start", e),
      elapsedMs: Math.random() * 100,
      provider: "daytona",
    },
  };
}
test("a run-ending sandbox failure matches either subscription and has a stable, safe envelope", async () => {
  assert.ok(subscribed("sandbox.failed", "error", ["run.*"], "run.failed"));
  assert.ok(
    subscribed("sandbox.failed", "error", ["sandbox.failed"], "run.failed"),
  );
  assert.ok(!subscribed("sandbox.failed", "error", ["model.*"], "run.failed"));
  assert.ok(!subscribed("model.retry_scheduled", "error", null));
  assert.ok(!subscribed("run.cancelled", "error", null));
  assert.ok(subscribed("run.timed_out", "error", null));
  const sent: string[] = [];
  const plugin = new SentryPlugin(
    "https://fakepublickey@ingest.example.org/sub/127",
    "test",
    "oao@abcd",
    async (req) => {
      assert.equal(req.url, "https://ingest.example.org/sub/api/127/envelope/");
      assert.doesNotMatch(req.body, /secret_|fakepublickey/u);
      sent.push(req.body);
      return { status: 200 };
    },
  );
  await plugin.deliver(event());
  await plugin.deliver(event());
  const [a, b] = sent.map((body) => JSON.parse(body.split("\n")[2]!));
  assert.deepEqual(a.fingerprint, b.fingerprint);
  assert.notEqual(a.tags.run_id, b.tags.run_id);
  assert.equal(a.tags.cause, "http_503");
  assert.equal(a.exception.values[0].stacktrace.frames.length, 1);
  assert.equal(a.release, "oao@abcd");
  const other = event();
  other.diagnostic!.operation = "create";
  assert.notDeepEqual(
    a.fingerprint,
    JSON.parse(sentryBody(other, "test").split("\n")[2]!).fingerprint,
  );
});
test("ordinary activity uses the structured Logs envelope", () => {
  const body = sentryBody(
    { ...event(), level: "info", type: "run.created" },
    "demo",
  );
  assert.match(body, /application\/vnd.sentry.items.log\+json/u);
  assert.doesNotMatch(body, /exception|secret_/u);
});
test("recovery warnings retain safe diagnostic context in Logs", () => {
  const recovered = event();
  Object.assign(recovered.diagnostic!, {
    restoreStarted: false,
    previousState: "stopped",
    source: "DAYTONA_API",
    elapsedMs: 50,
  });
  const body = sentryBody(
    { ...recovered, level: "warning", type: "sandbox.recovery_failed" },
    "test",
  );
  const { attributes } = JSON.parse(body.split("\n")[2]!).items[0];
  assert.equal(attributes["oao.status"].value, "503");
  assert.equal(attributes["oao.restore_started"].value, "false");
  assert.equal(attributes["oao.operation_ms"].value, "50");
  assert.equal(attributes["oao.provider_source"].value, "DAYTONA_API");
  assert.equal(attributes["oao.previous_state"].value, "stopped");
  assert.doesNotMatch(body, /secret_|frames|stacktrace/u);
});
test("rejects unsafe ingestion addresses and pins public DNS at delivery", async () => {
  for (const value of [
    "http://fakepublickey@example.org/1",
    "https://fakepublickey:password@example.org/1",
    "https://fakepublickey@127.0.0.1/1",
    "https://fakepublickey@localhost/1",
    "https://fakepublickey@example.org/1?secret=yes",
  ])
    assert.throws(() => parseDsn(value));
  const plugin = new SentryPlugin(
    "https://fakepublickey@ingest.example.org/1",
    "test",
    undefined,
    createWebhookTransport({
      resolve: async () => [{ address: "127.0.0.1", family: 4 }],
    }),
  );
  await assert.rejects(plugin.deliver(event()), /prohibited network/u);
});
test("OAuth requests read scopes, follows cursors and selects only a public active key", async () => {
  const auth = new SentryOAuth({
    clientId: "id",
    clientSecret: "secret",
    redirectUri: "https://console.example.org/sentry/callback",
    fetch: async (url, init) => {
      assert.equal(init?.redirect, "error");
      if (String(url).includes("token/")) {
        assert.match(String(init?.body), /code_verifier=/u);
        return Response.json({ access_token: "test-access" });
      }
      assert.equal(
        new Headers(init?.headers).get("authorization"),
        "Bearer test-access",
      );
      if (String(url).endsWith("/keys/"))
        return Response.json([
          { isActive: false },
          {
            isActive: true,
            dsn: {
              public: "https://fakepublickey@ingest.example.org/2",
              secret: "never",
            },
          },
        ]);
      if (String(url).includes("cursor="))
        return Response.json([{ slug: "second" }]);
      return Response.json([{ slug: "first" }], {
        headers: {
          link: '<https://example.org>; rel="next"; results="true"; cursor="abc"',
        },
      });
    },
  });
  const start = auth.start();
  const url = new URL(start.url);
  assert.equal(url.searchParams.get("scope"), "org:read project:read");
  assert.equal(url.searchParams.get("code_challenge_method"), "S256");
  assert.ok(!url.href.includes(start.verifier));
  const token = await auth.exchange("code", start.verifier);
  assert.deepEqual(await auth.choices(token, "org"), ["first", "second"]);
  assert.equal(
    await auth.dsn(token, "org", "project"),
    "https://fakepublickey@ingest.example.org/2",
  );
  await assert.rejects(auth.dsn(token, "../org", "project"));
});

test("operator delivery is opt-in, rate limited, isolated and safe on transport failure", async () => {
  const sent: string[] = [];
  const transport = async ({ body }: { body: string }) => {
    sent.push(body);
    throw new Error("transport failed");
  };
  const err = new TypeError("secret_message", {
    cause: Object.assign(new Error("secret_nested"), { code: "ECONNRESET" }),
  });
  const off = operatorReporter("api", {}, transport);
  off.report("request", err);
  await off.flush();
  assert.equal(sent.length, 0);
  const enabled = operatorReporter(
    "api",
    {
      OAO_OPERATOR_SENTRY_DSN: "https://fakepublickey@ingest.example.org/1",
      OAO_RELEASE: "oao@1",
      OAO_ENVIRONMENT: "staging",
    },
    transport,
  );
  enabled.report("request", err);
  enabled.report("request", err);
  enabled.report("unhandledRejection", err, true);
  await enabled.flush();
  assert.equal(sent.length, 2);
  assert.match(sent[0]!, /api.internal_error/u);
  assert.match(sent[1]!, /runtime.unhandled_exception/u);
  for (const event of sent) {
    assert.match(event, /ECONNRESET/u);
    assert.match(event, /staging/u);
    assert.doesNotMatch(
      event,
      /project_id|organization_id|secret_|fakepublickey/u,
    );
  }
});

test("fatal startup failures retain safe local diagnostics and exit nonzero", () => {
  const child = spawnSync(
    process.execPath,
    [
      "--import",
      "tsx",
      "--input-type=module",
      "-e",
      `
    import { operatorReporter } from "./src/index.ts";
    operatorReporter("api", { OAO_OPERATOR_SENTRY_DSN: "https://fakepublickey@ingest.example.org/1" },
      async ({body}) => { console.log(body); return {status:200}; }).install();
    throw new Error("DATABASE_URL is required", {cause: new Error("secret_nested")});
  `,
    ],
    { encoding: "utf8", timeout: 10000 },
  );
  assert.equal(child.status, 1);
  assert.match(child.stderr, /missing_DATABASE_URL/u);
  assert.match(child.stdout, /missing_DATABASE_URL/u);
  assert.doesNotMatch(
    child.stdout + child.stderr,
    /secret_nested|fakepublickey/u,
  );
});

test("shutdown drains the whole batch when a claim fails", async () => {
  let attempts = 0;
  let drained = false;
  const errors: unknown[] = [];
  const pool = {
    query: async () => ({ rows: [{}, {}] }),
    async connect() {
      if (++attempts === 1) throw new Error("first");
      await new Promise<void>((resolve) => setImmediate(resolve));
      drained = true;
      throw new Error("second");
    },
  };
  const worker = startObservations({
    pool: pool as unknown as Parameters<typeof startObservations>[0]["pool"],
    cipher: {} as Parameters<typeof startObservations>[0]["cipher"],
    onError: (error) => errors.push(error),
  });
  await worker.stop();
  assert.equal(drained, true);
  assert.equal(errors.length, 1);
});
