import assert from "node:assert/strict";
import test from "node:test";
import { FILE_REFERENCE_ID } from "../src/index.js";
test("file references are exact opaque IDs", () => {
  const id = "oaofile_" + "a".repeat(64);
  assert.match(id, FILE_REFERENCE_ID);
  for (const value of [id.slice(1), id + "x", "path/" + id, "a".repeat(64)])
    assert.doesNotMatch(value, FILE_REFERENCE_ID);
});
