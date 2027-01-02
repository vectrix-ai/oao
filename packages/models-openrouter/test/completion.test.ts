import test from "node:test";
import assert from "node:assert/strict";
import {
  createDeterministicModelProvider,
  fauxAssistantMessage,
  completionEvents,
  completionPayload,
  completionPort,
  ImmutableModelPresetRegistry,
  ProjectModelPresetRegistry,
} from "../src/index.js";
import { normalizeContext, type Provider } from "@earendil-works/pi-ai";
import type { ChatCompletionRequest } from "@oao/contracts";

const schema = {
  type: "object",
  properties: {
    minimum: { type: "number", minimum: 10 },
    label: { type: "string", minLength: 3 },
  },
  required: ["minimum", "label"],
};
const request: ChatCompletionRequest = {
  model: "small",
  messages: [
    { role: "developer", content: [{ type: "text", text: "instructions" }] },
    { role: "user", content: "previous" },
    { role: "assistant", content: "prior" },
    { role: "user", content: "next" },
  ],
  max_completion_tokens: 100,
  temperature: 0,
  top_p: 0.8,
  response_format: {
    type: "json_schema",
    json_schema: { name: "answer", strict: true, schema },
  },
};

test("structured decoding, stop and sampling options follow each wire API", () => {
  const body = {
    text: { verbosity: "low" },
    output_config: { effort: "high" },
  };
  const responses = completionPayload("openai-responses", request, body);
  assert.deepEqual(responses, {
    ...body,
    temperature: 0,
    top_p: 0.8,
    text: {
      verbosity: "low",
      format: { type: "json_schema", name: "answer", strict: true, schema },
    },
  });
  const chat = completionPayload(
    "openai-completions",
    {
      ...request,
      stop: "end",
      seed: 3,
      logprobs: true,
      top_logprobs: 2,
      presence_penalty: 0,
      frequency_penalty: 1,
      logit_bias: { "1": -2 },
    },
    {},
  );
  assert.deepEqual(chat, {
    temperature: 0,
    top_p: 0.8,
    stop: "end",
    seed: 3,
    logprobs: true,
    top_logprobs: 2,
    presence_penalty: 0,
    frequency_penalty: 1,
    logit_bias: { "1": -2 },
    response_format: request.response_format,
  });
  const stripped = {
    ...schema,
    properties: { minimum: { type: "number" }, label: { type: "string" } },
  };
  assert.deepEqual(
    completionPayload("anthropic-messages", { ...request, stop: "end" }, body),
    {
      ...body,
      temperature: 0,
      top_p: 0.8,
      stop_sequences: ["end"],
      output_config: {
        effort: "high",
        format: { type: "json_schema", schema: stripped },
      },
    },
  );
  assert.deepEqual(
    completionPayload(
      "bedrock-converse-stream",
      { ...request, stop: "end" },
      { inferenceConfig: { maxTokens: 20 } },
    ),
    {
      inferenceConfig: {
        maxTokens: 20,
        temperature: 0,
        topP: 0.8,
        stopSequences: ["end"],
      },
      outputConfig: {
        textFormat: {
          type: "json_schema",
          structure: {
            jsonSchema: {
              name: "answer",
              description: undefined,
              schema: JSON.stringify(stripped),
            },
          },
        },
      },
    },
  );
  assert.equal(schema.properties.minimum.minimum, 10);
});

test("pi-ai receives text history, the lower token ceiling and no tool or thinking output", async () => {
  const handle = createDeterministicModelProvider([
    (context, options) => {
      assert.equal(options?.maxTokens, 50);
      assert.deepEqual(
        context.messages.map((m) => m.role),
        ["system", "user", "assistant", "user"],
      );
      assert.equal(context.messages[0]?.content, "instructions");
      return fauxAssistantMessage(
        [
          { type: "thinking", thinking: "private" },
          { type: "text", text: "answer" },
        ],
        { stopReason: "length" },
      );
    },
  ]);
  const events = [];
  for await (const event of completionEvents(
    handle.provider,
    handle.getModel(),
    request,
    "test",
    new AbortController().signal,
    50,
  ))
    events.push(event);
  assert.equal(events[0]?.type, "start");
  assert.equal(
    events
      .filter((event) => event.type === "text")
      .map((event) => event.delta)
      .join(""),
    "answer",
  );
  assert.match(JSON.stringify(events.at(-1)), /length/u);
  assert.doesNotMatch(JSON.stringify(events), /private/u);
});

