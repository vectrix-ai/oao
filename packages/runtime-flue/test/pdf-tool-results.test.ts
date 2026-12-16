import assert from "node:assert/strict";
import test from "node:test";
import {
  normalizeContext,
  type Message,
  type Provider,
  type Model,
  type Api,
} from "@earendil-works/pi-ai";
import { azureProvider } from "@earendil-works/pi-ai/providers/azure";
import { googleProvider } from "@earendil-works/pi-ai/providers/google";
import { googleVertexProvider } from "@earendil-works/pi-ai/providers/google-vertex";
import {
  DEFAULT_LOCAL_PRESETS,
  ImmutableModelPresetRegistry,
  ProjectModelPresetRegistry,
  fauxAssistantMessage,
  fauxToolCall,
} from "@oao/models-openrouter";
import {
  composeSandboxTools,
  createFakeFlueSandbox,
  type NativePdfSupport,
} from "@oao/sandbox-core";
import { createTestPdf } from "@oao/testkit";
import { runtimeTesting } from "../src/index.js";
import { acceptsPdf } from "../src/pdf-tool-results.js";

function projectRoute(
  providerType: "openai" | "anthropic" | "openrouter" | "openrouter-eu",
  model: string,
  apiFormat?: "anthropic-messages" | "responses",
) {
  let provider: Provider | undefined;
  const registry = new ProjectModelPresetRegistry({
    deployment: new ImmutableModelPresetRegistry(DEFAULT_LOCAL_PRESETS, {
      hostedEnabled: false,
    }),
    registerProvider(value) {
      provider = runtimeTesting.prepareRuntimeProvider(value);
    },
  });
  const preset = {
    key: "documents",
    organizationId: "org",
    projectId: "project",
    providerId: "provider",
    apiKey: "test-only",
    credentialVersion: 1,
    routing: providerType.startsWith("openrouter")
      ? { zeroDataRetention: true }
      : {},
    ...(apiFormat ? { settings: { apiFormat } } : {}),
    providerType,
    model,
  };
  registry.activate(preset);
  const resolved = registry.resolve(preset.key, preset);
  assert.ok(provider);
  const selected = (provider as Provider).getModels()[0];
  assert.ok(selected);
  return {
    provider,
    model: selected,
    nativePdf: runtimeTesting.runtimeModelAcceptsPdf(resolved.model),
  };
}

const original = createTestPdf("selected");
const other = createTestPdf("private");
const path = "shared/chosen.pdf";
const before: Message[] = [
  {
    role: "user",
    content: "Files in shared/: chosen.pdf, other.pdf",
    timestamp: 1,
  },
];

async function sharedRead(nativePdf: NativePdfSupport) {
  const parent = createFakeFlueSandbox(["filesystem_write"]);
  const sandbox = await parent.createSandbox({ id: "parent" });
  await sandbox.writeFile(path, original);
  await sandbox.writeFile("shared/other.pdf", other);
  assert.deepEqual(await sandbox.readdir("shared"), [
    "chosen.pdf",
    "other.pdf",
  ]);
  // A delegate mounts the same workspace with its own tools and model.
  const tools = composeSandboxTools(
    sandbox,
    ["filesystem_read"],
    undefined,
    nativePdf,
  );
  const read = tools.find((t) => t.name === "read");
  assert.ok(read);
  const result = await read.execute("call_pdf", { path });
  const call = fauxToolCall("read", { path }, { id: "call_pdf" });
  const messages: Message[] = [
    ...before,
    fauxAssistantMessage([call], { stopReason: "toolUse" }),
    {
      role: "toolResult",
      toolCallId: call.id,
      toolName: call.name,
      isError: false,
      timestamp: 3,
      content: result.content,
    },
  ];
  return messages;
}

