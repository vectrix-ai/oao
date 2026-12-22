import { createHash } from "node:crypto";
import type { Sandbox } from "@flue/runtime";
import type { ManagedMcpToolSnapshot } from "@oao/contracts";
import { classifyFileContent } from "@oao/model-images";

export function acceptsFile(tool: ManagedMcpToolSnapshot) {
  return tool.inputSchema.properties.fileId?.type === "string";
}

export interface FileReferenceLimits {
  readonly maxBytes: number;
  readonly ttlMinutes: number;
}

// Flue's stat/read pair follows symlinks. Walk the workspace with directory
// descriptors and check the same descriptor we read, even during renames.
// The shell sees only fixed code, a base64 argument and a numeric limit.
const reader = `import os,sys,stat,base64,hashlib
parts=base64.b64decode(sys.argv[1]).split(b"/")
limit=int(sys.argv[2])
flags=os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK
root=os.open(".",flags|os.O_DIRECTORY)
for part in parts[:-1]:
    root=os.open(part,flags|os.O_DIRECTORY,dir_fd=root)
fd=os.open(parts[-1],flags,dir_fd=root)
info=os.fstat(fd)
if not stat.S_ISREG(info.st_mode) or info.st_size>limit: sys.exit(1)
data=os.fdopen(fd,"rb").read(limit+1)
if len(data)!=info.st_size: sys.exit(1)
print(hashlib.sha256(data).hexdigest()+":"+base64.b64encode(data).decode())`;

export async function readWorkspaceFile(
  sandbox: Pick<Sandbox, "exec">,
  path: string,
  maxBytes: number,
  signal?: AbortSignal,
) {
  const parts = path.split("/");
  if (
    path.length > 1024 ||
    parts.some(
      (p) =>
        !p ||
        p === "." ||
        p === ".." ||
        p === ".flue" ||
        Buffer.byteLength(p) > 255,
    ) ||
    /(?:^|\/)\.agents\/skills(?:\/|$)/u.test(path) ||
    [...path].some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127)
  )
    return undefined;
  const encoded = Buffer.from(path).toString("base64");
  const result = await sandbox.exec(
    `/usr/bin/python3 -IS -c '${reader}' ${encoded} ${maxBytes}`,
    { timeoutMs: 30000, ...(signal ? { signal } : {}) },
  );
  if (result.exitCode !== 0) return undefined;
  const output = result.stdout.trim();
  if (output[64] !== ":" || output.length > 65 + 4 * Math.ceil(maxBytes / 3))
    return undefined;
  const bytes = Buffer.from(output.slice(65), "base64");
  if (
    bytes.length > maxBytes ||
    createHash("sha256").update(bytes).digest("hex") !== output.slice(0, 64)
  )
    return undefined;
  const kind = classifyFileContent(bytes);
  return {
    name: parts.at(-1)!,
    bytes,
    mediaType: kind.kind === "text" ? "text/plain" : kind.mimeType,
  };
}
