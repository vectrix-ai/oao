import {
  normalizeContext,
  type Api,
  type Model,
  type Provider,
  type Message,
  type Usage,
  type ThinkingLevel,
} from "@earendil-works/pi-ai";
import type { ChatCompletionRequest } from "@oao/contracts";
import type { CompletionPort, CompletionEvent } from "@oao/domain";
import {
  ImmutableModelPresetRegistry,
  ProjectModelPresetRegistry,
  type ProjectModelPresetInput,
} from "./model-presets.js";
import { record } from "./providers/shared.js";

const chatOnly = [
  "seed",
  "frequency_penalty",
  "presence_penalty",
  "logit_bias",
  "logprobs",
  "top_logprobs",
] as const;
const unsupportedBounds = new Set([
  "minimum",
  "maximum",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "multipleOf",
  "minLength",
  "maxLength",
  "minItems",
  "maxItems",
]);

// Only visit schema positions. Property names, defaults and enum values are caller data.
function adaptSchema(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(adaptSchema);
  const schema = record(value);
  if (!schema) return value;
  return Object.fromEntries(
    Object.entries(schema)
      .filter(([key]) => !unsupportedBounds.has(key))
      .map(([key, item]) => {
        if (
          ["properties", "$defs", "definitions", "patternProperties"].includes(
            key,
          ) &&
          record(item)
        )
          return [
            key,
            Object.fromEntries(
              Object.entries(record(item)!).map(([name, nested]) => [
                name,
                adaptSchema(nested),
              ]),
            ),
          ];
        return [
          key,
          [
            "items",
            "anyOf",
            "oneOf",
            "allOf",
            "additionalProperties",
            "prefixItems",
            "not",
          ].includes(key)
            ? adaptSchema(item)
            : item,
        ];
      }),
  );
}

export function completionPayload(
  api: Api,
  request: ChatCompletionRequest,
  payload: unknown,
) {
  const body = record(payload) ?? {};
  const format = request.response_format;
  const schema =
    format?.type === "json_schema" ? format.json_schema : undefined;
  const stop = typeof request.stop === "string" ? [request.stop] : request.stop;
  const sampling = {
    ...(request.top_p !== undefined ? { top_p: request.top_p } : {}),
    ...(request.temperature !== undefined
      ? { temperature: request.temperature }
      : {}),
  };
  switch (api) {
    case "bedrock-converse-stream":
      return {
        ...body,
        inferenceConfig: {
          ...record(body.inferenceConfig),
          ...(request.top_p !== undefined ? { topP: request.top_p } : {}),
          ...(request.temperature !== undefined
            ? { temperature: request.temperature }
            : {}),
          ...(stop ? { stopSequences: stop } : {}),
        },
        ...(schema
          ? {
              outputConfig: {
                ...record(body.outputConfig),
                textFormat: {
                  type: "json_schema",
                  structure: {
                    jsonSchema: {
                      name: schema.name,
                      description: schema.description,
                      schema: JSON.stringify(adaptSchema(schema.schema)),
                    },
                  },
                },
              },
            }
          : {}),
      };
    case "anthropic-messages":
      return {
        ...body,
        ...sampling,
        ...(stop ? { stop_sequences: stop } : {}),
        ...(schema
          ? {
              output_config: {
                ...record(body.output_config),
                format: {
                  type: "json_schema",
                  schema: adaptSchema(schema.schema),
                },
              },
            }
          : {}),
      };
    case "openai-responses":
      return {
        ...body,
        ...sampling,
        ...(format
          ? {
              text: {
                ...record(body.text),
                format: schema ? { type: "json_schema", ...schema } : format,
              },
            }
          : {}),
      };
    case "openai-completions":
      return {
        ...body,
        ...sampling,
        ...(stop ? { stop: request.stop } : {}),
        ...(format ? { response_format: format } : {}),
        ...Object.fromEntries(
          chatOnly
            .filter((key) => request[key] !== undefined)
            .map((key) => [key, request[key]]),
        ),
      };
    default:
      throw new Error("Unsupported completion API");
  }
}

function contextFor(request: ChatCompletionRequest, model: Model<Api>) {
  const instructions: string[] = [];
  const messages: Message[] = [];
  for (const message of request.messages) {
    const text =
      typeof message.content === "string"
        ? message.content
        : message.content.map((part) => part.text).join("");
    const timestamp = Date.now();
    if (message.role === "assistant")
      messages.push({
        role: "assistant",
        api: model.api,
        provider: model.provider,
        model: model.id,
        content: [{ type: "text", text }],
        timestamp,
        stopReason: "stop",
        usage: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
      });
    else if (message.role === "user")
      messages.push({ role: "user", content: text, timestamp });
    else instructions.push(text);
  }
  if (request.response_format?.type === "json_object")
    instructions.push(
      "Respond with a single JSON object and no other text. Do not wrap it in a Markdown code fence.",
    );
  return normalizeContext({
    systemPrompt: instructions.join("\n\n"),
    messages,
  });
}