async function send(
  provider: Provider,
  model: Model<Api>,
  messages: Message[],
  drop = false,
) {
  let wire: string | undefined;
  const response = await provider
    .streamSimple(model, normalizeContext({ messages }), {
      apiKey: "test-only",
      maxRetries: 0,
      onPayload: (payload) => (drop ? {} : payload),
      fetch: async (_url, init) => {
        if (!init?.body) return fetch(_url, init);
        wire = String(init.body);
        return Response.json(
          { error: { message: "test stop" } },
          { status: 400 },
        );
      },
    })
    .result();
  if (drop) {
    assert.equal(wire, undefined);
    assert.match(response.errorMessage ?? "", /PDF tool input was lost/u);
    return "";
  }
  assert.ok(wire, response.errorMessage);
  assert.ok(!wire.includes(other.toString("base64")));
  return wire;
}

for (const [type, id] of [
  ["openai", "openai/gpt-4.1"],
  ["anthropic", "anthropic/claude-sonnet-4-6"],
] as const)
  test(`saved ${type} preset sends just the requested PDF on its tool result, including retry and replay`, async () => {
    const { provider, model, nativePdf } = projectRoute(type, id);
    assert.equal(nativePdf, true);
    assert.ok(
      !(await send(provider, model, before)).includes(
        original.toString("base64"),
      ),
    );
    const messages = await sharedRead(nativePdf);
    const snapshot = structuredClone(messages);
    for (const context of [messages, messages, structuredClone(snapshot)]) {
      const wire = await send(provider, model, context);
      assert.equal(wire.split(original.toString("base64")).length, 2);
      const body = JSON.parse(wire);
      if (type === "openai") {
        const output = body.input.at(-1);
        assert.equal(output.type, "function_call_output");
        assert.equal(output.call_id, "call_pdf");
        assert.deepEqual(output.output.at(-1), {
          type: "input_file",
          filename: "chosen.pdf",
          file_data: `data:application/pdf;base64,${original.toString("base64")}`,
        });
        assert.ok(body.text.format);
      } else {
        const output = body.messages.at(-1).content[0];
        assert.equal(output.type, "tool_result");
        assert.equal(output.tool_use_id, "call_pdf");
        assert.deepEqual(output.content.at(-1), {
          type: "document",
          title: "chosen.pdf",
          source: {
            type: "base64",
            media_type: "application/pdf",
            data: original.toString("base64"),
          },
        });
      }
    }
    assert.deepEqual(messages, snapshot);
    await send(provider, model, messages, true);
  });

test("unknown and text-only models do not get PDFs", () => {
  assert.equal(runtimeTesting.runtimeModelAcceptsPdf("missing"), false);
  const { model } = projectRoute("openai", "openai/gpt-4.1");
  assert.equal(acceptsPdf({ ...model, input: ["text"] }), false);
  assert.equal(acceptsPdf({ ...model, id: "unknown" }), false);
});

