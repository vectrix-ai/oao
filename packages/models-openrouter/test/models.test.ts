import assert from "node:assert/strict";
import test from "node:test";
import {
  normalizeContext,
  type Api,
  type TranscriptContext,
  type Model,
  type Provider,
} from "@earendil-works/pi-ai";
import {
  DEFAULT_LOCAL_PRESETS,
  ImmutableModelPresetRegistry,
  ProjectModelPresetRegistry,
  createDeterministicModelProvider,
  createOpenRouterProvider,
  createOpenRouterPresetProviders,
  isApprovedCatalogModel,
  listApprovedModelCatalog,
  listBedrockModelCatalog,
  listAnthropicModelCatalog,
  listOpenAIModelCatalog,
  listOpenRouterModelCatalog,
  listXAIModelCatalog,
  loadModelPresetConfiguration,
  parseApprovedModelPresets,
  supportedPromptCacheTtls,
  toOpenRouterRouting,
  verifyOpenRouterPdf,
  withModelPromptCacheScope,
  withPlatformTurnLimit,
} from "../src/index.js";

/** The request an OpenRouter provider sends, stopped before any model runs. */
async function openRouterRequest(
  provider: Provider,
  model: Model<Api>,
  context: TranscriptContext = normalizeContext({
    systemPrompt: "Stable extraction instructions.",
    messages: [{ role: "user", content: "Extract it.", timestamp: 1 }],
  }),
  options: Record<string, unknown> = {},
) {
  let payload: Record<string, unknown> | undefined;
  let request: Request | undefined;
  const response = await provider
    .stream(model, context, {
      apiKey: "sk-openrouter-test",
      maxRetries: 0,
      ...options,
      onPayload: (value: unknown) => {
        payload = value as Record<string, unknown>;
      },
      fetch: async (input: string | URL | Request, init?: RequestInit) => {
        request = new Request(input, init);
        return new Response(
          JSON.stringify({ error: { message: "expected test stop" } }),
          { status: 503, headers: { "content-type": "application/json" } },
        );
      },
    } as never)
    .result();
  assert.equal(response.stopReason, "error");
  assert.ok(request);
  // The payload as sent, after OAO's request changes.
  const sent = JSON.parse(await request.clone().text()) as Record<
    string,
    unknown
  >;
  return { payload, sent, request };
}

test("new pinned chat models preserve OpenRouter routing on both hosts", async () => {
  for (const providerType of ["openrouter", "openrouter-eu"] as const) {
    for (const [catalogId, api, contextWindow] of [
      ["anthropic/claude-opus-5.6", "anthropic-messages", 1_000_000],
      ["anthropic/claude-sonnet-5.6", "anthropic-messages", 1_000_000],
      ["openai/gpt-6.3-astra", "openai-responses", 1_050_000],
    ] as const) {
      const { providers, registry } = projectRegistry();
      registry.activate({
        ...tenantA,
        providerType,
        key: "catalog-upgrade-v1",
        model: `${providerType}/${catalogId}`,
        routing: { zeroDataRetention: true, allowFallbacks: false },
      });
      const provider = providers[0]!;
      const model = provider.getModels()[0]!;
      assert.equal(model.api, api);
      assert.equal(model.contextWindow, contextWindow);
      assert.equal(model.maxTokens, 128_000);
      const { sent, request } = await openRouterRequest(provider, model);
      assert.equal(
        new URL(request.url).hostname,
        providerType === "openrouter" ? "openrouter.ai" : "eu.openrouter.ai",
      );
      assert.deepEqual(sent.provider, { zdr: true, allow_fallbacks: false });
    }
  }
});

test("test-only deterministic preset remains available to isolated tests", () => {
  const registry = new ImmutableModelPresetRegistry(DEFAULT_LOCAL_PRESETS, {
    hostedEnabled: false,
  });
  assert.equal(registry.resolve("local-default").model, "fake/deterministic");
  assert.throws(() =>
    new ImmutableModelPresetRegistry(
      [{ key: "hosted", model: "openrouter/anthropic/claude-sonnet-4.6" }],
      { hostedEnabled: false },
    ).resolve("hosted"),
  );
});

test("runnable deployment configuration exposes no fake presets", () => {
  const local = loadModelPresetConfiguration({});
  assert.deepEqual(
    local.registry.list().map((preset) => preset.key),
    [],
  );
  assert.equal(local.hostedEnabled, false);

  assert.deepEqual(
    loadModelPresetConfiguration({
      OAO_ENABLE_HOSTED_MODELS: "true",
      OPENROUTER_API_KEY: "ignored",
    }).registry.list(),
    local.registry.list(),
  );
});

test("fake and OpenRouter adapters use Pi providers", async () => {
  assert.equal(createDeterministicModelProvider().provider.id, "fake");
  const openrouter = createOpenRouterProvider({
    data_collection: "deny",
    allow_fallbacks: false,
  });
  assert.equal(openrouter.id, "openrouter");
  assert.ok(openrouter.getModels().length > 0);
  const { sent } = await openRouterRequest(
    openrouter,
    openrouter.getModels()[0]!,
  );
  assert.deepEqual(sent.provider, {
    data_collection: "deny",
    allow_fallbacks: false,
  });
});

test("default deterministic provider remains available across turns", async () => {
  const faux = createDeterministicModelProvider();
  const model = faux.provider.getModels()[0];
  assert.ok(model);
  const context = normalizeContext({
    messages: [{ role: "user" as const, content: "first", timestamp: 1 }],
  });
  const first = await faux.provider.stream(model, context).result();
  const second = await faux.provider.stream(model, context).result();
  assert.equal(first.stopReason, "stop");
  assert.equal(second.stopReason, "stop");
  assert.equal(faux.getPendingResponseCount(), 1);
});

test("hosted presets must exist in the pinned Pi OpenRouter catalog", () => {
  assert.throws(
    () =>
      new ImmutableModelPresetRegistry(
        [{ key: "unknown", model: "openrouter/not-a-real/model" }],
        { hostedEnabled: true },
      ),
    /pinned OpenRouter catalog/u,
  );
});

test("each immutable preset owns its routing variant even for the same model", async () => {
  const presets = parseApprovedModelPresets([
    {
      key: "zdr",
      model: "openrouter/anthropic/claude-sonnet-4.6",
      routing: { zdr: true, only: ["anthropic"] },
    },
    {
      key: "fallback",
      model: "openrouter/anthropic/claude-sonnet-4.6",
      routing: { allow_fallbacks: true },
    },
  ]);
  const providers = createOpenRouterPresetProviders(presets);
  assert.equal(providers.length, 2);
  assert.notEqual(providers[0]?.id, providers[1]?.id);
  const [zdr, fallback] = await Promise.all(
    providers.map((provider) =>
      openRouterRequest(provider, provider.getModels()[0]!),
    ),
  );
  assert.deepEqual(zdr?.sent.provider, { zdr: true, only: ["anthropic"] });
  assert.deepEqual(fallback?.sent.provider, { allow_fallbacks: true });
  const registry = new ImmutableModelPresetRegistry(presets, {
    hostedEnabled: true,
  });
  assert.notEqual(
    registry.resolve("zdr").model,
    registry.resolve("fallback").model,
  );
});

test("OpenRouter reasoning models outside OpenAI and Anthropic get system instructions", async () => {
  const providers = createOpenRouterPresetProviders([
    { key: "deepseek", model: "openrouter/deepseek/deepseek-v4-pro" },
    { key: "gpt", model: "openrouter/openai/gpt-5" },
  ]);
  const roles: Record<string, unknown> = {};
  for (const provider of providers) {
    const model = provider.getModels()[0];
    assert.ok(model);
    // Both are reasoning models, which Pi's Responses adapter would otherwise
    // give the developer role.
    assert.equal(model.reasoning, true);
    const { sent } = await openRouterRequest(provider, model);
    roles[model.id] = (sent.input as Record<string, unknown>[])[0]?.role;
  }
  assert.deepEqual(roles, {
    "deepseek/deepseek-v4-pro": "system",
    "openai/gpt-5": "developer",
  });
});

test("OpenRouter Anthropic presets use Anthropic Messages with routing, cache markers, and session affinity", async () => {
  const provider = createOpenRouterPresetProviders([
    {
      key: "cached-claude",
      model: "openrouter/anthropic/claude-sonnet-4.6",
      routing: { zdr: true },
    },
  ])[0];
  const model = provider?.getModels()[0];
  assert.ok(provider);
  assert.ok(model);
  assert.equal(model.api, "anthropic-messages");
  assert.equal(model.baseUrl, "https://openrouter.ai/api");
  assert.equal(
    (model.compat as { readonly sessionAffinityFormat?: string } | undefined)
      ?.sessionAffinityFormat,
    "openrouter",
  );

  const { sent, request } = await openRouterRequest(
    provider,
    model,
    normalizeContext({
      systemPrompt: "Stable extraction instructions and source document.",
      messages: [
        {
          role: "user",
          content: "Extract the shipment references.",
          timestamp: 1,
        },
      ],
    }),
    { sessionId: "session-cache-affinity" },
  );

  const requestUrl = new URL(request.url);
  assert.equal(
    `${requestUrl.origin}${requestUrl.pathname}`,
    "https://openrouter.ai/api/v1/messages",
  );
  assert.equal(request.headers.get("x-session-id"), "session-cache-affinity");
  assert.deepEqual(sent.provider, { zdr: true });
  // Anthropic Messages breakpoints on system and tail message with default (5m) ttl.
  assert.deepEqual(sent.system, [
    {
      type: "text",
      text: "Stable extraction instructions and source document.",
      cache_control: { type: "ephemeral" },
    },
  ]);
  assert.deepEqual(sent.messages, [
    {
      role: "user",
      content: [
        {
          type: "text",
          text: "Extract the shipment references.",
          cache_control: { type: "ephemeral" },
        },
      ],
    },
  ]);
});

test("a prompt cache scope sets the cache key and splits the stable prefix", async () => {
  const provider = createOpenRouterPresetProviders([
    { key: "sol", model: "openrouter/openai/gpt-6.1-sol" },
  ])[0]!;
  const model = provider.getModels()[0]!;
  const stable = "Project rules that every session shares.";
  const { sent, request } = await withModelPromptCacheScope(
    {
      key: "extraction:project-1",
      stablePrefixLength: (text) =>
        text.startsWith(stable) ? stable.length : undefined,
    },
    () =>
      openRouterRequest(
        provider,
        model,
        normalizeContext({
          systemPrompt: "Agent instructions.",
          messages: [
            {
              role: "user",
              content: `${stable} The email of this run.`,
              timestamp: 1,
            },
          ],
        }),
        { sessionId: "aff_random_conversation_key" },
      ),
  );
  assert.equal(request.headers.get("x-session-id"), "extraction:project-1");
  assert.equal(sent.prompt_cache_key, "extraction:project-1");
  assert.deepEqual((sent.input as { content: unknown }[])[1]?.content, [
    {
      type: "input_text",
      text: stable,
      prompt_cache_breakpoint: { mode: "explicit" },
    },
    {
      type: "input_text",
      text: " The email of this run.",
      prompt_cache_breakpoint: { mode: "explicit" },
    },
  ]);

  // Outside a scope the call keeps the session ID it was given.
  const unscoped = await openRouterRequest(provider, model, undefined, {
    sessionId: "aff_random_conversation_key",
  });
  assert.equal(unscoped.sent.prompt_cache_key, "aff_random_conversation_key");
});

