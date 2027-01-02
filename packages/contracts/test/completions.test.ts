import test from "node:test";
import assert from "node:assert/strict";
import * as v from "valibot";
import { ChatCompletionRequestSchema } from "../src/index.js";

test("text history and arbitrary JSON schema survive strict Chat Completions validation", () => {
  const input = {
    model: "small",
    messages: [
      {
        role: "developer",
        content: [{ type: "text", text: "Answer briefly" }],
      },
      { role: "assistant", content: "Hello" },
      { role: "user", content: "Hi" },
    ],
    response_format: {
      type: "json_schema",
      json_schema: {
        name: "reply",
        strict: true,
        schema: {
          $defs: { value: { type: "string", pattern: "test" } },
          anyOf: [{ $ref: "#/$defs/value" }],
        },
      },
    },
    tools: [],
    tool_choice: "none",
    n: 1,
  };
  assert.deepEqual(v.parse(ChatCompletionRequestSchema, input), input);
  for (const extra of [
    { model: "" },
    { messages: [] },
    {
      metadata: Object.fromEntries(
        Array.from({ length: 17 }, (_, index) => [index, "x"]),
      ),
    },
    { top_p: 2 },
    { max_tokens: 0 },
    { seed: 1.2 },
    { response_format: { type: "json_object", schema: {} } },
    { top_logprobs: 4 },
    { stream: true, stream_options: { unknown: true } },
    {
      messages: [
        {
          role: "user",
          content: [{ type: "text", text: "x", cache_control: {} }],
        },
      ],
    },
  ]) {
    assert.equal(
      v.is(ChatCompletionRequestSchema, { ...input, ...extra }),
      false,
      JSON.stringify(extra),
    );
  }
});
