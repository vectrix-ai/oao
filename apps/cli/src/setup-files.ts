import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import {
  lstat,
  mkdir,
  open,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";

const setupFiles = [
  ".env",
  ".env.example",
  ".oao/setup-state.json",
  ".oao/logs/setup-stack.log",
] as const;
type SetupFile = (typeof setupFiles)[number];

// Bind each operation to one allowlisted file in the operator's checkout.
// Never accept a second path when opening or replacing the validated target.
class SetupTarget {
  private constructor(
    private readonly path: string,
    private readonly name: SetupFile,
  ) {}

  static async resolve(
    root: string,
    name: SetupFile,
    mode: "read" | "replace",
  ) {
    if (!setupFiles.includes(name)) throw new Error("Unknown setup file");
    const checkout = await realpath(root);
    let directory = checkout;
    for (const part of name.split("/").slice(0, -1)) {
      directory = join(directory, part);
      if (mode === "replace")
        await mkdir(directory, { recursive: true, mode: 0o700 });
      if (!(await lstat(directory)).isDirectory())
        throw new Error(`Setup requires a real directory at ${directory}`);
    }
    const target = join(checkout, name);
    if (dirname(target) !== (await realpath(directory)))
      throw new Error("Setup directory changed");
    return new SetupTarget(target, name);
  }

  async read() {
    const file = await open(
      this.path,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const info = await file.stat();
      if (!info.isFile() || info.nlink !== 1)
        throw new Error(
          `Setup requires a regular file with no other links for ${this.name}`,
        );
      if (this.name === ".env") await file.chmod(0o600);
      return await file.readFile("utf8");
    } finally {
      await file.close();
    }
  }

  // Never truncate or chmod an existing target by path, even if a previous
  // log or state file is a link. The caller owns the new file handle.
  async replace(contents: string) {
    if (this.name === ".env.example")
      throw new Error("Setup cannot overwrite .env.example");
    const temporary = join(dirname(this.path), `.${randomUUID()}.tmp`);
    const file = await open(temporary, "wx", 0o600);
    try {
      if (contents) await writeFile(file, contents);
      await rename(temporary, this.path);
      return { file, path: this.path };
    } catch (error) {
      await file.close();
      await rm(temporary, { force: true });
      throw error;
    }
  }
}

export async function readSetupFile(root: string, name: SetupFile) {
  const target = await SetupTarget.resolve(root, name, "read");
  return target.read();
}

export async function readOptionalSetupFile(root: string, name: SetupFile) {
  try {
    return await readSetupFile(root, name);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT")
      return undefined;
    throw error;
  }
}

export async function createSetupFile(
  root: string,
  name: Exclude<SetupFile, ".env.example">,
  contents = "",
) {
  const target = await SetupTarget.resolve(root, name, "replace");
  return target.replace(contents);
}