/** A Responses API event stream as OpenRouter sends it. */
function responsesStream(events: readonly Record<string, unknown>[]): Response {
  return new Response(
    events
      .map(
        (event) =>
          `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`,
      )
      .join(""),
    { status: 200, headers: { "content-type": "text/event-stream" } },
  );
}

test("a Responses reply with reasoning and a tool call is replayed on the next call", async () => {
  const provider = createOpenRouterPresetProviders([
    { key: "sol-replay", model: "openrouter/openai/gpt-6.1-sol" },
  ])[0]!;
  const model = provider.getModels()[0]!;
  const reasoning = {
    type: "reasoning",
    id: "rs_1",
    summary: [{ type: "summary_text", text: "Look up the address." }],
    encrypted_content: "opaque-reasoning",
  };
  const call = {
    type: "function_call",
    id: "fc_1",
    call_id: "call_1",
    name: "match_location",
    arguments: '{"address":"Keizerslaan 12"}',
  };
  const answer = {
    type: "message",
    id: "msg_1",
    role: "assistant",
    status: "completed",
    content: [{ type: "output_text", text: "LOC-1", annotations: [] }],
  };
  const sent: Record<string, unknown>[] = [];
  const fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init);
    sent.push(JSON.parse(await request.text()) as Record<string, unknown>);
    const first = sent.length === 1;
    const output = first ? [reasoning, call] : [answer];
    return responsesStream([
      { type: "response.created", response: { id: `resp_${sent.length}` } },
      ...output.flatMap((item, index) => [
        {
          type: "response.output_item.added",
          output_index: index,
          item:
            item.type === "function_call"
              ? { ...item, arguments: "" }
              : { ...item, content: [], summary: [] },
        },
        { type: "response.output_item.done", output_index: index, item },
      ]),
      {
        type: "response.completed",
        response: {
          id: `resp_${sent.length}`,
          status: "completed",
          output,
          usage: {
            input_tokens: first ? 1_000 : 1_040,
            input_tokens_details: first
              ? { cached_tokens: 600, cache_write_tokens: 350 }
              : { cached_tokens: 1_000, cache_write_tokens: 30 },
            output_tokens: 20,
            output_tokens_details: { reasoning_tokens: 5 },
            total_tokens: first ? 1_020 : 1_060,
          },
        },
      },
    ]);
  };
  const tools = [
    {
      name: "match_location",
      description: "Find a location.",
      parameters: {
        type: "object",
        properties: { address: { type: "string" } },
        required: ["address"],
      },
    },
  ];
  const user = { role: "user" as const, content: "Order.", timestamp: 1 };
  const options = {
    apiKey: "sk-openrouter-test",
    sessionId: "session-1",
    maxRetries: 0,
    reasoningEffort: "medium",
    fetch,
  };
  const first = await provider
    .stream(
      model,
      normalizeContext({
        systemPrompt: "Instructions.",
        messages: [user],
        tools,
      }),
      options as never,
    )
    .result();
  assert.equal(first.stopReason, "toolUse");
  // Responses usage counts cache reads and writes inside input_tokens.
  assert.deepEqual(
    {
      input: first.usage.input,
      cacheRead: first.usage.cacheRead,
      cacheWrite: first.usage.cacheWrite,
      output: first.usage.output,
    },
    { input: 50, cacheRead: 600, cacheWrite: 350, output: 20 },
  );
  const toolCall = first.content.find((block) => block.type === "toolCall");
  assert.ok(toolCall?.type === "toolCall");
  assert.deepEqual(toolCall.arguments, { address: "Keizerslaan 12" });

  const second = await provider
    .stream(
      model,
      normalizeContext({
        systemPrompt: "Instructions.",
        messages: [
          user,
          first,
          {
            role: "toolResult",
            toolCallId: toolCall.id,
            toolName: "match_location",
            content: [{ type: "text", text: '{"locationId":"LOC-1"}' }],
            isError: false,
            timestamp: 2,
          },
        ],
        tools,
      }),
      options as never,
    )
    .result();
  assert.equal(second.stopReason, "stop");
  assert.deepEqual(
    second.content
      .filter((block) => block.type === "text")
      .map((block) => block.text),
    ["LOC-1"],
  );
  assert.equal(second.usage.cacheRead, 1_000);
  assert.equal(second.usage.cacheWrite, 30);

  // The second request replays the encrypted reasoning with its tool call and
  // ends in a breakpoint on the tool output.
  const replay = sent[1]!;
  assert.equal(replay.store, false);
  assert.deepEqual(replay.include, ["reasoning.encrypted_content"]);
  assert.equal(replay.previous_response_id, undefined);
  const input = replay.input as Record<string, unknown>[];
  assert.deepEqual(
    input.map((item) => item.type ?? item.role),
    ["developer", "user", "reasoning", "function_call", "function_call_output"],
  );
  assert.equal(input[2]?.encrypted_content, "opaque-reasoning");
  assert.equal(input[3]?.call_id, "call_1");
  assert.deepEqual(input[4], {
    type: "function_call_output",
    call_id: "call_1",
    output: [
      {
        type: "input_text",
        text: '{"locationId":"LOC-1"}',
        prompt_cache_breakpoint: { mode: "explicit" },
      },
    ],
  });
});

test("an OpenRouter Anthropic Messages reply with thinking, a tool call, cache usage, and provider cost is replayed on the next call", async () => {
  const { providers, registry } = projectRegistry();
  registry.activate({
    ...tenantA,
    key: "claude-replay",
    model: "openrouter/anthropic/claude-sonnet-4.6",
    routing: { zeroDataRetention: true },
    limits: {
      id: "limits-claude-replay",
      contextWindow: null,
      maxOutputTokens: null,
      promptCacheTtl: "1h",
    },
  });
  const provider = providers[0]!;
  const model = provider.getModels()[0]!;
  const sent: Record<string, unknown>[] = [];
  const requests: Request[] = [];
  const fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init);
    requests.push(request);
    sent.push(
      JSON.parse(await request.clone().text()) as Record<string, unknown>,
    );
    const first = sent.length === 1;
    if (first) {
      return responsesStream([
        {
          type: "message_start",
          message: {
            id: "msg_or_1",
            type: "message",
            role: "assistant",
            model: "anthropic/claude-sonnet-4.6",
            content: [],
            stop_reason: null,
            stop_sequence: null,
            usage: {
              input_tokens: 1_000,
              output_tokens: 0,
              cache_creation_input_tokens: 5_000,
              cache_read_input_tokens: 2_000,
              cache_creation: { ephemeral_1h_input_tokens: 5_000 },
            },
          },
        },
        {
          type: "content_block_start",
          index: 0,
          content_block: { type: "thinking", thinking: "", signature: "" },
        },
        {
          type: "content_block_delta",
          index: 0,
          delta: { type: "thinking_delta", thinking: "Look up the address." },
        },
        {
          type: "content_block_delta",
          index: 0,
          delta: { type: "signature_delta", signature: "sig-claude-1" },
        },
        { type: "content_block_stop", index: 0 },
        {
          type: "content_block_start",
          index: 1,
          content_block: { type: "text", text: "" },
        },
        {
          type: "content_block_delta",
          index: 1,
          delta: { type: "text_delta", text: "Checking location." },
        },
        { type: "content_block_stop", index: 1 },
        {
          type: "content_block_start",
          index: 2,
          content_block: {
            type: "tool_use",
            id: "toolu_1",
            name: "match_location",
            input: {},
          },
        },
        {
          type: "content_block_delta",
          index: 2,
          delta: {
            type: "input_json_delta",
            partial_json: '{"address":"Keizerslaan 12"}',
          },
        },
        { type: "content_block_stop", index: 2 },
        {
          type: "message_delta",
          delta: { stop_reason: "tool_use", stop_sequence: null },
          usage: {
            output_tokens: 120,
            cache_creation_input_tokens: 5_000,
            cache_read_input_tokens: 2_000,
            cache_creation: { ephemeral_1h_input_tokens: 5_000 },
            cost: 0.0354,
            is_byok: false,
          },
        },
        { type: "message_stop" },
      ]);
    }
    return responsesStream([
      {
        type: "message_start",
        message: {
          id: "msg_or_2",
          type: "message",
          role: "assistant",
          model: "anthropic/claude-sonnet-4.6",
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: {
            input_tokens: 200,
            output_tokens: 0,
            cache_creation_input_tokens: 400,
            cache_read_input_tokens: 7_000,
            cache_creation: { ephemeral_1h_input_tokens: 400 },
          },
        },
      },
      {
        type: "content_block_start",
        index: 0,
        content_block: { type: "text", text: "" },
      },
      {
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text: "LOC-1" },
      },
      { type: "content_block_stop", index: 0 },
      {
        type: "message_delta",
        delta: { stop_reason: "end_turn", stop_sequence: null },
        usage: {
          output_tokens: 30,
          cache_creation_input_tokens: 400,
          cache_read_input_tokens: 7_000,
          cache_creation: { ephemeral_1h_input_tokens: 400 },
          cost: 0.001,
          is_byok: true,
          cost_details: {
            upstream_inference_cost: 0.0055,
            upstream_inference_prompt_cost: 0.005,
            upstream_inference_completions_cost: 0.0005,
          },
        },
      },
      { type: "message_stop" },
    ]);
  };
  const tools = [
    {
      name: "match_location",
      description: "Find a location.",
      parameters: {
        type: "object",
        properties: { address: { type: "string" } },
        required: ["address"],
      },
    },
  ];
  const user = { role: "user" as const, content: "Order.", timestamp: 1 };
  const options = {
    apiKey: "sk-openrouter-test",
    sessionId: "session-claude-1",
    maxRetries: 0,
    fetch,
  };

  const first = await provider
    .stream(
      model,
      normalizeContext({
        systemPrompt: "Instructions.",
        messages: [user],
        tools,
      }),
      options as never,
    )
    .result();
  assert.equal(first.stopReason, "toolUse");
  assert.deepEqual(
    {
      input: first.usage.input,
      output: first.usage.output,
      cacheRead: first.usage.cacheRead,
      cacheWrite: first.usage.cacheWrite,
      cacheWrite1h: first.usage.cacheWrite1h,
      costTotal: first.usage.cost.total,
      totalFromProvider: first.usage.cost.totalFromProvider,
    },
    {
      input: 1_000,
      output: 120,
      cacheRead: 2_000,
      cacheWrite: 5_000,
      cacheWrite1h: 5_000,
      costTotal: 0.0354,
      totalFromProvider: true,
    },
  );
  const thinking = first.content.find((block) => block.type === "thinking");
  assert.ok(thinking?.type === "thinking");
  assert.equal(thinking.thinking, "Look up the address.");
  assert.equal(thinking.thinkingSignature, "sig-claude-1");
  const toolCall = first.content.find((block) => block.type === "toolCall");
  assert.ok(toolCall?.type === "toolCall");
  assert.equal(toolCall.id, "toolu_1");
  assert.deepEqual(toolCall.arguments, { address: "Keizerslaan 12" });

  const second = await provider
    .stream(
      model,
      normalizeContext({
        systemPrompt: "Instructions.",
        messages: [
          user,
          first,
          {
            role: "toolResult",
            toolCallId: toolCall.id,
            toolName: "match_location",
            content: [{ type: "text", text: '{"locationId":"LOC-1"}' }],
            isError: false,
            timestamp: 2,
          },
        ],
        tools,
      }),
      options as never,
    )
    .result();
  assert.equal(second.stopReason, "stop");
  assert.deepEqual(
    second.content
      .filter((block) => block.type === "text")
      .map((block) => block.text),
    ["LOC-1"],
  );
  assert.equal(second.usage.cacheRead, 7_000);
  assert.equal(second.usage.cacheWrite, 400);
  assert.equal(second.usage.cacheWrite1h, 400);
  assert.equal(second.usage.cost.total, 0.0065);
  assert.equal(second.usage.cost.totalFromProvider, true);

  // The second request hits OpenRouter's Anthropic Messages endpoint, keeps
  // routing and session affinity, replays thinking+signature and tool_use, and
  // marks the tool_result with the 1-hour cache breakpoint.
  assert.equal(requests.length, 2);
  const secondUrl = new URL(requests[1]!.url);
  assert.equal(
    `${secondUrl.origin}${secondUrl.pathname}`,
    "https://openrouter.ai/api/v1/messages",
  );
  assert.equal(requests[1]!.headers.get("x-session-id"), "session-claude-1");
  const replay = sent[1]!;
  assert.deepEqual(replay.provider, { zdr: true });
  assert.deepEqual(replay.system, [
    {
      type: "text",
      text: "Instructions.",
      cache_control: { type: "ephemeral", ttl: "1h" },
    },
  ]);
  const messages = replay.messages as {
    role: string;
    content: Record<string, unknown>[];
  }[];
  assert.deepEqual(
    messages.map((message) => message.role),
    ["user", "assistant", "user"],
  );
  assert.deepEqual(messages[1]?.content, [
    {
      type: "thinking",
      thinking: "Look up the address.",
      signature: "sig-claude-1",
    },
    { type: "text", text: "Checking location." },
    {
      type: "tool_use",
      id: "toolu_1",
      name: "match_location",
      input: { address: "Keizerslaan 12" },
    },
  ]);
  assert.deepEqual(messages[2]?.content, [
    {
      type: "tool_result",
      tool_use_id: "toolu_1",
      content: '{"locationId":"LOC-1"}',
      is_error: false,
      cache_control: { type: "ephemeral", ttl: "1h" },
    },
  ]);
});

