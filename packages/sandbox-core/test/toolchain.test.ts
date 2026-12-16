import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { sandboxShell } from "../src/toolchain.js";

const archive = fileURLToPath(import.meta.url);
test("shell uploads once, verifies the archive, and reuses a complete install across factories", async () => {
  let ready = false;
  const uploads: string[] = [];
  const commands: string[] = [];
  const remote = {
    async execute(cmd: string) {
      commands.push(cmd);
      if (cmd.startsWith("test -f")) return ready ? 0 : 1;
      if (cmd.includes("mv -T")) ready = true;
      return 0;
    },
    async upload(path: string, dest: string) {
      assert.equal(path, archive);
      uploads.push(dest);
    },
  };
  assert.equal(await sandboxShell(undefined, remote)("pwd"), "pwd");
  assert.deepEqual(commands, []);
  const prepare = sandboxShell(archive, remote);
  const [a, b] = await Promise.all([prepare("pwd"), prepare("ls")]);
  assert.match(
    a,
    /^export PATH="\/var\/tmp\/oao-tools-[0-9a-f]{64}\/bin:\$PATH"\npwd$/u,
  );
  assert.equal(b, a.replace("pwd", "ls"));
  assert.equal(await sandboxShell(archive, remote)("ls"), b);
  assert.equal(uploads.length, 1);
  assert.ok(
    commands.some((c) =>
      /sha256sum -c -[\s\S]*tar -xzf[\s\S]*touch tools\/.ready[\s\S]*mv -T/u.test(
        c,
      ),
    ),
  );
  assert.match(commands.at(-2)!, /^rm -rf -- \/var\/tmp\/oao-tools-/u);
});

test("failed installs clean up, mask transport errors and allow retry", async () => {
  let attempts = 0,
    cleanups = 0;
  const prepare = sandboxShell(archive, {
    async execute(cmd) {
      if (cmd.startsWith("rm -rf")) cleanups++;
      if (cmd.startsWith("test -f")) return 1;
      return cmd.includes("sha256sum") && attempts === 2 ? 1 : 0;
    },
    async upload() {
      if (++attempts === 1) throw new Error("private provider details");
    },
  });
  for (let i = 0; i < 2; i++)
    await assert.rejects(prepare("pwd"), {
      message: "Could not provision the sandbox software bundle",
    });
  assert.match(await prepare("pwd"), /\npwd$/u);
  assert.equal(cleanups, 3);
});
