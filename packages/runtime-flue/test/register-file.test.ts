import assert from "node:assert/strict";
import { exec } from "node:child_process";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { readWorkspaceFile } from "../src/register-file.js";

test("workspace snapshots reject escapes, symlink components, non-files, excessive size and truncated output", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "snapshot-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const sandbox = {
    exec: (command: string) =>
      new Promise<{ stdout: string; stderr: string; exitCode: number }>(
        (resolve) => {
          exec(command, { cwd: dir }, (error, stdout, stderr) =>
            resolve({ exitCode: error ? 1 : 0, stdout, stderr }),
          );
        },
      ),
  };
  await mkdir(join(dir, "out"));
  await writeFile(join(dir, "out", "data"), "text");
  await symlink("out", join(dir, "alias"));
  await symlink("out/data", join(dir, "link"));
  const file = await readWorkspaceFile(sandbox, "out/data", 4);
  assert.equal(file?.bytes.toString(), "text");
  for (const path of [
    "../data",
    "out/../link",
    "/etc/passwd",
    "./out/data",
    "out//data",
    "out",
    "alias/data",
    "link",
    ".flue/data",
    ".agents/skills/data",
    "missing",
    "out/data\0",
  ]) {
    assert.equal(await readWorkspaceFile(sandbox, path, 100), undefined, path);
  }
  assert.equal(await readWorkspaceFile(sandbox, "out/data", 3), undefined);
  assert.equal(
    await readWorkspaceFile(
      {
        exec: async () => ({
          stdout: "a".repeat(64) + ":ZGF0",
          stderr: "",
          exitCode: 0,
        }),
      },
      "out/data",
      4,
    ),
    undefined,
  );
});