test("pinned OpenRouter Claude models use Anthropic Messages and others use Responses", () => {
  const models = createOpenRouterProvider().getModels();
  assert.ok(models.some((model) => model.id.startsWith("anthropic/claude-")));
  assert.ok(models.some((model) => model.id.startsWith("openai/")));
  for (const model of models) {
    if (
      (model.id.startsWith("anthropic/claude-") ||
        model.id.startsWith("~anthropic/claude-")) &&
      !model.id.endsWith(":batch")
    ) {
      assert.equal(model.api, "anthropic-messages", model.id);
      assert.equal(model.baseUrl, "https://openrouter.ai/api", model.id);
    } else {
      assert.equal(model.api, "openai-responses", model.id);
      assert.equal(model.baseUrl, "https://openrouter.ai/api/v1", model.id);
    }
  }
});

test("hosted preset JSON is validated and the platform guard runs pre-provider", () => {
  assert.throws(() =>
    parseApprovedModelPresets([
      {
        key: "bad",
        model: "openrouter/anthropic/claude-sonnet-4.6",
        routing: { allow_fallbacks: "yes" },
      },
    ]),
  );
  const faux = createDeterministicModelProvider();
  const guarded = withPlatformTurnLimit(faux.provider, 1);
  const model = guarded.getModels()[0];
  assert.ok(model);
  assert.throws(() =>
    guarded.stream(
      model,
      normalizeContext({
        messages: [
          { role: "user", content: "hello", timestamp: 1 },
          {
            role: "assistant",
            content: [{ type: "text", text: "first" }],
            api: "fake",
            provider: "fake",
            model: "deterministic",
            usage: {
              input: 0,
              output: 0,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 0,
              cost: {
                input: 0,
                output: 0,
                cacheRead: 0,
                cacheWrite: 0,
                total: 0,
              },
            },
            stopReason: "stop",
            timestamp: 2,
          },
        ],
      }),
    ),
  );
});

test("the pinned catalog is exposed without provider credentials", () => {
  const catalog = listApprovedModelCatalog();
  assert.ok(catalog.length > 0);
  const entry = catalog[0];
  assert.ok(entry);
  // `listPrice` is present only where the catalog has a price for the model.
  assert.deepEqual(
    Object.keys(entry)
      .filter((key) => key !== "listPrice")
      .sort(),
    [
      "adaptiveThinking",
      "catalogId",
      "contextWindow",
      "effortLevels",
      "maxOutputTokens",
      "model",
      "name",
      "promptCacheTtls",
      "providerType",
      "reasoning",
      "thinkingCanBeDisabled",
    ],
  );
  assert.ok(
    catalog.some((model) => model.providerType === "openrouter") &&
      catalog.some((model) => model.providerType === "openai") &&
      catalog.some((model) => model.providerType === "anthropic") &&
      catalog.some((model) => model.providerType === "xai"),
  );
  assert.ok(entry.model.startsWith(`${entry.providerType}/`));
  assert.equal(isApprovedCatalogModel(entry.model), true);
  assert.equal(isApprovedCatalogModel("openrouter/not-a-real/model"), true);
  assert.equal(isApprovedCatalogModel("openrouter/@preset/support"), true);
  assert.equal(isApprovedCatalogModel("xai/grok-4.6", "xai"), true);
  assert.equal(isApprovedCatalogModel("fake/deterministic"), false);
  assert.ok(
    listApprovedModelCatalog("openai").every(
      (model) => model.providerType === "openai",
    ),
  );
  assert.ok(
    listApprovedModelCatalog("anthropic").every(
      (model) => model.providerType === "anthropic",
    ),
  );
  assert.ok(
    listApprovedModelCatalog("xai").every(
      (model) => model.providerType === "xai",
    ),
  );
  assert.equal(
    JSON.stringify(catalog).toLowerCase().includes("apikey") ||
      JSON.stringify(catalog).toLowerCase().includes("authorization"),
    false,
  );
});

test("OpenRouter live catalog combines models and saved presets", async () => {
  const requests: string[] = [];
  const fetcher = async (input: string | URL | Request) => {
    const url = String(input);
    requests.push(url);
    if (url.includes("/models?")) {
      return new Response(
        JSON.stringify({
          data: [
            {
              id: "openai/gpt-5.4",
              name: "GPT-5.4",
              context_length: 1_048_576,
              architecture: { output_modalities: ["text"] },
              top_provider: { max_completion_tokens: 65_536 },
              supported_parameters: ["temperature", "reasoning"],
            },
          ],
          total_count: 1,
          links: { next: null },
        }),
      );
    }
    if (url.includes("/presets?")) {
      return new Response(
        JSON.stringify({
          data: [
            {
              slug: "support-agent",
              name: "Support agent",
              designated_version: {
                config: { model: "anthropic/claude-sonnet-4.6" },
              },
            },
          ],
          total_count: 1,
        }),
      );
    }
    throw new Error(`unexpected request ${url}`);
  };
  const catalog = await listOpenRouterModelCatalog({
    apiKey: "sk-openrouter-test",
    search: "support",
    fetcher: fetcher as typeof fetch,
  });
  assert.deepEqual(
    catalog.map((entry) => entry.model),
    ["openrouter/@preset/support-agent"],
  );
  assert.equal(catalog[0]?.suggestedApiFormat, "anthropic-messages");
  const all = await listOpenRouterModelCatalog({
    apiKey: "sk-openrouter-test",
    fetcher: fetcher as typeof fetch,
  });
  assert.deepEqual(all.map((entry) => entry.model).sort(), [
    "openrouter/@preset/support-agent",
    "openrouter/openai/gpt-5.4",
  ]);
  assert.ok(requests.every((url) => !url.includes("sk-openrouter-test")));
});

test("OpenRouter PDF verification requires an active single model and an available file route", async () => {
  const id = "openai/gpt-4.1";
  const model = createOpenRouterProvider()
    .getModels()
    .find((entry) => entry.id === id);
  assert.ok(model);
  const preset = { ...model, id: "@preset/reader" };
  let config: Record<string, unknown> = { model: id };
  let status = "active";
  let endpointStatus = 0;
  let endpointRequests = 0;
  const urls: string[] = [];
  const options = {
    apiKey: "test-only",
    fetch: (async (input: string | URL | Request) => {
      const url = String(input);
      urls.push(url);
      if (url.endsWith("/presets/reader"))
        return Response.json({
          data: { slug: "reader", status, designated_version: { config } },
        });
      endpointRequests++;
      return Response.json({
        data: {
          id,
          architecture: { input_modalities: ["file"] },
          endpoints: [{ status: endpointStatus }],
        },
      });
    }) as typeof fetch,
  };
  assert.equal(await verifyOpenRouterPdf(model, options), true);
  assert.equal(await verifyOpenRouterPdf(preset, options), true);
  assert.deepEqual(urls, [
    "https://openrouter.ai/api/v1/models/openai/gpt-4.1/endpoints",
    "https://openrouter.ai/api/v1/presets/reader",
    "https://openrouter.ai/api/v1/models/openai/gpt-4.1/endpoints",
  ]);
  assert.equal(
    await verifyOpenRouterPdf(
      { ...preset, baseUrl: "https://example.org/api/v1" },
      options,
    ),
    false,
  );
  assert.equal(
    await verifyOpenRouterPdf({ ...preset, id: "@preset/../other" }, options),
    false,
  );
  assert.equal(urls.length, 3);
  endpointStatus = -1;
  assert.equal(await verifyOpenRouterPdf(preset, options), false);
  endpointStatus = 0;
  status = "disabled";
  assert.equal(await verifyOpenRouterPdf(preset, options), false);
  status = "active";
  for (config of [
    {},
    { model: "@preset/nested" },
    { models: [id, "other/model"] },
    { model: id, fallbacks: ["other/model"] },
    { model: id, plugins: [{ id: "file-parser", enabled: false }] },
    {
      model: id,
      plugins: [{ id: "file-parser", pdf: { engine: "mistral-ocr" } }],
    },
  ])
    assert.equal(await verifyOpenRouterPdf(preset, options), false);
  assert.equal(endpointRequests, 3);
});

