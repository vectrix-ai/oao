import assert from "node:assert/strict";
import test from "node:test";
import { downloadFileReference, fileReferenceRoute } from "../src/index.js";

test("MCP file downloads require an HTTPS receiver origin and an opaque ID", async () => {
  const fileId = "oaofile_" + "b".repeat(64);
  const token = "a".repeat(64);
  assert.equal(
    fileReferenceRoute(fileId),
    `/mcp/file-references/${fileId}/content`,
  );
  await assert.rejects(
    downloadFileReference({ apiOrigin: "http://example.test", fileId, token }),
    TypeError,
  );
  await assert.rejects(
    downloadFileReference({
      apiOrigin: "https://example.test",
      fileId: "../other",
      token,
    }),
    TypeError,
  );
});
