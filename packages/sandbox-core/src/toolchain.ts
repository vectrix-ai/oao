import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, normalize } from "node:path";

interface ToolchainTransport {
  execute(command: string): Promise<number>;
  upload(local: string, remote: string): Promise<void>;
}

// Read the operator's archive once per revision, without buffering a copy
// per running sandbox. The guest verifies the actual transfer before use.
let cached: { key: string; digest: Promise<string> } | undefined;

// Resolve the operator's archive once so every check and the upload use
// exactly the same location, even when a parent is a symbolic link.
class ToolArchive {
  private constructor(private readonly path: string) {}

  static async resolve(path: string) {
    if (!isAbsolute(path) || normalize(path) !== path)
      throw new Error(
        "Sandbox tools require a normalized absolute archive path",
      );
    const directory = await realpath(dirname(path));
    return new ToolArchive(join(directory, basename(path)));
  }

  async upload(
    remote: ToolchainTransport,
    destination: string,
    digest: string,
  ) {
    // The remote checks can take time. Revalidate the operator-owned file
    // before handing the path to the provider SDK.
    if ((await this.digest()) !== digest)
      throw new Error("Sandbox tools changed before upload");
    await remote.upload(this.path, destination);
  }

  async digest() {
    const archive = await open(
      this.path,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const file = await archive.stat();
      if (!file.isFile())
        throw new Error("Sandbox tools require a regular archive file");
      const key = [this.path, file.dev, file.ino, file.size, file.ctimeMs].join(
        ":",
      );
      if (cached?.key === key) return cached.digest;
      const digest = (async () => {
        const hash = createHash("sha256");
        for await (const chunk of archive.createReadStream({
          autoClose: false,
        }))
          hash.update(chunk);
        return hash.digest("hex");
      })();
      cached = { key, digest };
      try {
        return await digest;
      } catch (error) {
        if (cached?.digest === digest) cached = undefined;
        throw error;
      }
    } finally {
      await archive.close();
    }
  }
}

export async function archiveDigest(path: string) {
  const archive = await ToolArchive.resolve(path);
  return archive.digest();
}

export async function provisionSandboxTools(
  path: string,
  remote: ToolchainTransport,
) {
  const archive = await ToolArchive.resolve(path);
  const digest = await archive.digest();
  const root = "/var/tmp/oao-tools-" + digest;
  const ready = "test -f " + root + "/.ready";
  if ((await remote.execute(ready)) === 0) return root;

  // Stage outside the workspace. Concurrent factories can race on first
  // use, but only a verified, complete tree can win the atomic rename.
  const stage = root + "-" + randomUUID();
  if (
    await remote.execute('test "$(uname -m)" = x86_64 && mkdir -m 700 ' + stage)
  )
    throw new Error(
      "Sandbox tools require a writable /var/tmp and Linux x86-64",
    );
  try {
    await archive.upload(remote, stage + "/tools.tar.gz", digest);
    const install = [
      "set -eu",
      "cd " + stage,
      "echo '" + digest + "  tools.tar.gz' | sha256sum -c -",
      "mkdir tools",
      "tar -xzf tools.tar.gz --no-same-owner -C tools",
      "tools/bin/python3 -c 'import pandas, openpyxl, docx, PyPDF2, PIL.Image'",
      "tools/bin/soffice --version",
      "tools/bin/pdftotext -v",
      "touch tools/.ready",
      "mv -T tools " + root + " || " + ready,
    ].join("\n");
    if (await remote.execute(install))
      throw new Error(
        "Sandbox tool archive verification or installation failed",
      );
    return root;
  } finally {
    await remote.execute("rm -rf -- " + stage).catch(() => undefined);
  }
}

// A restored tool snapshot already has the marker. Other machines install
// on first shell use, including when the worker now has a different archive.
export function sandboxShell(
  archive: string | undefined,
  remote: ToolchainTransport,
  mode: "prefer-bundle" | "prefer-native" = "prefer-bundle",
) {
  let installed: Promise<string | undefined> | undefined;
  async function prepare(path: string) {
    // Custom Daytona images can use a different architecture, libc or tar.
    // Keep their native shell available even when the overlay cannot run.
    if (
      mode === "prefer-native" &&
      (await remote.execute(
        [
          'test "$(uname -m)" = x86_64',
          "test -w /var/tmp",
          "command -v sha256sum >/dev/null && command -v gzip >/dev/null",
          "tar --version | grep -q 'GNU tar'",
          "getconf GNU_LIBC_VERSION | awk -F '[ .]' '$1 == \"glibc\" && ($2 > 2 || ($2 == 2 && $3 >= 36)) { ok=1 } END { exit !ok }'",
        ].join(" && "),
      ))
    )
      return undefined;
    return provisionSandboxTools(path, remote);
  }
  return async (command: string) => {
    if (!archive) return command;
    installed ??= prepare(archive).catch(() => {
      installed = undefined;
      throw new Error("Could not provision the sandbox software bundle");
    });
    const root = await installed;
    if (!root) return command;
    if (mode === "prefer-native")
      return 'export PATH="$PATH:' + root + '/bin"\n' + command;
    return 'export PATH="' + root + '/bin:$PATH"\n' + command;
  };
}