test("OpenAI live catalog exposes account-available Responses models", async () => {
  let request: Request | undefined;
  const fetcher = async (input: string | URL | Request, init?: RequestInit) => {
    request = new Request(input, init);
    return new Response(
      JSON.stringify({
        object: "list",
        data: [
          { id: "gpt-5.6-sol", object: "model", owned_by: "openai" },
          { id: "gpt-4.1-mini", object: "model", owned_by: "openai" },
          {
            id: "text-embedding-3-large",
            object: "model",
            owned_by: "openai-internal",
          },
          { id: "gpt-5.6-sol", object: "model", owned_by: "openai" },
        ],
      }),
      { headers: { "content-type": "application/json" } },
    );
  };

  const catalog = await listOpenAIModelCatalog({
    apiKey: "sk-openai-test",
    fetcher: fetcher as typeof fetch,
  });

  assert.deepEqual(
    catalog.map((entry) => entry.model),
    ["openai/gpt-4.1-mini", "openai/gpt-5.6-sol"],
  );
  const filtered = await listOpenAIModelCatalog({
    apiKey: "sk-openai-test",
    search: "5.6",
    fetcher: fetcher as typeof fetch,
  });
  assert.deepEqual(
    filtered.map((entry) => entry.model),
    ["openai/gpt-5.6-sol"],
  );
  assert.equal(request?.url, "https://api.openai.com/v1/models");
  assert.equal(request?.headers.get("authorization"), "Bearer sk-openai-test");
  assert.equal(request?.url.includes("sk-openai-test"), false);
});

test("OpenAI live discovery includes new Responses models without a pinned catalog release", async () => {
  const ids = [
    "gpt-6-astra",
    "gpt-6-astra",
    "gpt-6-astra-2026-09-08",
    "gpt-7-future",
    "o8-mini",
    "gpt-4.1-mini-2099-01-01",
    "gpt-5.6-sol",
    "gpt-7-audio-preview",
    "gpt-7-realtime",
    "gpt-realtime-2.1",
    "gpt-7-transcribe",
    "gpt-7-search-api",
    "o8-deep-research",
    "gpt-image-3",
    "text-embedding-3-large",
    "whisper-1",
    "gpt-3.5-turbo-instruct",
    "gpt-7/unsafe",
    "other-model",
  ];
  const fetcher = async () =>
    new Response(
      JSON.stringify({ data: [...ids.map((id) => ({ id })), {}, { id: 42 }] }),
    );
  const entries = await listOpenAIModelCatalog({ apiKey: "mock-key", fetcher });
  assert.deepEqual(
    entries.map((entry) => entry.catalogId),
    [
      "gpt-4.1-mini-2099-01-01",
      "gpt-5.6-sol",
      "gpt-6-astra",
      "gpt-6-astra-2026-09-08",
      "gpt-7-future",
      "o8-mini",
    ],
  );
  const astra = entries.find((entry) => entry.catalogId === "gpt-6-astra");
  // Pi's pinned catalog stops Astra's window at the long-context price tier.
  assert.equal(astra?.contextWindow, 272_000);
  assert.equal(astra?.maxOutputTokens, 128_000);
  assert.equal(astra?.thinkingCanBeDisabled, false);
  assert.deepEqual(astra?.effortLevels, [
    "low",
    "medium",
    "high",
    "xhigh",
    "max",
  ]);
  const unknown = entries.find((entry) => entry.catalogId === "gpt-7-future");
  assert.equal(unknown?.contextWindow, null);
  assert.equal(unknown?.maxOutputTokens, null);
  assert.equal(unknown?.runtimeSupported, false);
  assert.deepEqual(
    (
      await listOpenAIModelCatalog({
        apiKey: "mock-key",
        fetcher,
        search: "ASTRA",
        limit: 1,
      })
    ).map((entry) => entry.catalogId),
    ["gpt-6-astra"],
  );
  // Live account membership is authoritative, including removal on a later fetch.
  assert.deepEqual(
    await listOpenAIModelCatalog({
      apiKey: "mock-key",
      fetcher: async () => new Response(JSON.stringify({ data: [] })),
    }),
    [],
  );
  for (const id of ["gpt-6-astra"])
    assert.equal(isApprovedCatalogModel(`openai/${id}`, "openai"), true);
  for (const id of [
    "gpt-6-astra-2026-09-08",
    "gpt-7-future",
    "o8-mini",
    "gpt-7-audio-preview",
    "gpt-7/unsafe",
    "text-embedding-3-large",
  ])
    assert.equal(isApprovedCatalogModel(`openai/${id}`, "openai"), false);
});

test("OpenAI live catalog rejects provider errors and malformed responses", async () => {
  await assert.rejects(
    listOpenAIModelCatalog({
      apiKey: "sk-openai-test",
      fetcher: (async () =>
        new Response(null, { status: 401 })) as typeof fetch,
    }),
    /OpenAI catalog request failed with 401/u,
  );
  await assert.rejects(
    listOpenAIModelCatalog({
      apiKey: "sk-openai-test",
      fetcher: (async () =>
        new Response(JSON.stringify({ object: "list" }))) as typeof fetch,
    }),
    /OpenAI catalog response was not a list/u,
  );
});

test("Anthropic live catalog paginates account models and exposes capabilities", async () => {
  const requests: Request[] = [];
  const fetcher = async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init);
    requests.push(request);
    const afterId = new URL(request.url).searchParams.get("after_id");
    return new Response(
      JSON.stringify(
        afterId
          ? {
              data: [
                {
                  id: "claude-haiku-4-5",
                  display_name: "Claude Haiku 4.5",
                  max_input_tokens: 200_000,
                  max_tokens: 64_000,
                  capabilities: {
                    thinking: {
                      supported: true,
                      types: { adaptive: { supported: false } },
                    },
                    effort: { high: { supported: true } },
                  },
                },
              ],
              has_more: false,
              last_id: "claude-haiku-4-5",
            }
          : {
              data: [
                {
                  id: "claude-sonnet-5",
                  display_name: "Claude Sonnet 5",
                  max_input_tokens: 1_000_000,
                  max_tokens: 128_000,
                  capabilities: {
                    thinking: {
                      supported: true,
                      types: { adaptive: { supported: true } },
                    },
                    effort: {
                      low: { supported: true },
                      medium: { supported: true },
                      high: { supported: true },
                      xhigh: { supported: true },
                      max: { supported: true },
                    },
                  },
                },
                { id: "not-in-pinned-runtime", display_name: "Unknown" },
              ],
              has_more: true,
              last_id: "claude-sonnet-5",
            },
      ),
      { headers: { "content-type": "application/json" } },
    );
  };

  const catalog = await listAnthropicModelCatalog({
    apiKey: "sk-ant-test",
    fetcher: fetcher as typeof fetch,
  });
  assert.deepEqual(
    catalog.map((entry) => entry.model),
    ["anthropic/claude-haiku-4-5", "anthropic/claude-sonnet-5"],
  );
  const sonnet = catalog.find(
    (entry) => entry.model === "anthropic/claude-sonnet-5",
  );
  assert.equal(sonnet?.adaptiveThinking, true);
  assert.deepEqual(sonnet?.effortLevels, [
    "low",
    "medium",
    "high",
    "xhigh",
    "max",
  ]);
  assert.equal(sonnet?.contextWindow, 1_000_000);
  assert.equal(sonnet?.maxOutputTokens, 128_000);
  assert.equal(requests.length, 2);
  assert.equal(requests[0]?.headers.get("x-api-key"), "sk-ant-test");
  assert.equal(requests[0]?.headers.get("anthropic-version"), "2023-06-01");
  assert.equal(requests[0]?.url.includes("sk-ant-test"), false);
});

test("xAI live catalog exposes dynamically available Grok language models", async () => {
  let request: Request | undefined;
  const fetcher = async (input: string | URL | Request, init?: RequestInit) => {
    request = new Request(input, init);
    return new Response(
      JSON.stringify({
        models: [
          {
            id: "grok-4.6",
            context_length: 500_000,
            input_modalities: ["text", "image"],
            output_modalities: ["text"],
          },
          {
            id: "grok-imagine-image",
            context_length: 1_024,
            input_modalities: ["text"],
            output_modalities: ["image"],
          },
          {
            id: "grok-4.6",
            context_length: 500_000,
            output_modalities: ["text"],
          },
        ],
      }),
      { headers: { "content-type": "application/json" } },
    );
  };

  const catalog = await listXAIModelCatalog({
    apiKey: "xai-test-secret",
    fetcher: fetcher as typeof fetch,
  });
  assert.deepEqual(
    catalog.map((entry) => entry.model),
    ["xai/grok-4.6"],
  );
  assert.equal(catalog[0]?.contextWindow, 500_000);
  assert.equal(catalog[0]?.reasoning, true);
  assert.equal(catalog[0]?.thinkingCanBeDisabled, false);
  assert.deepEqual(catalog[0]?.effortLevels, [
    "low",
    "medium",
    "high",
    "xhigh",
  ]);
  assert.equal(request?.url, "https://api.x.ai/v1/language-models");
  assert.equal(request?.headers.get("authorization"), "Bearer xai-test-secret");
  assert.equal(request?.url.includes("xai-test-secret"), false);

  const filtered = await listXAIModelCatalog({
    apiKey: "xai-test-secret",
    search: "not-present",
    fetcher: fetcher as typeof fetch,
  });
  assert.deepEqual(filtered, []);
});

