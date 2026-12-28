import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, realpath, rename, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

const setupFiles = [
  ".env",
  ".env.example",
  ".oao/setup-state.json",
  ".oao/logs/setup-stack.log",
] as const;
type SetupFile = (typeof setupFiles)[number];

// Setup only operates on fixed paths under the operator's checkout. Check each
// parent before descending so a linked .oao cannot redirect log creation.
async function openSetupFile(root: string, name: SetupFile, create: boolean) {
  if (!setupFiles.includes(name)) throw new Error("Unknown setup file");
  const checkout = await realpath(root);
  const target = resolve(checkout, name);
  let directory = checkout;
  for (const part of name.split("/").slice(0, -1)) {
    directory = join(directory, part);
    if (create) await mkdir(directory, { recursive: true, mode: 0o700 });
    if (!(await lstat(directory)).isDirectory())
      throw new Error(`Setup requires a real directory at ${directory}`);
  }
  const path = create ? join(directory, `.${randomUUID()}.tmp`) : target;
  if (dirname(path) !== (await realpath(directory)))
    throw new Error("Setup directory changed");
  const file = await open(
    path,
    create
      ? "wx"
      : constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    0o600,
  );
  return { file, path, target };
}

export async function readSetupFile(root: string, name: SetupFile) {
  const { file } = await openSetupFile(root, name, false);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.nlink !== 1)
      throw new Error(
        `Setup requires a regular file with no other links for ${name}`,
      );
    if (name === ".env") await file.chmod(0o600);
    return await file.readFile("utf8");
  } finally {
    await file.close();
  }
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

// Replace the directory entry atomically. Never truncate or chmod an existing
// target by path, even if a previous log or state file is a link.
export async function createSetupFile(
  root: string,
  name: Exclude<SetupFile, ".env.example">,
  contents = "",
) {
  const { file, path, target } = await openSetupFile(root, name, true);
  try {
    if (contents) await file.writeFile(contents);
    await rename(path, target);
    return { file, path: target };
  } catch (error) {
    await file.close();
    await rm(path, { force: true });
    throw error;
  }
}
