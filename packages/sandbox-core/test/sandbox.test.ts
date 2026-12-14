import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
test("Organization sandbox credentials use the encrypted provider schema", async () => {
  const source = await readFile(
    new URL("../src/index.ts", import.meta.url),
    "utf8",
  );
  assert.match(
    source,
    /SELECT id,provider_type,encrypted_api_key,encryption_nonce,\s+encryption_tag,encryption_key_version,target,restricted_egress/u,
  );
  assert.doesNotMatch(
    source,
    /credential_(?:ciphertext|nonce|tag|key_version)/u,
  );
  assert.doesNotMatch(source, /DEFAULT_DAYTONA_IMAGE/u);
  assert.doesNotMatch(source, /flue-daytona:2\.0\.3/u);
});