test("xAI offers xhigh only from Grok 4.6, as xAI documents", async () => {
  const catalog = await listXAIModelCatalog({
    apiKey: "xai-test-secret",
    fetcher: (async () =>
      new Response(
        JSON.stringify({
          models: ["grok-4.3", "grok-4.5", "grok-4.6"].map((id) => ({
            id,
            output_modalities: ["text"],
          })),
        }),
        { headers: { "content-type": "application/json" } },
      )) as typeof fetch,
  });
  assert.deepEqual(
    Object.fromEntries(
      catalog.map((entry) => [entry.model, entry.effortLevels]),
    ),
    {
      "xai/grok-4.3": ["low", "medium", "high"],
      "xai/grok-4.5": ["low", "medium", "high"],
      "xai/grok-4.6": ["low", "medium", "high", "xhigh"],
    },
  );
});

test("Bedrock catalog is the pinned Pi list and presets accept any model id", async () => {
  const catalog = await listBedrockModelCatalog({ search: "sonnet-5" });
  const entry = catalog.find(
    (item) => item.model === "bedrock/eu.anthropic.claude-sonnet-5",
  );
  assert.equal(entry?.providerType, "bedrock");
  assert.equal(entry?.catalogId, "eu.anthropic.claude-sonnet-5");
  assert.ok(catalog.every((item) => item.catalogId.includes("sonnet-5")));
  assert.ok(
    listApprovedModelCatalog("bedrock").some(
      (item) => item.model === entry?.model,
    ),
  );
  assert.equal(
    isApprovedCatalogModel("bedrock/eu.anthropic.claude-sonnet-5", "bedrock"),
    true,
  );
  assert.equal(
    isApprovedCatalogModel("bedrock/eu.anthropic.claude-sonnet-5", "xai"),
    false,
  );

  const providers: Provider[] = [];
  const registry = new ProjectModelPresetRegistry({
    deployment: new ImmutableModelPresetRegistry(DEFAULT_LOCAL_PRESETS, {
      hostedEnabled: false,
    }),
    registerProvider: (provider) => providers.push(provider),
  });
  const bedrock = {
    ...tenantA,
    providerType: "bedrock" as const,
    apiKey: "ABSKbedrock-runtime-secret",
    routing: {},
  };
  const resolved = registry.activate({
    ...bedrock,
    key: "claude-sonnet-5-bedrock-v1",
    model: "bedrock/eu.anthropic.claude-sonnet-5",
  });
  assert.equal(resolved.approvedModel, "bedrock/eu.anthropic.claude-sonnet-5");
  assert.equal(resolved.settings, null);
  const model = providers[0]?.getModels()[0];
  assert.equal(model?.api, "bedrock-converse-stream");
  assert.equal(model?.id, "eu.anthropic.claude-sonnet-5");
  assert.equal(
    model?.baseUrl,
    `https://bedrock-runtime.${process.env.AWS_REGION?.trim() || "eu-central-1"}.amazonaws.com`,
  );

  // Ids outside the pinned list get a dynamic model definition.
  registry.activate({
    ...bedrock,
    key: "qwen-coder-v1",
    model: "bedrock/qwen.qwen3-coder-30b-a3b-v1:0",
  });
  const dynamic = providers[1]?.getModels()[0];
  assert.equal(dynamic?.id, "qwen.qwen3-coder-30b-a3b-v1:0");
  assert.equal(dynamic?.api, "bedrock-converse-stream");

  assert.throws(() =>
    registry.activate({
      ...bedrock,
      key: "claude-sonnet-5-bedrock-v2",
      model: "bedrock/eu.anthropic.claude-sonnet-5",
      settings: { textFormat: "text", effort: "low" },
    }),
  );
});

test("xAI live catalog rejects provider errors and malformed responses", async () => {
  await assert.rejects(
    listXAIModelCatalog({
      apiKey: "xai-test-secret",
      fetcher: (async () =>
        new Response(null, { status: 401 })) as typeof fetch,
    }),
    /xAI catalog request failed with 401/u,
  );
  await assert.rejects(
    listXAIModelCatalog({
      apiKey: "xai-test-secret",
      fetcher: (async () =>
        new Response(JSON.stringify({ data: [] }))) as typeof fetch,
    }),
    /xAI catalog response was not a language-model list/u,
  );
});

test("provider-neutral policy maps onto the OpenRouter routing contract", () => {
  assert.equal(toOpenRouterRouting({}), undefined);
  assert.deepEqual(
    toOpenRouterRouting({
      allowFallbacks: false,
      requireParameters: true,
      dataCollection: "deny",
      zeroDataRetention: true,
      providerOrder: ["anthropic", "google"],
      providerAllowlist: ["anthropic"],
      providerDenylist: ["novita"],
      sort: "latency",
      maxPromptPriceUsdPerMillion: 12.5,
      maxCompletionPriceUsdPerMillion: 40,
    }),
    {
      allow_fallbacks: false,
      require_parameters: true,
      data_collection: "deny",
      zdr: true,
      order: ["anthropic", "google"],
      only: ["anthropic"],
      ignore: ["novita"],
      sort: "latency",
      max_price: { prompt: 12.5, completion: 40 },
    },
  );
});

function projectRegistry() {
  const registered: string[] = [];
  const providers: Provider[] = [];
  const registry = new ProjectModelPresetRegistry({
    deployment: new ImmutableModelPresetRegistry(DEFAULT_LOCAL_PRESETS, {
      hostedEnabled: false,
    }),
    registerProvider: (provider) => {
      registered.push(provider.id);
      providers.push(provider);
    },
  });
  return { providers, registered, registry };
}

const tenantA = {
  organizationId: "00000000-0000-4000-8000-000000000001",
  projectId: "00000000-0000-4000-8000-000000000002",
  providerId: "00000000-0000-4000-8000-000000000003",
  providerType: "openrouter" as const,
  apiKey: "sk-openrouter-tenant-a",
  credentialVersion: 1,
};
const tenantB = {
  organizationId: "00000000-0000-4000-8000-000000000001",
  projectId: "00000000-0000-4000-8000-000000000012",
  providerId: "00000000-0000-4000-8000-000000000013",
  providerType: "openrouter" as const,
  apiKey: "sk-openrouter-tenant-b",
  credentialVersion: 1,
};

