import * as v from "valibot";

export const COMPLETIONS_AGENT_ID = "00000000-0000-0000-0000-000000000000";

const PositiveInteger = v.pipe(v.number(), v.safeInteger(), v.minValue(1));
const Text = v.pipe(v.string(), v.minLength(1));
const JsonObject = v.custom<Record<string, unknown>>(
  (value) =>
    value !== null && typeof value === "object" && !Array.isArray(value),
);
const Messages = v.pipe(
  v.array(
    v.strictObject({
      role: v.picklist(["system", "developer", "user", "assistant"]),
      content: v.union([
        v.string(),
        v.pipe(
          v.array(
            v.strictObject({ type: v.literal("text"), text: v.string() }),
          ),
          v.minLength(1),
        ),
      ]),
    }),
  ),
  v.minLength(1),
);
const ResponseFormat = v.variant("type", [
  v.strictObject({ type: v.literal("text") }),
  v.strictObject({ type: v.literal("json_object") }),
  v.strictObject({
    type: v.literal("json_schema"),
    json_schema: v.strictObject({
      name: v.pipe(v.string(), v.regex(/^[a-zA-Z0-9_-]{1,64}$/u)),
      schema: JsonObject,
      strict: v.optional(v.boolean()),
      description: v.optional(v.string()),
    }),
  }),
]);
const Metadata = v.pipe(
  v.record(v.pipe(Text, v.maxLength(64)), v.pipe(v.string(), v.maxLength(512))),
  v.maxEntries(16),
);
const Penalty = v.pipe(v.number(), v.minValue(-2), v.maxValue(2));
export const ChatCompletionRequestSchema = v.pipe(
  v.strictObject({
    model: Text,
    messages: Messages,
    response_format: v.optional(ResponseFormat),
    max_tokens: v.optional(PositiveInteger),
    max_completion_tokens: v.optional(PositiveInteger),
    temperature: v.optional(v.pipe(v.number(), v.minValue(0), v.maxValue(2))),
    top_p: v.optional(v.pipe(v.number(), v.minValue(0), v.maxValue(1))),
    stop: v.optional(
      v.union([Text, v.pipe(v.array(Text), v.minLength(1), v.maxLength(4))]),
    ),
    logprobs: v.optional(v.boolean()),
    top_logprobs: v.optional(
      v.pipe(v.number(), v.safeInteger(), v.minValue(0), v.maxValue(20)),
    ),
    seed: v.optional(v.pipe(v.number(), v.safeInteger())),
    frequency_penalty: v.optional(Penalty),
    presence_penalty: v.optional(Penalty),
    logit_bias: v.optional(
      v.record(
        v.pipe(v.string(), v.regex(/^\d+$/u)),
        v.pipe(v.number(), v.minValue(-100), v.maxValue(100)),
      ),
    ),
    stream: v.optional(v.boolean()),
    stream_options: v.optional(
      v.strictObject({ include_usage: v.optional(v.boolean()) }),
    ),
    n: v.optional(v.literal(1)),
    tools: v.optional(v.pipe(v.array(v.unknown()), v.maxLength(0))),
    tool_choice: v.optional(v.literal("none")),
    user: v.optional(v.string()),
    metadata: v.optional(Metadata),
    store: v.optional(v.boolean()),
  }),
  v.forward(
    v.check(
      (r) =>
        r.max_tokens === undefined ||
        r.max_completion_tokens === undefined ||
        r.max_tokens === r.max_completion_tokens,
    ),
    ["max_completion_tokens"],
  ),
  v.forward(
    v.check((r) => r.top_logprobs === undefined || r.logprobs === true),
    ["top_logprobs"],
  ),
  v.forward(
    v.check((r) => !r.stream_options || r.stream === true),
    ["stream_options"],
  ),
);
export type ChatCompletionRequest = v.InferOutput<
  typeof ChatCompletionRequestSchema
>;

export const CompletionStatusSchema = v.picklist([
  "in_progress",
  "completed",
  "cancelled",
  "failed",
  "interrupted",
]);
export const CompletionSummarySchema = v.object({
  id: v.string(),
  modelPreset: v.string(),
  providerModel: v.string(),
  status: CompletionStatusSchema,
  streamed: v.boolean(),
  format: v.picklist(["text", "json_object", "json_schema"]),
  contentStored: v.boolean(),
  /** Start of the last user message, or null when content is not stored. */
  preview: v.nullable(v.string()),
  startedAt: v.string(),
  completedAt: v.nullable(v.string()),
  inputTokens: v.nullable(v.number()),
  outputTokens: v.nullable(v.number()),
  costMicrounits: v.nullable(v.number()),
});
export const CompletionDetailSchema = v.object({
  ...CompletionSummarySchema.entries,
  createdByPrincipalId: v.string(),
  apiKeyName: v.nullable(v.string()),
  finishReason: v.nullable(v.picklist(["stop", "length"])),
  failureCode: v.nullable(v.string()),
  parsedJson: v.nullable(v.boolean()),
  messages: v.nullable(Messages),
  responseFormat: v.nullable(ResponseFormat),
  settings: v.nullable(JsonObject),
  metadata: v.nullable(Metadata),
  endUser: v.nullable(v.string()),
  outputText: v.nullable(v.string()),
});
export type CompletionSummary = v.InferOutput<typeof CompletionSummarySchema>;
export type CompletionDetail = v.InferOutput<typeof CompletionDetailSchema>;
export interface CompletionListOptions {
  readonly limit?: number;
  readonly cursor?: string;
  readonly status?: CompletionSummary["status"];
  readonly createdOn?: string;
  readonly modelPreset?: string;
}