function reported(usage: Usage) {
  return usage.input ||
    usage.output ||
    usage.cacheRead ||
    usage.cacheWrite ||
    usage.cost.total
    ? usage
    : null;
}

export async function* completionEvents(
  provider: Provider,
  model: Model<Api>,
  request: ChatCompletionRequest,
  apiKey: string,
  signal: AbortSignal,
  maxOutputTokens = model.maxTokens,
  reasoning?: ThinkingLevel,
): AsyncGenerator<CompletionEvent> {
  let status: number | undefined;
  const probabilities: unknown[][] = [];
  const source = provider.streamSimple(model, contextFor(request, model), {
    signal,
    apiKey,
    maxRetries: 0,
    ...(reasoning ? { reasoning } : {}),
    identity: { attribution: null },
    maxTokens: Math.min(
      maxOutputTokens,
      request.max_completion_tokens ?? request.max_tokens ?? maxOutputTokens,
    ),
    ...(request.temperature !== undefined
      ? { temperature: request.temperature }
      : {}),
    onPayload: (payload) => completionPayload(model.api, request, payload),
    onResponse: (response) => {
      status = response.status;
    },
    onProviderStreamEvent: (data) => {
      if (!request.logprobs) return;
      const choices = record(data)?.choices;
      const choice = Array.isArray(choices) ? record(choices[0]) : undefined;
      const content = record(choice?.logprobs)?.content;
      if (record(choice?.delta)?.content)
        probabilities.push(Array.isArray(content) ? content : []);
    },
  });
  for await (const event of source) {
    if (event.type === "start") yield { type: "start" };
    if (event.type === "text_delta")
      yield {
        type: "text",
        delta: event.delta,
        // A cancelled stream may have already reported prompt usage.
        usage: reported(event.partial.usage),
        ...(request.logprobs ? { logprobs: probabilities.shift() ?? [] } : {}),
      };
    if (event.type === "done") {
      if (event.reason === "toolUse")
        yield { type: "error", usage: reported(event.message.usage) };
      else
        yield {
          type: "done",
          finishReason: event.reason === "length" ? "length" : "stop",
          usage: reported(event.message.usage),
        };
      return;
    }
    if (event.type === "error") {
      yield {
        type: "error",
        usage: reported(event.error.usage),
        ...(status === 400
          ? {
              badRequest:
                event.error.errorMessage?.replace(
                  `${model.provider} API error`,
                  "Provider error",
                ) ?? "Invalid provider request",
            }
          : {}),
      };
      return;
    }
  }
}

export const completionPort: CompletionPort<
  ProjectModelPresetInput,
  ChatCompletionRequest
> = {
  prepare(preset, request) {
    // Request-local activation keeps credentials and mutable limits out of global state.
    const providers: Provider[] = [];
    const registry = new ProjectModelPresetRegistry({
      deployment: new ImmutableModelPresetRegistry([], { hostedEnabled: true }),
      registerProvider: (provider) => providers.push(provider),
    });
    const requested = request.max_completion_tokens ?? request.max_tokens;
    const resolved = registry.activate(
      // The Anthropic adapter sends the preset's own ceiling whatever a call asks
      // for, which agent summaries rely on. Lower the ceiling for this call only.
      preset.providerType === "anthropic" && requested !== undefined
        ? {
            ...preset,
            limits: {
              id: null,
              contextWindow: null,
              ...preset.limits,
              maxOutputTokens: Math.min(
                requested,
                preset.limits?.maxOutputTokens ?? requested,
              ),
            },
          }
        : preset,
    );
    const provider = providers[0]!;
    const model = provider.getModels()[0]!;
    const unsupported =
      model.api === "openai-responses" && request.stop !== undefined
        ? "stop"
        : model.api !== "openai-completions"
          ? chatOnly.find((key) => request[key] !== undefined)
          : undefined;
    // pi-ai silently raises a lower cap to the Responses API minimum.
    if (
      model.api === "openai-responses" &&
      requested !== undefined &&
      requested < 16
    )
      return {
        unsupported:
          request.max_completion_tokens !== undefined
            ? "max_completion_tokens"
            : "max_tokens",
      };
    if (unsupported) return { unsupported };
    return {
      ...(resolved.catalogPrice ? { catalogPrice: resolved.catalogPrice } : {}),
      promptCacheTtl: resolved.limits?.promptCacheTtl ?? null,
      stream: (signal) =>
        completionEvents(
          provider,
          model,
          request,
          preset.apiKey,
          signal,
          resolved.limits?.maxOutputTokens,
          resolved.settings &&
            "effort" in resolved.settings &&
            resolved.settings.effort !== "none"
            ? resolved.settings.effort
            : undefined,
        ),
    };
  },
};