test("project presets resolve only inside their own project", () => {
  const { providers, registered, registry } = projectRegistry();
  registry.activate({
    ...tenantA,
    key: "claude-sonnet-4-6-zdr-v1",
    model: "openrouter/anthropic/claude-sonnet-4.6",
    routing: { zeroDataRetention: true, providerAllowlist: ["anthropic"] },
  });
  const resolved = registry.resolve("claude-sonnet-4-6-zdr-v1", tenantA);
  assert.equal(resolved.origin, "project");
  assert.equal(
    resolved.approvedModel,
    "openrouter/anthropic/claude-sonnet-4.6",
  );
  assert.match(resolved.model, /^project-model-[0-9a-f]{24}\//u);
  assert.equal(registered.length, 1);
  const projectModel = providers[0]?.getModels()[0];
  assert.ok(projectModel);
  assert.equal(projectModel.api, "anthropic-messages");
  const compat = projectModel.compat as
    { readonly sessionAffinityFormat?: string } | undefined;
  assert.equal(compat?.sessionAffinityFormat, "openrouter");
  assert.throws(
    () => registry.resolve("claude-sonnet-4-6-zdr-v1", tenantB),
    /not approved/u,
  );
  assert.equal(
    registry.resolve("local-default", tenantB).model,
    "fake/deterministic",
  );
});

test("two projects sharing a preset key keep separate provider identities", () => {
  const { registered, registry } = projectRegistry();
  const a = registry.activate({
    ...tenantA,
    key: "shared-key-v1",
    model: "openrouter/anthropic/claude-sonnet-4.6",
    routing: { zeroDataRetention: true },
  });
  const b = registry.activate({
    ...tenantB,
    key: "shared-key-v1",
    model: "openrouter/anthropic/claude-sonnet-4.6",
    routing: {},
  });
  assert.notEqual(a.model, b.model);
  assert.equal(new Set(registered).size, 2);
});

test("activation is idempotent and append only", () => {
  const { registered, registry } = projectRegistry();
  const preset = {
    ...tenantA,
    key: "stable-v1",
    model: "openrouter/anthropic/claude-sonnet-4.6",
    routing: { zeroDataRetention: true },
  };
  assert.equal(
    registry.activate(preset).model,
    registry.activate({ ...preset, routing: { zeroDataRetention: true } })
      .model,
  );
  assert.equal(registered.length, 1);
  assert.throws(
    () =>
      registry.activate({ ...preset, routing: { zeroDataRetention: false } }),
    /changed after activation/u,
  );
  assert.throws(
    () => registry.activate({ ...preset, model: "openrouter/openai/gpt-5.1" }),
    /changed after activation/u,
  );
});

test("activation refuses mismatched provider models", () => {
  const { registry } = projectRegistry();
  assert.throws(
    () =>
      registry.activate({
        ...tenantA,
        key: "arbitrary-v1",
        model: "some-provider/whatever",
        routing: {},
      }),
    /pinned openrouter catalog/u,
  );
});

test("OpenRouter project presets can use live model ids and saved preset references", () => {
  const providers: Provider[] = [];
  const registry = new ProjectModelPresetRegistry({
    deployment: new ImmutableModelPresetRegistry(DEFAULT_LOCAL_PRESETS, {
      hostedEnabled: false,
    }),
    registerProvider: (provider) => providers.push(provider),
  });
  const liveModel = registry.activate({
    ...tenantA,
    key: "live-openrouter-v1",
    model: "openrouter/new-provider/new-model",
    routing: {},
  });
  const savedPreset = registry.activate({
    ...tenantA,
    key: "openrouter-preset-v1",
    model: "openrouter/@preset/support-agent",
    routing: { allowFallbacks: false },
  });
  assert.equal(liveModel.approvedModel, "openrouter/new-provider/new-model");
  assert.equal(savedPreset.approvedModel, "openrouter/@preset/support-agent");
  assert.equal(providers.at(0)?.getModels()[0]?.id, "new-provider/new-model");
  assert.equal(providers.at(1)?.getModels()[0]?.id, "@preset/support-agent");
});

test("OpenRouter EU presets call the EU host with their routing policy", async () => {
  const { providers, registry } = projectRegistry();
  const eu = {
    ...tenantA,
    providerType: "openrouter-eu" as const,
    apiKey: "sk-openrouter-eu-tenant-a",
  };
  const resolved = registry.activate({
    ...eu,
    key: "claude-sonnet-4-6-eu-v1",
    model: "openrouter-eu/anthropic/claude-sonnet-4.6",
    routing: { zeroDataRetention: true, providerAllowlist: ["anthropic"] },
  });
  assert.equal(
    resolved.approvedModel,
    "openrouter-eu/anthropic/claude-sonnet-4.6",
  );
  assert.equal(resolved.settings, null);
  const provider = providers[0];
  const model = provider?.getModels()[0];
  assert.ok(provider && model);
  assert.equal(model.id, "anthropic/claude-sonnet-4.6");
  assert.equal(model.api, "anthropic-messages");
  assert.equal(model.baseUrl, "https://eu.openrouter.ai/api");
  assert.equal(provider.name, "OpenRouter EU (claude-sonnet-4-6-eu-v1)");
  const { sent, request } = await openRouterRequest(provider, model);
  const euUrl = new URL(request.url);
  assert.equal(
    `${euUrl.origin}${euUrl.pathname}`,
    "https://eu.openrouter.ai/api/v1/messages",
  );
  assert.deepEqual(sent.provider, { zdr: true, only: ["anthropic"] });

  // Live ids and saved preset references outside the pinned list still run
  // on the EU host.
  registry.activate({
    ...eu,
    key: "eu-live-model-v1",
    model: "openrouter-eu/mistralai/new-model",
    routing: {},
  });
  const live = providers[1]?.getModels()[0];
  assert.equal(live?.id, "mistralai/new-model");
  assert.equal(live?.baseUrl, "https://eu.openrouter.ai/api/v1");

  assert.throws(
    () =>
      registry.activate({
        ...eu,
        key: "claude-sonnet-4-6-eu-v2",
        model: "openrouter-eu/anthropic/claude-sonnet-4.6",
        routing: {},
        settings: { textFormat: "text", effort: "low" },
      }),
    /OpenRouter model presets do not support direct generation settings/u,
  );
  // A global OpenRouter reference is not an EU model, and the other way round.
  assert.throws(
    () =>
      registry.activate({
        ...eu,
        key: "claude-sonnet-4-6-eu-v3",
        model: "openrouter/anthropic/claude-sonnet-4.6",
        routing: {},
      }),
    /pinned openrouter-eu catalog/u,
  );
  assert.equal(
    isApprovedCatalogModel(
      "openrouter-eu/anthropic/claude-sonnet-4.6",
      "openrouter",
    ),
    false,
  );
  assert.equal(
    isApprovedCatalogModel(
      "openrouter-eu/anthropic/claude-sonnet-4.6",
      "openrouter-eu",
    ),
    true,
  );
});

test("OpenRouter EU live catalog lists the EU host's models under its own prefix", async () => {
  const requests: string[] = [];
  const fetcher = async (input: string | URL | Request) => {
    const url = String(input);
    requests.push(url);
    if (url.includes("/models?"))
      return new Response(
        JSON.stringify({
          data: [
            {
              id: "mistralai/mistral-medium-3.1",
              name: "Mistral Medium 3.1",
              context_length: 131_072,
              architecture: { output_modalities: ["text"] },
              supported_parameters: ["temperature"],
            },
          ],
          total_count: 1,
        }),
      );
    if (url.includes("/presets?"))
      return new Response(
        JSON.stringify({
          data: [{ slug: "eu-support", name: "EU support" }],
          total_count: 1,
        }),
      );
    throw new Error(`unexpected request ${url}`);
  };
  const catalog = await listOpenRouterModelCatalog({
    apiKey: "sk-openrouter-eu-test",
    providerType: "openrouter-eu",
    fetcher: fetcher as typeof fetch,
  });
  assert.deepEqual(
    catalog.map((entry) => [entry.providerType, entry.model]).sort(),
    [
      ["openrouter-eu", "openrouter-eu/@preset/eu-support"],
      ["openrouter-eu", "openrouter-eu/mistralai/mistral-medium-3.1"],
    ],
  );
  assert.ok(requests.length > 0);
  assert.ok(
    requests.every((url) => url.startsWith("https://eu.openrouter.ai/api/v1/")),
  );

  const pinned = listApprovedModelCatalog("openrouter-eu");
  assert.ok(pinned.length > 0);
  assert.ok(
    pinned.every(
      (entry) =>
        entry.providerType === "openrouter-eu" &&
        entry.model === `openrouter-eu/${entry.catalogId}`,
    ),
  );
  assert.ok(
    listApprovedModelCatalog().every(
      (entry) => entry.providerType !== "openrouter-eu",
    ),
  );
});

test("an existing project preset wins over a later deployment key collision", () => {
  const registered: string[] = [];
  const registry = new ProjectModelPresetRegistry({
    deployment: new ImmutableModelPresetRegistry(
      [
        ...DEFAULT_LOCAL_PRESETS,
        {
          key: "stable-v1",
          model: "openrouter/openai/gpt-5.1",
        },
      ],
      { hostedEnabled: true },
    ),
    registerProvider: (provider) => registered.push(provider.id),
  });
  const project = registry.activate({
    ...tenantA,
    key: "stable-v1",
    model: "openrouter/anthropic/claude-sonnet-4.6",
    routing: { zeroDataRetention: true },
  });
  assert.equal(registry.resolve("stable-v1", tenantA), project);
  assert.equal(project.origin, "project");
  assert.equal(project.approvedModel, "openrouter/anthropic/claude-sonnet-4.6");
  assert.equal(registered.length, 1);
  assert.equal(registry.resolve("stable-v1", tenantB).origin, "deployment");
});

test("OpenAI project presets use direct routing and credentials can rotate", async () => {
  const providers: Provider[] = [];
  const registry = new ProjectModelPresetRegistry({
    deployment: new ImmutableModelPresetRegistry(DEFAULT_LOCAL_PRESETS, {
      hostedEnabled: false,
    }),
    registerProvider: (provider) => providers.push(provider),
  });
  const input = {
    ...tenantA,
    providerType: "openai" as const,
    apiKey: "sk-openai-first-key",
    key: "gpt-direct-v1",
    model: "openai/gpt-5.1",
    routing: {},
  };
  const first = registry.activate(input);
  const rotated = registry.activate({
    ...input,
    apiKey: "sk-openai-rotated-key",
    credentialVersion: 2,
  });
  assert.equal(first.model, rotated.model);
  assert.equal(providers.length, 2);
  const auth = await providers.at(-1)?.auth.apiKey?.resolve({
    ctx: {
      env: async () => undefined,
      fileExists: async () => false,
    },
    signal: new AbortController().signal,
  });
  assert.equal(auth?.auth.apiKey, "sk-openai-rotated-key");
  assert.throws(
    () => registry.activate({ ...input, routing: { allowFallbacks: false } }),
    /do not support routing policy/u,
  );
});

test("xAI project preset settings reach Grok through the Responses API", async () => {
  const providers: Provider[] = [];
  const registry = new ProjectModelPresetRegistry({
    deployment: new ImmutableModelPresetRegistry(DEFAULT_LOCAL_PRESETS, {
      hostedEnabled: false,
    }),
    registerProvider: (provider) => providers.push(provider),
  });
  const resolved = registry.activate({
    ...tenantA,
    providerType: "xai",
    apiKey: "xai-runtime-secret",
    key: "grok-4-6-v1",
    model: "xai/grok-4.6",
    routing: {},
    settings: { textFormat: "text", effort: "low" },
  });
  assert.equal(resolved.approvedModel, "xai/grok-4.6");
  assert.deepEqual(resolved.settings, {
    textFormat: "text",
    effort: "low",
  });
  const provider = providers[0];
  const model = provider?.getModels()[0];
  assert.ok(provider);
  assert.ok(model);
  assert.equal(model.id, "grok-4.6");
  assert.equal(model.provider, provider.id);
  assert.equal(model.baseUrl, "https://api.x.ai/v1");
  assert.equal(model.api, "openai-responses");
  assert.equal(model.reasoning, true);
  const auth = await provider.auth.apiKey?.resolve({
    ctx: {
      env: async () => undefined,
      fileExists: async () => false,
    },
    signal: new AbortController().signal,
  });
  assert.equal(auth?.auth.apiKey, "xai-runtime-secret");
  let payload: Record<string, unknown> | undefined;
  const response = await provider
    .streamSimple(
      model,
      normalizeContext({
        messages: [{ role: "user", content: "Say hello.", timestamp: 1 }],
      }),
      {
        apiKey: "xai-runtime-secret",
        reasoning: "low",
        maxRetries: 0,
        fetch: async (_input, init) => {
          payload = JSON.parse(String(init?.body)) as Record<string, unknown>;
          return new Response(
            JSON.stringify({ error: { message: "expected test stop" } }),
            {
              status: 503,
              headers: { "content-type": "application/json" },
            },
          );
        },
      },
    )
    .result();
  assert.equal(response.stopReason, "error");
  assert.equal(
    (payload?.reasoning as Record<string, unknown> | undefined)?.effort,
    "low",
  );
  assert.deepEqual(payload?.text, { format: { type: "text" } });
});

test("OpenAI project preset settings reach the Responses API payload", async () => {
  const providers: Provider[] = [];
  const registry = new ProjectModelPresetRegistry({
    deployment: new ImmutableModelPresetRegistry(DEFAULT_LOCAL_PRESETS, {
      hostedEnabled: false,
    }),
    registerProvider: (provider) => providers.push(provider),
  });
  const resolved = registry.activate({
    ...tenantA,
    providerType: "openai",
    apiKey: "sk-openai-settings-test",
    key: "gpt-5-6-terra-v1",
    model: "openai/gpt-5.6-terra",
    routing: {},
    settings: {
      textFormat: "text",
      mode: "standard",
      effort: "medium",
      verbosity: "medium",
      summary: "auto",
    },
  });
  assert.equal(
    resolved.settings && "effort" in resolved.settings
      ? resolved.settings.effort
      : undefined,
    "medium",
  );
  const provider = providers[0];
  const model = provider?.getModels()[0];
  assert.ok(provider);
  assert.ok(model);
  let payload: Record<string, unknown> | undefined;
  const response = await provider
    .streamSimple(
      model,
      normalizeContext({
        messages: [{ role: "user", content: "Say hello.", timestamp: 1 }],
      }),
      {
        apiKey: "sk-openai-settings-test",
        reasoning: "medium",
        maxRetries: 0,
        fetch: async (_input, init) => {
          payload = JSON.parse(String(init?.body)) as Record<string, unknown>;
          return new Response(
            JSON.stringify({ error: { message: "expected test stop" } }),
            {
              status: 503,
              headers: { "content-type": "application/json" },
            },
          );
        },
      },
    )
    .result();
  assert.equal(response.stopReason, "error");
  assert.deepEqual(payload?.text, {
    format: { type: "text" },
    verbosity: "medium",
  });
  assert.deepEqual(payload?.reasoning, {
    effort: "medium",
    mode: "standard",
    summary: "auto",
  });
});

test("Astra activates and sends its exact ID and tool schemas through Responses", async () => {
  for (const id of ["gpt-6-astra"]) {
    const providers: Provider[] = [];
    const registry = new ProjectModelPresetRegistry({
      deployment: new ImmutableModelPresetRegistry(DEFAULT_LOCAL_PRESETS, {
        hostedEnabled: false,
      }),
      registerProvider: (provider) => providers.push(provider),
    });
    registry.activate({
      ...tenantA,
      providerType: "openai",
      apiKey: "mock-key",
      key: "live-v1",
      model: `openai/${id}`,
      routing: {},
    });
    const provider = providers[0]!;
    const model = provider.getModels()[0]!;
    assert.equal(model.id, id);
    assert.equal(model.api, "openai-responses");
    assert.equal(model.maxTokens, 128_000);
    assert.equal(model.cost.input, 10);
    assert.equal(model.cost.output, 50);
    for (const method of ["stream", "streamSimple"] as const) {
      let payload: Record<string, unknown> | undefined;
      let url: string | undefined;
      const response = await provider[method](
        model,
        normalizeContext({
          messages: [{ role: "user", content: "Check status", timestamp: 1 }],
          tools: [
            {
              name: "status",
              description: "Read status",
              parameters: { type: "object", properties: {} },
            },
          ],
        }),
        {
          apiKey: "mock-key",
          maxRetries: 0,
          reasoning: "medium",
          reasoningEffort: "medium",
          fetch: async (input, init) => {
            url = String(input);
            payload = JSON.parse(String(init?.body)) as Record<string, unknown>;
            return new Response(
              JSON.stringify({ error: { message: "expected test stop" } }),
              { status: 503, headers: { "content-type": "application/json" } },
            );
          },
        },
      ).result();
      assert.equal(response.stopReason, "error");
      assert.equal(url, "https://api.openai.com/v1/responses");
      assert.equal(payload?.model, id);
      assert.equal(
        (payload?.reasoning as Record<string, unknown>)?.effort,
        "medium",
      );
      // Models with additional_tools declare every tool in input items.
      const declared = (payload?.input as Array<Record<string, unknown>>).find(
        (item) => item.type === "additional_tools",
      );
      assert.equal(payload?.tools, undefined);
      assert.equal(
        (declared?.tools as Array<Record<string, unknown>>)?.[0]?.name,
        "status",
      );
    }
  }
  const { registry } = projectRegistry();
  assert.throws(
    () =>
      registry.activate({
        ...tenantA,
        providerType: "openai",
        key: "unknown-v1",
        model: "openai/gpt-7-future",
        routing: {},
      }),
    /not present/,
  );
  assert.throws(
    () =>
      registry.activate({
        ...tenantA,
        providerType: "openai",
        key: "astra-none-v1",
        model: "openai/gpt-6-astra",
        routing: {},
        settings: {
          textFormat: "text",
          mode: "standard",
          effort: "none",
          verbosity: "medium",
          summary: "auto",
        },
      }),
    /requires reasoning effort/,
  );
});

test("Anthropic project preset settings reach the Messages API payload", async () => {
  const providers: Provider[] = [];
  const registry = new ProjectModelPresetRegistry({
    deployment: new ImmutableModelPresetRegistry(DEFAULT_LOCAL_PRESETS, {
      hostedEnabled: false,
    }),
    registerProvider: (provider) => providers.push(provider),
  });
  const resolved = registry.activate({
    ...tenantA,
    providerType: "anthropic",
    apiKey: "sk-ant-settings-test",
    key: "claude-sonnet-5-v1",
    model: "anthropic/claude-sonnet-5",
    routing: {},
    settings: {
      thinking: "adaptive",
      maxTokens: 20_000,
      effort: "high",
    },
  });
  assert.deepEqual(resolved.settings, {
    thinking: "adaptive",
    maxTokens: 20_000,
    effort: "high",
  });
  const provider = providers[0];
  const model = provider?.getModels()[0];
  assert.ok(provider);
  assert.ok(model);
  let payload: Record<string, unknown> | undefined;
  const response = await provider
    .streamSimple(
      model,
      normalizeContext({
        messages: [{ role: "user", content: "Say hello.", timestamp: 1 }],
      }),
      {
        apiKey: "sk-ant-settings-test",
        reasoning: "high",
        maxRetries: 0,
        fetch: async (_input, init) => {
          payload = JSON.parse(String(init?.body)) as Record<string, unknown>;
          return new Response(
            JSON.stringify({ error: { message: "expected test stop" } }),
            {
              status: 503,
              headers: { "content-type": "application/json" },
            },
          );
        },
      },
    )
    .result();
  assert.equal(response.stopReason, "error");
  assert.equal(payload?.model, "claude-sonnet-5");
  assert.equal(payload?.max_tokens, 20_000);
  assert.deepEqual(payload?.thinking, { type: "adaptive" });
  assert.deepEqual(payload?.output_config, { effort: "high" });
});

test("Anthropic rejects disabled thinking at unsupported Opus 5 effort levels", () => {
  const { registry } = projectRegistry();
  assert.throws(
    () =>
      registry.activate({
        ...tenantA,
        providerType: "anthropic",
        apiKey: "sk-ant-settings-test",
        key: "claude-opus-5-disabled-max-v1",
        model: "anthropic/claude-opus-5",
        routing: {},
        settings: {
          thinking: "disabled",
          maxTokens: 20_000,
          effort: "max",
        },
      }),
    /cannot disable thinking at xhigh or max effort/u,
  );
});

test("the pinned OpenAI catalog carries list prices, with long-context rates", () => {
  const entry = listApprovedModelCatalog("openai").find(
    (candidate) => candidate.catalogId === "gpt-6.1-sol",
  );
  assert.ok(entry);
  assert.deepEqual(entry.listPrice, {
    inputUsdPerMillion: 2,
    cachedInputUsdPerMillion: 0.1,
    cacheWriteUsdPerMillion: 2.5,
    outputUsdPerMillion: 10,
    longContext: {
      aboveInputTokens: 272_000,
      inputUsdPerMillion: 4,
      cachedInputUsdPerMillion: 0.2,
      cacheWriteUsdPerMillion: 5,
      outputUsdPerMillion: 15,
    },
  });
});

test("the live OpenRouter catalog reads list prices and never invents one", async () => {
  const model = (id: string, pricing?: Record<string, string>) => ({
    id,
    name: id,
    architecture: { output_modalities: ["text"] },
    ...(pricing ? { pricing } : {}),
  });
  const fetcher = (async (url: string | URL | Request) => {
    const path = String(url);
    if (path.includes("/presets"))
      return Response.json({
        data: [
          { slug: "example-preset", name: "Example preset" },
          { slug: "azure-priced", name: "Azure Priced" },
        ],
        total_count: 2,
      });
    return Response.json({
      data: [
        model("@preset/azure-priced", {
          prompt: "0.000004",
          completion: "0.00002",
        }),
        model("vendor/priced", {
          prompt: "0.000002",
          completion: "0.00001",
          input_cache_read: "0.0000001",
          input_cache_write: "0.0000025",
        }),
        model("vendor/no-cache", {
          prompt: "0.000003",
          completion: "0.000015",
        }),
        model("openrouter/auto", { prompt: "-1", completion: "-1" }),
        model("vendor/free", { prompt: "0", completion: "0" }),
        model("vendor/unlisted"),
      ],
      total_count: 6,
    });
  }) as typeof fetch;
  const catalog = await listOpenRouterModelCatalog({
    apiKey: "sk-test",
    fetcher,
  });
  const price = (catalogId: string) =>
    catalog.find((entry) => entry.catalogId === catalogId)?.listPrice;
  assert.deepEqual(price("vendor/priced"), {
    inputUsdPerMillion: 2,
    cachedInputUsdPerMillion: 0.1,
    cacheWriteUsdPerMillion: 2.5,
    outputUsdPerMillion: 10,
    longContext: null,
  });
  assert.equal(price("vendor/no-cache")?.cachedInputUsdPerMillion, 3);
  assert.equal(price("openrouter/auto"), undefined);
  assert.equal(price("vendor/free"), undefined);
  assert.equal(price("vendor/unlisted"), undefined);
  assert.equal(price("@preset/example-preset"), undefined);
  // A saved preset OpenRouter also lists under /models appears once, priced.
  assert.equal(price("@preset/azure-priced")?.inputUsdPerMillion, 4);
  assert.equal(
    catalog.filter((entry) => entry.catalogId === "@preset/azure-priced")
      .length,
    1,
  );
});

test("supportedPromptCacheTtls maps every provider family and OpenRouter saved preset format", () => {
  assert.deepEqual(
    supportedPromptCacheTtls("anthropic", "anthropic/claude-sonnet-5"),
    ["1h"],
  );
  assert.deepEqual(
    supportedPromptCacheTtls("bedrock", "bedrock/eu.anthropic.claude-sonnet-5"),
    ["1h"],
  );
  assert.deepEqual(
    supportedPromptCacheTtls(
      "bedrock",
      "bedrock/eu.anthropic.claude-sonnet-4-5-20250929-v1:0",
    ),
    ["1h"],
  );
  assert.deepEqual(
    supportedPromptCacheTtls(
      "bedrock",
      "bedrock/anthropic.claude-haiku-4-5-20251001-v1:0",
    ),
    ["1h"],
  );
  assert.deepEqual(
    supportedPromptCacheTtls(
      "bedrock",
      "bedrock/anthropic.claude-opus-4-20250514-v1:0",
    ),
    [],
  );
  assert.deepEqual(
    supportedPromptCacheTtls(
      "bedrock",
      "bedrock/us.anthropic.claude-sonnet-4-20250514-v1:0",
    ),
    [],
  );
  assert.deepEqual(
    supportedPromptCacheTtls(
      "bedrock",
      "bedrock/anthropic.claude-opus-4-1-20250805-v1:0",
    ),
    [],
  );
  assert.deepEqual(
    supportedPromptCacheTtls(
      "bedrock",
      "bedrock/anthropic.claude-3-7-sonnet-20250219-v1:0",
    ),
    [],
  );
  assert.deepEqual(
    supportedPromptCacheTtls("bedrock", "bedrock/amazon.nova-pro-v1:0"),
    [],
  );
  assert.deepEqual(supportedPromptCacheTtls("openai", "openai/gpt-5.6-terra"), [
    "12h",
  ]);
  assert.deepEqual(supportedPromptCacheTtls("openai", "openai/gpt-6-astra"), [
    "12h",
  ]);
  assert.deepEqual(supportedPromptCacheTtls("openai", "openai/gpt-5.4"), [
    "24h",
  ]);
  assert.deepEqual(supportedPromptCacheTtls("openai", "openai/o3"), []);
  assert.deepEqual(
    supportedPromptCacheTtls(
      "openrouter",
      "openrouter/anthropic/claude-sonnet-4.6",
    ),
    ["1h"],
  );
  assert.deepEqual(
    supportedPromptCacheTtls(
      "openrouter-eu",
      "openrouter-eu/anthropic/claude-sonnet-4.6",
    ),
    ["1h"],
  );
  assert.deepEqual(
    supportedPromptCacheTtls("openrouter", "openrouter/openai/gpt-6.1-sol"),
    ["12h"],
  );
  assert.deepEqual(
    supportedPromptCacheTtls("openrouter", "openrouter/openai/gpt-5.6-sol-pro"),
    ["12h"],
  );
  assert.deepEqual(
    supportedPromptCacheTtls("openrouter", "openrouter/openai/gpt-6.1-sol-pro"),
    ["12h"],
  );
  assert.deepEqual(
    supportedPromptCacheTtls(
      "openrouter",
      "openrouter/openai/gpt-6.1-sol-pro:batch",
    ),
    [],
  );
  assert.deepEqual(
    supportedPromptCacheTtls("openrouter", "openrouter/openai/gpt-5.1"),
    [],
  );
  assert.deepEqual(
    supportedPromptCacheTtls("openrouter", "openrouter/@preset/anthropic-byok"),
    [],
  );
  assert.deepEqual(
    supportedPromptCacheTtls(
      "openrouter",
      "openrouter/@preset/anthropic-byok",
      { apiFormat: "anthropic-messages" },
    ),
    ["1h"],
  );
  assert.deepEqual(supportedPromptCacheTtls("xai", "xai/grok-4.6"), []);
});

test("configured promptCacheTtl reaches OpenRouter Claude, OpenRouter saved presets, OpenRouter OpenAI, direct Anthropic, and direct OpenAI", async () => {
  // 1. OpenRouter Claude with 1h + stable prefix breakpoint
  {
    const { providers, registry } = projectRegistry();
    const resolved = registry.activate({
      ...tenantA,
      key: "claude-1h-v1",
      model: "openrouter/anthropic/claude-sonnet-4.6",
      routing: { providerAllowlist: ["anthropic"] },
      limits: {
        id: "limits-1h",
        contextWindow: null,
        maxOutputTokens: null,
        promptCacheTtl: "1h",
      },
    });
    assert.equal(resolved.limits?.promptCacheTtl, "1h");
    const provider = providers[0]!;
    const model = provider.getModels()[0]!;
    const stable = "Shared project prefix.";
    const { sent, request } = await withModelPromptCacheScope(
      {
        key: "extraction:proj-1",
        stablePrefixLength: (text) =>
          text.startsWith(stable) ? stable.length : undefined,
      },
      () =>
        openRouterRequest(
          provider,
          model,
          normalizeContext({
            systemPrompt: "System instructions.",
            messages: [
              {
                role: "user",
                content: `${stable} Dynamic email body.`,
                timestamp: 1,
              },
            ],
          }),
        ),
    );
    const requestUrl = new URL(request.url);
    assert.equal(
      `${requestUrl.origin}${requestUrl.pathname}`,
      "https://openrouter.ai/api/v1/messages",
    );
    assert.equal(request.headers.get("x-session-id"), "extraction:proj-1");
    assert.deepEqual(sent.provider, { only: ["anthropic"] });
    assert.deepEqual(sent.system, [
      {
        type: "text",
        text: "System instructions.",
        cache_control: { type: "ephemeral", ttl: "1h" },
      },
    ]);
    assert.deepEqual(sent.messages, [
      {
        role: "user",
        content: [
          {
            type: "text",
            text: stable,
            cache_control: { type: "ephemeral", ttl: "1h" },
          },
          {
            type: "text",
            text: " Dynamic email body.",
            cache_control: { type: "ephemeral", ttl: "1h" },
          },
        ],
      },
    ]);
  }

  // 2. OpenRouter saved @preset opted into Anthropic Messages with 1h
  {
    const { providers, registry } = projectRegistry();
    const resolved = registry.activate({
      ...tenantA,
      key: "byok-claude-preset-v1",
      model: "openrouter/@preset/anthropic-byok",
      routing: {},
      settings: { apiFormat: "anthropic-messages" },
      limits: {
        id: "limits-byok-1h",
        contextWindow: null,
        maxOutputTokens: null,
        promptCacheTtl: "1h",
      },
    });
    assert.equal(resolved.limits?.promptCacheTtl, "1h");
    const provider = providers[0]!;
    const model = provider.getModels()[0]!;
    assert.equal(model.api, "anthropic-messages");
    const { sent, request } = await openRouterRequest(provider, model);
    const requestUrl = new URL(request.url);
    assert.equal(
      `${requestUrl.origin}${requestUrl.pathname}`,
      "https://openrouter.ai/api/v1/messages",
    );
    assert.equal(sent.model, "@preset/anthropic-byok");
    assert.deepEqual(sent.system, [
      {
        type: "text",
        text: "Stable extraction instructions.",
        cache_control: { type: "ephemeral", ttl: "1h" },
      },
    ]);
  }

  // 3. OpenRouter OpenAI GPT-6.1 Sol and Pro variants with 12h set ttl on Responses breakpoints
  for (const modelRef of [
    "openrouter/openai/gpt-6.1-sol",
    "openrouter/openai/gpt-5.6-sol-pro",
    "openrouter/openai/gpt-6.1-sol-pro",
  ]) {
    const { providers, registry } = projectRegistry();
    registry.activate({
      ...tenantA,
      key: `or-12h-${modelRef.split("/").at(-1)}-v1`,
      model: modelRef,
      routing: {},
      limits: {
        id: "limits-or-12h",
        contextWindow: null,
        maxOutputTokens: null,
        promptCacheTtl: "12h",
      },
    });
    const provider = providers[0]!;
    const model = provider.getModels()[0]!;
    const { sent, request } = await openRouterRequest(provider, model);
    assert.equal(request.url, "https://openrouter.ai/api/v1/responses");
    assert.deepEqual(
      (sent.input as { content: { prompt_cache_breakpoint?: unknown }[] }[])[0]
        ?.content[0]?.prompt_cache_breakpoint,
      { mode: "explicit", ttl: "12h" },
      modelRef,
    );
  }

  // 4. Direct OpenAI GPT-5.6 Terra with 12h sets prompt_cache_options.ttl = "12h"
  {
    const { providers, registry } = projectRegistry();
    registry.activate({
      ...tenantA,
      providerType: "openai",
      apiKey: "sk-openai-12h-test",
      key: "openai-12h-v1",
      model: "openai/gpt-5.6-terra",
      routing: {},
      settings: {
        textFormat: "text",
        mode: "standard",
        effort: "medium",
        verbosity: "medium",
        summary: "auto",
      },
      limits: {
        id: "limits-oai-12h",
        contextWindow: null,
        maxOutputTokens: null,
        promptCacheTtl: "12h",
      },
    });
    const provider = providers[0]!;
    const model = provider.getModels()[0]!;
    const { sent } = await openRouterRequest(provider, model);
    assert.deepEqual(sent.prompt_cache_options, { ttl: "12h" });
  }

  // 5. Direct OpenAI GPT-5.4 with 24h sets prompt_cache_retention = "24h"
  {
    const { providers, registry } = projectRegistry();
    registry.activate({
      ...tenantA,
      providerType: "openai",
      apiKey: "sk-openai-24h-test",
      key: "openai-24h-v1",
      model: "openai/gpt-5.4",
      routing: {},
      settings: {
        textFormat: "text",
        mode: "standard",
        effort: "medium",
        verbosity: "medium",
        summary: "auto",
      },
      limits: {
        id: "limits-oai-24h",
        contextWindow: null,
        maxOutputTokens: null,
        promptCacheTtl: "24h",
      },
    });
    const provider = providers[0]!;
    const model = provider.getModels()[0]!;
    const { sent } = await openRouterRequest(provider, model);
    assert.equal(sent.prompt_cache_retention, "24h");
  }

  // 6. Direct Anthropic with 1h sets cache_control.ttl = "1h"
  {
    const { providers, registry } = projectRegistry();
    registry.activate({
      ...tenantA,
      providerType: "anthropic",
      apiKey: "sk-ant-1h-test",
      key: "anthropic-1h-v1",
      model: "anthropic/claude-sonnet-5",
      routing: {},
      settings: {
        thinking: "adaptive",
        maxTokens: 20_000,
        effort: "high",
      },
      limits: {
        id: "limits-ant-1h",
        contextWindow: null,
        maxOutputTokens: null,
        promptCacheTtl: "1h",
      },
    });
    const provider = providers[0]!;
    const model = provider.getModels()[0]!;
    const { sent } = await openRouterRequest(provider, model);
    assert.deepEqual(sent.system, [
      {
        type: "text",
        text: "Stable extraction instructions.",
        cache_control: { type: "ephemeral", ttl: "1h" },
      },
    ]);
  }

  // 7. Unsupported stored TTL falls back safely to default (null) without failing
  {
    const { registry } = projectRegistry();
    const resolved = registry.activate({
      ...tenantA,
      key: "unsupported-ttl-v1",
      model: "openrouter/meta-llama/llama-4-maverick",
      routing: {},
      limits: {
        id: "limits-bad",
        contextWindow: null,
        maxOutputTokens: null,
        promptCacheTtl: "1h",
      },
    });
    assert.equal(resolved.limits?.promptCacheTtl, undefined);
  }
});

test("OpenRouter live catalog infers suggestedApiFormat for Anthropic saved presets", async () => {
  const fetcher = (async (input: string | URL) => {
    const url = String(input);
    if (url.includes("/presets")) {
      return Response.json({
        data: [
          {
            slug: "anthropic-byok",
            name: "Anthropic BYOK",
            version: {
              config: { model: "anthropic/claude-sonnet-4.6" },
            },
          },
          {
            slug: "azure-sol",
            name: "Azure Sol",
            version: {
              config: { model: "openai/gpt-6.1-sol" },
            },
          },
        ],
        total_count: 2,
      });
    }
    return Response.json({
      data: [
        {
          id: "@preset/anthropic-byok",
          name: "Anthropic BYOK",
          context_length: 200_000,
          pricing: { prompt: "0.000003", completion: "0.000015" },
        },
      ],
      total_count: 1,
    });
  }) as typeof fetch;
  const catalog = await listOpenRouterModelCatalog({
    apiKey: "sk-test",
    fetcher,
  });
  const anthropicPreset = catalog.find(
    (entry) => entry.catalogId === "@preset/anthropic-byok",
  );
  const azurePreset = catalog.find(
    (entry) => entry.catalogId === "@preset/azure-sol",
  );
  assert.equal(anthropicPreset?.suggestedApiFormat, "anthropic-messages");
  assert.equal(anthropicPreset?.listPrice?.inputUsdPerMillion, 3);
  assert.equal(azurePreset?.suggestedApiFormat, undefined);
});