test("Responses presets reject unsupported options before starting a call", () => {
  const preset = {
    organizationId: "org",
    projectId: "project",
    key: "small",
    providerId: "provider",
    providerType: "openrouter" as const,
    apiKey: "test",
    credentialVersion: 1,
    model: "openrouter/@preset/support",
    routing: {},
  };
  for (const [key, value] of Object.entries({
    stop: "end",
    seed: 2,
    logit_bias: { "1": 2 },
    frequency_penalty: 1,
    presence_penalty: 0,
    logprobs: true,
    top_logprobs: 1,
  })) {
    assert.deepEqual(
      completionPort.prepare(preset, { ...request, [key]: value }),
      { unsupported: key },
    );
  }
});

test("Responses presets reject a token cap below the API minimum", () => {
  const preset = {
    organizationId: "org",
    projectId: "project",
    key: "small",
    providerId: "provider",
    providerType: "openrouter" as const,
    apiKey: "test",
    credentialVersion: 1,
    model: "openrouter/@preset/support",
    routing: {},
  };
  const rest = { model: request.model, messages: request.messages };
  assert.deepEqual(
    completionPort.prepare(preset, { ...rest, max_tokens: 15 }),
    {
      unsupported: "max_tokens",
    },
  );
  assert.ok(
    "stream" in completionPort.prepare(preset, { ...rest, max_tokens: 16 }),
  );
});

test("a cap passed by an agent summary does not lower an Anthropic preset's ceiling", async (t) => {
  const bodies: Record<string, unknown>[] = [];
  t.mock.method(
    globalThis,
    "fetch",
    async (_input: RequestInfo | URL, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)));
      return Response.json({ error: { message: "stop" } }, { status: 400 });
    },
  );
  const providers: Provider[] = [];
  const registry = new ProjectModelPresetRegistry({
    deployment: new ImmutableModelPresetRegistry([], { hostedEnabled: true }),
    registerProvider: (provider) => providers.push(provider),
  });
  registry.activate({
    organizationId: "org",
    projectId: "project",
    key: "agent",
    providerId: "provider",
    providerType: "anthropic",
    model: "anthropic/claude-sonnet-5",
    apiKey: "test",
    credentialVersion: 1,
    routing: {},
    settings: { thinking: "adaptive", effort: "high", maxTokens: 64_000 },
  });
  const provider = providers[0]!;
  const call = provider.streamSimple(
    provider.getModels()[0]!,
    normalizeContext({
      systemPrompt: "Summarize",
      messages: [{ role: "user", content: "history", timestamp: 0 }],
    }),
    { apiKey: "test", maxTokens: 16_000, maxRetries: 0 },
  );
  assert.equal((await call.result()).stopReason, "error");
  assert.equal(bodies[0]?.max_tokens, 64_000);
});