for (const [region, format, target] of [
  ["openrouter", "responses", "openai/gpt-4.1"],
  ["openrouter-eu", "anthropic-messages", "anthropic/claude-sonnet-4.6"],
] as const)
  test(`${region} saved preset resolves file support on read and rechecks on replay`, async (t) => {
    const base =
      region === "openrouter"
        ? "https://openrouter.ai/api/v1"
        : "https://eu.openrouter.ai/api/v1";
    const urls: string[] = [];
    let modalities = ["text", "image", "file"];
    t.mock.method(
      globalThis,
      "fetch",
      async (url: string, init: RequestInit) => {
        urls.push(url);
        assert.equal(init.redirect, "error");
        assert.equal(init.body, undefined);
        assert.equal(
          new Headers(init.headers).get("authorization"),
          "Bearer test-only",
        );
        if (url === base + "/presets/saved-route")
          return Response.json({
            data: {
              status: "active",
              slug: "saved-route",
              designated_version: { config: { model: target } },
            },
          });
        assert.equal(url, base + "/models/" + target + "/endpoints");
        return Response.json({
          data: {
            id: target,
            architecture: { input_modalities: modalities },
            endpoints: [{ tag: "test", status: 0 }],
          },
        });
      },
    );
    const { provider, model, nativePdf } = projectRoute(
      region,
      region + "/@preset/saved-route",
      format,
    );
    assert.deepEqual(model.input, ["text"]);
    const initial = JSON.parse(await send(provider, model, before));
    assert.equal(initial.plugins, undefined);
    assert.deepEqual(urls, []);
    const messages = await sharedRead(nativePdf);
    assert.equal(urls.length, 2);
    const image = "dGVzdC1pbWFnZQ==";
    messages.unshift({
      role: "user",
      timestamp: 0,
      content: [{ type: "image", mimeType: "image/png", data: image }],
    });
    const wire = await send(provider, model, messages);
    assert.ok(!wire.includes(image));
    assert.deepEqual(model.input, ["text"]);
    const body = JSON.parse(wire);
    assert.deepEqual(body.plugins, [
      { id: "file-parser", pdf: { engine: "native" } },
    ]);
    assert.equal(body.model, "@preset/saved-route");
    assert.equal(body.provider.zdr, true);
    if (format === "responses") {
      const output = body.input.at(-1);
      assert.equal(output.call_id, "call_pdf");
      assert.deepEqual(output.output.at(-1), {
        type: "input_file",
        filename: "chosen.pdf",
        file_data: `data:application/pdf;base64,${original.toString("base64")}`,
        prompt_cache_breakpoint: { mode: "explicit" },
      });
    } else {
      const result = body.messages.at(-1).content[0];
      assert.equal(result.tool_use_id, "call_pdf");
      assert.deepEqual(result.content.at(-1), {
        type: "document",
        title: "chosen.pdf",
        source: {
          type: "base64",
          media_type: "application/pdf",
          data: original.toString("base64"),
        },
      });
    }
    modalities = ["text", "image"];
    const replay = await send(provider, model, messages);
    assert.match(replay, /PDF not attached/u);
    assert.ok(!replay.includes(original.toString("base64")));
    assert.equal(JSON.parse(replay).plugins, undefined);
    const denied = await sharedRead(nativePdf);
    assert.match(JSON.stringify(denied), /unverified/u);
    assert.ok(!JSON.stringify(denied).includes(original.toString("base64")));
  });

test("inaccessible OpenRouter metadata keeps sandbox extraction available", async (t) => {
  t.mock.method(globalThis, "fetch", async () =>
    Response.json({ error: "private-error" }, { status: 403 }),
  );
  for (const id of [
    "openrouter/@preset/saved-route",
    "openrouter/openai/gpt-4.1",
  ]) {
    const route = projectRoute("openrouter", id);
    const messages = await sharedRead(route.nativePdf);
    assert.match(JSON.stringify(messages), /unverified/u);
    assert.ok(!JSON.stringify(messages).includes("private-error"));
    assert.ok(
      !(await send(route.provider, route.model, messages)).includes(
        original.toString("base64"),
      ),
    );
  }
});

test("Pi Azure Responses and Gemini 3+ serialize native function results", async () => {
  const messages = await sharedRead(true);
  for (const native of [
    azureProvider(),
    googleProvider(),
    googleVertexProvider(),
  ]) {
    const provider = runtimeTesting.prepareRuntimeProvider(native);
    const azure = native.id === "azure";
    const selected = provider
      .getModels()
      .find((m) =>
        azure
          ? m.api === "azure-openai-responses" && m.id === "gpt-4.1"
          : acceptsPdf(m),
      );
    assert.ok(selected, native.id);
    const model = azure
      ? { ...selected, baseUrl: "https://example.openai.azure.com" }
      : selected;
    const wire = await send(provider, model, messages);
    assert.equal(wire.split(original.toString("base64")).length, 2);
    const body = JSON.parse(wire);
    if (azure) {
      assert.deepEqual(body.input.at(-1).output.at(-1), {
        type: "input_file",
        filename: "chosen.pdf",
        file_data: `data:application/pdf;base64,${original.toString("base64")}`,
      });
    } else {
      const result = body.contents.at(-1).parts[0].functionResponse;
      assert.equal(result.name, "read");
      assert.match(result.response.output, /chosen\.pdf/u);
      assert.deepEqual(result.parts[0].inlineData, {
        displayName: "chosen.pdf",
        mimeType: "application/pdf",
        data: original.toString("base64"),
      });
    }
  }
});
