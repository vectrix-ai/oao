import assert from "node:assert/strict";
import test from "node:test";
import { parseSentryInput } from "../src/index.js";
test("subscriptions accept known types or families and a single destination", () => {
  const input = {
    minimumLevel: "error",
    environment: "prod",
    eventTypes: ["run.*", "sandbox.failed"],
    dsn: "https://testpublickey@ingest.example.org/3",
  };
  assert.deepEqual(parseSentryInput(input), input);
  for (const invalid of [
    { eventTypes: [] },
    { eventTypes: ["run.typo"] },
    { environment: "bad env" },
    { minimumLevel: "unknown" },
    { dsn: "http://example.org" },
    { destination: { organization: "org", project: "dest" } },
    { token: "sensitive" },
  ])
    assert.throws(() => parseSentryInput({ ...input, ...invalid }));
});
