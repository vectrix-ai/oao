import assert from "node:assert/strict";
import {
  link,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import {
  ensureLocalEnvironment,
  updateLocalEnvironment,
  loadSetupState,
} from "../src/environment.js";
import { createSetupFile } from "../src/setup-files.js";

async function checkout(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "oao-setup-files-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test("setup refuses linked environment files before reading or changing permissions", async (t) => {
  const root = await checkout(t);
  const target = join(root, "other");
  await writeFile(target, "untouched", { mode: 0o644 });
  const mode = (await stat(target)).mode;
  for (const createLink of [symlink, link]) {
    const env = join(root, ".env");
    await createLink(target, env);
    await assert.rejects(ensureLocalEnvironment(root));
    await assert.rejects(
      updateLocalEnvironment(root, { OAO_API_PORT: "3001" }),
    );
    assert.equal((await stat(target)).mode, mode);
    assert.equal(await readFile(target, "utf8"), "untouched");
    await rm(env);
  }
});

test("setup refuses linked state and log directories", async (t) => {
  const root = await checkout(t);
  const outside = await checkout(t);
  await symlink(outside, join(root, ".oao"));
  await assert.rejects(loadSetupState(root), /real directory/);
  await assert.rejects(
    createSetupFile(root, ".oao/logs/setup-stack.log"),
    /real directory/,
  );
  await rm(join(root, ".oao"));
  await mkdir(join(root, ".oao"));
  await symlink(outside, join(root, ".oao/logs"));
  await assert.rejects(
    createSetupFile(root, ".oao/logs/setup-stack.log"),
    /real directory/,
  );
});

test("a fresh private stack log replaces a link without truncating its target", async (t) => {
  const root = await checkout(t);
  const target = join(root, "other");
  await writeFile(target, "untouched");
  await mkdir(join(root, ".oao/logs"), { recursive: true });
  await symlink(target, join(root, ".oao/logs/setup-stack.log"));
  const { file, path } = await createSetupFile(
    root,
    ".oao/logs/setup-stack.log",
  );
  try {
    await file.writeFile("stack output");
  } finally {
    await file.close();
  }
  assert.equal(await readFile(target, "utf8"), "untouched");
  assert.equal(await readFile(path, "utf8"), "stack output");
  assert.equal((await stat(path)).mode & 0o777, 0o600);
});

test("setup rejects paths outside its allowlist and only reads the template", async (t) => {
  const root = await checkout(t);
  const template = join(root, ".env.example");
  await writeFile(template, "OAO_API_PORT=3000\n");
  // Exercise the runtime boundary even when a caller bypasses the TS union.
  for (const name of ["../.env", ".oao/../.env", template, ".env.example"]) {
    await assert.rejects(
      createSetupFile(root, name as ".env", "replacement"),
      /Unknown setup file|cannot overwrite/,
    );
  }
  assert.equal(await readFile(template, "utf8"), "OAO_API_PORT=3000\n");
  const environment = await ensureLocalEnvironment(root);
  assert.equal(environment.values.OAO_API_PORT, "3000");
});

test("setup writes path-like contents literally to the selected file", async (t) => {
  const root = await checkout(t);
  const other = join(root, "other");
  await writeFile(other, "untouched");
  const { file } = await createSetupFile(root, ".env", other);
  await file.close();
  assert.equal(await readFile(join(root, ".env"), "utf8"), other);
  assert.equal(await readFile(other, "utf8"), "untouched");
});