test("the actual pi-ai request keeps EU routing, schema and the preset ceiling, and reports a 400 before start", async (t) => {
  let url = "",
    body: Record<string, unknown> = {};
  t.mock.method(
    globalThis,
    "fetch",
    async (input: RequestInfo | URL, init?: RequestInit) => {
      url = String(input);
      body = JSON.parse(String(init?.body));
      return Response.json(
        { error: { message: "schema refused" } },
        { status: 400 },
      );
    },
  );
  const call = completionPort.prepare(
    {
      organizationId: "org",
      projectId: "project",
      key: "small",
      providerId: "provider",
      providerType: "openrouter-eu",
      apiKey: "test",
      credentialVersion: 1,
      model: "openrouter-eu/@preset/support",
      routing: { allowFallbacks: false },
      limits: { id: null, contextWindow: null, maxOutputTokens: 50 },
    },
    request,
  );
  assert.ok("stream" in call);
  const events = [];
  for await (const event of call.stream(new AbortController().signal))
    events.push(event);
  assert.equal(url, "https://eu.openrouter.ai/api/v1/responses");
  assert.equal(body.max_output_tokens, 50);
  assert.equal(body.model, "@preset/support");
  assert.deepEqual(body.provider, { allow_fallbacks: false });
  assert.deepEqual(body.text, {
    format: { type: "json_schema", name: "answer", strict: true, schema },
  });
  assert.equal(events.length, 1);
  assert.match(JSON.stringify(events), /badRequest.*schema refused/u);
  assert.doesNotMatch(JSON.stringify(events), /project-model-/u);
});

test("preset reasoning and schema coexist on direct Responses and Messages calls", async (t) => {
  const bodies: Record<string, unknown>[] = [];
  t.mock.method(
    globalThis,
    "fetch",
    async (_input: RequestInfo | URL, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)));
      return Response.json(
        { error: { message: "test stop" } },
        { status: 400 },
      );
    },
  );
  for (const preset of [
    { providerType: "openai", model: "openai/gpt-5.6-terra" },
    {
      providerType: "xai",
      model: "xai/grok-4.6",
      settings: { textFormat: "text", effort: "low" },
    },
    { providerType: "anthropic", model: "anthropic/claude-sonnet-5" },
  ] as const) {
    const call = completionPort.prepare(
      {
        ...preset,
        organizationId: "org",
        projectId: "project",
        key: "small",
        providerId: "provider",
        apiKey: "test",
        credentialVersion: 1,
        routing: {},
      },
      request,
    );
    assert.ok("stream" in call);
    for await (const event of call.stream(new AbortController().signal))
      assert.equal(event.type, "error");
  }
  const format = { type: "json_schema", name: "answer", strict: true, schema };
  assert.deepEqual(bodies[0]?.text, { format, verbosity: "medium" });
  assert.deepEqual(bodies[0]?.reasoning, {
    effort: "medium",
    mode: "standard",
    summary: "auto",
  });
  assert.deepEqual(bodies[1]?.text, { format });
  assert.deepEqual(bodies[1]?.reasoning, { effort: "low", summary: "auto" });
  assert.equal(bodies[2]?.max_tokens, 100);
  assert.match(JSON.stringify(bodies[2]?.output_config), /json_schema/u);
});

test("Chat Completions preserves log probabilities alongside the corresponding deltas", async (t) => {
  const token = {
    token: "yes",
    logprob: -0.1,
    bytes: [121, 101, 115],
    top_logprobs: [],
  };
  t.mock.method(
    globalThis,
    "fetch",
    async () =>
      new Response(
        [
          { choices: [{ index: 0, delta: { role: "assistant" } }] },
          {
            choices: [
              {
                index: 0,
                delta: { content: "yes" },
                logprobs: { content: [token] },
              },
            ],
          },
          {
            choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
            usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 },
          },
        ]
          .map((chunk) => "data: " + JSON.stringify(chunk) + "\n\n")
          .join("") + "data: [DONE]\n\n",
        { headers: { "content-type": "text/event-stream" } },
      ),
  );
  const call = completionPort.prepare(
    {
      providerType: "xai",
      model: "xai/test-chat",
      organizationId: "org",
      projectId: "project",
      key: "small",
      providerId: "provider",
      apiKey: "test",
      credentialVersion: 1,
      routing: {},
    },
    { ...request, logprobs: true },
  );
  assert.ok("stream" in call);
  const events = [];
  for await (const event of call.stream(new AbortController().signal))
    events.push(event);
  assert.deepEqual(
    events.map((event) => event.type),
    ["start", "text", "done"],
  );
  const delta = events[1];
  assert.ok(delta?.type === "text");
  assert.equal(delta.delta, "yes");
  assert.deepEqual(delta.logprobs, [token]);
});
