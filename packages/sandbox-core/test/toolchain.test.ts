import assert from "node:assert/strict";
import {
  mkdir,
  mkdtemp,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { archiveDigest, sandboxShell } from "../src/toolchain.js";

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

test("the tool archive must be an absolute regular file and cannot be a symlink", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "oao-tools-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const linked = join(dir, "tools.tar.gz");
  await symlink(archive, linked);
  await assert.rejects(archiveDigest("tools.tar.gz"), /absolute/);
  await assert.rejects(archiveDigest(dir), /regular/);
  await assert.rejects(archiveDigest(linked), { code: "ELOOP" });
});

test("an archive replaced during remote staging is never uploaded", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "oao-tools-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "tools.tar.gz");
  await writeFile(path, "original");
  let uploaded = false;
  const prepare = sandboxShell(path, {
    async execute(cmd) {
      if (cmd.startsWith("test -f")) return 1;
      if (cmd.includes("mkdir")) await writeFile(path, "replacement");
      return 0;
    },
    async upload() {
      uploaded = true;
    },
  });
  await assert.rejects(prepare("pwd"), /Could not provision/);
  assert.equal(uploaded, false);
});

test("changing a directory alias during staging cannot redirect the archive upload", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "oao-tools-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const alias = join(root, "current");
  const original = join(root, "release");
  await mkdir(original);
  await writeFile(join(original, "tools.tar.gz"), "bundle");
  await writeFile(join(root, "tools.tar.gz"), "other");
  await symlink(original, alias);
  let uploaded: string | undefined;
  const prepare = sandboxShell(join(alias, "tools.tar.gz"), {
    async execute(cmd) {
      if (cmd.startsWith("test -f")) return 1;
      if (cmd.includes("mkdir")) {
        await rm(alias);
        await symlink(root, alias);
      }
      return 0;
    },
    async upload(path) {
      uploaded = path;
    },
  });
  await prepare("pwd");
  assert.equal(uploaded, join(await realpath(original), "tools.tar.gz"));
});
