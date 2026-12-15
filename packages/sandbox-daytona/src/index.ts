import { posix } from "node:path";
import { Daytona, DaytonaNotFoundError, SandboxState } from "@daytona/sdk";
import type { Sandbox as DaytonaSandbox } from "@daytona/sdk";
import type { Sandbox } from "@flue/runtime";
import type { WorkspaceBackupFile } from "@oao/artifact-s3";
import type { SandboxCapability, SandboxSnapshotEntry } from "@oao/contracts";
import {
  type FlueSandboxProviderPort,
  type SandboxHandle,
  type SandboxEgressPolicy,
  type SandboxBrowserController,
  type BrowserSnapshot,
  type BrowserInteraction,
  MAX_WORKSPACE_ARCHIVE_BYTES,
  MAX_EXPANDED_WORKSPACE_BYTES,
  MAX_WORKSPACE_MANIFEST_FILES,
  MAX_WORKSPACE_MANIFEST_DEPTH,
  composeSandboxTools,
  safeSandboxError,
  throwIfAborted,
} from "@oao/sandbox-core";
export * from "@oao/sandbox-core";
export { createManagedFlueSandbox as createManagedDaytonaFlueSandbox } from "@oao/sandbox-core";
import {
  daytona,
  resolveDaytonaWorkspaceDirectory,
} from "./flue-daytona-blueprint.js";

const WORKSPACE_BACKUP_EXCLUDED_ROOT_FILES = new Set([
  ".bash_logout",
  ".bashrc",
  ".face",
  ".face.icon",
  ".profile",
  ".zshrc",
]);
const WORKSPACE_BACKUP_TAR_EXCLUDES = [
  ".oao-workspace-backup.tar.gz",
  ".daytona",
  ...WORKSPACE_BACKUP_EXCLUDED_ROOT_FILES,
]
  .map((path) => `--exclude='./${path}'`)
  .join(" ");
/** Provider/runtime files are recreated by Daytona and are not agent output. */
function excludedFromWorkspaceBackup(path: string): boolean {
  return (
    path === ".daytona" ||
    path.startsWith(".daytona/") ||
    WORKSPACE_BACKUP_EXCLUDED_ROOT_FILES.has(path)
  );
}

export async function listDaytonaSnapshots(input: {
  readonly apiKey: string;
  readonly target?: string;
}): Promise<readonly SandboxSnapshotEntry[]> {
  const client = new Daytona({
    apiKey: input.apiKey,
    ...(input.target ? { target: input.target } : {}),
  });
  const snapshots: SandboxSnapshotEntry[] = [];
  let page = 1;
  for (;;) {
    const result = await client.snapshot.list({ page, limit: 100 });
    snapshots.push(
      ...result.items.map((snapshot) => ({
        id: snapshot.id,
        providerType: "daytona" as const,
        name: snapshot.name,
        state: snapshot.state,
        available: snapshot.state === "active",
        imageName: snapshot.imageName ?? null,
        general: snapshot.general,
        cpu: snapshot.cpu,
        gpu: snapshot.gpu,
        memoryGiB: snapshot.mem,
        diskGiB: snapshot.disk,
        regionIds: snapshot.regionIds ?? [],
        sandboxClass: snapshot.sandboxClass ?? null,
        createdAt: new Date(snapshot.createdAt).toISOString(),
        updatedAt: new Date(snapshot.updatedAt).toISOString(),
        lastUsedAt: snapshot.lastUsedAt
          ? new Date(snapshot.lastUsedAt).toISOString()
          : null,
      })),
    );
    if (page >= result.totalPages) break;
    page += 1;
  }
  return snapshots;
}

export function daytonaSandboxRecoveryAction(
  state: string | undefined,
): "skip" | "recover" | "start" | "reuse" {
  if (state === SandboxState.BUILD_FAILED || state === SandboxState.DESTROYED)
    return "skip";
  if (state === SandboxState.ERROR) return "recover";
  if (state === SandboxState.STOPPED || state === SandboxState.ARCHIVED)
    return "start";
  return "reuse";
}

function isHostAllowed(hostname: string, policy: SandboxEgressPolicy): boolean {
  const normalized = hostname.toLowerCase().replace(/\.$/u, "");
  const loopback =
    normalized === "localhost" ||
    normalized === "127.0.0.1" ||
    normalized === "[::1]" ||
    normalized === "::1";
  if (loopback) return true;
  if (policy.mode === "none") return false;
  if (
    policy.allowedCidrs?.some(
      (cidr) => cidr === `${normalized}/32` || cidr === `${normalized}/128`,
    )
  )
    return true;
  return Boolean(
    policy.allowedDomains?.some((entry) => {
      const allowed = entry.toLowerCase();
      return allowed.startsWith("*.")
        ? normalized.endsWith(allowed.slice(1)) &&
            normalized !== allowed.slice(2)
        : normalized === allowed;
    }),
  );
}

function validateBrowserUrl(value: string, policy: SandboxEgressPolicy): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new TypeError("Browser URL must be absolute");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:")
    throw new TypeError("Browser URL must use http or https");
  if (url.username || url.password)
    throw new TypeError("Browser URL must not include credentials");
  if (!isHostAllowed(url.hostname, policy))
    throw new Error("Browser URL is outside the sandbox egress allowlist");
  return url;
}

class DaytonaBrowserController implements SandboxBrowserController {
  #ready: Promise<void> | undefined;

  constructor(
    private readonly sandbox: DaytonaSandbox,
    private readonly egress: SandboxEgressPolicy,
  ) {}

  async navigate(value: string, signal?: AbortSignal): Promise<void> {
    throwIfAborted(signal);
    const url = validateBrowserUrl(value, this.egress);
    await this.ensureReady();
    throwIfAborted(signal);
    await this.sandbox.computerUse.keyboard.press("l", ["ctrl"]);
    await this.sandbox.computerUse.keyboard.type(url.toString());
    await this.sandbox.computerUse.keyboard.press("enter");
  }

  async snapshot(signal?: AbortSignal): Promise<BrowserSnapshot> {
    throwIfAborted(signal);
    await this.ensureReady();
    const [accessibilityTree, screenshot] = await Promise.all([
      this.sandbox.computerUse.accessibility.getTree({
        scope: "all",
        maxDepth: 8,
      }),
      this.sandbox.computerUse.screenshot.takeCompressed({
        format: "jpeg",
        quality: 70,
        scale: 0.75,
      }),
    ]);
    throwIfAborted(signal);
    return {
      accessibilityTree,
      ...(screenshot.screenshot
        ? { screenshotBase64: screenshot.screenshot }
        : {}),
    };
  }

  async interact(
    input: BrowserInteraction,
    signal?: AbortSignal,
  ): Promise<void> {
    throwIfAborted(signal);
    await this.ensureReady();
    switch (input.action) {
      case "click":
        await this.sandbox.computerUse.accessibility.invokeNode(input.nodeId);
        break;
      case "set_value":
        await this.sandbox.computerUse.accessibility.setNodeValue(
          input.nodeId,
          input.value,
        );
        break;
      case "press":
        await this.sandbox.computerUse.keyboard.press(
          input.key,
          input.modifiers ? [...input.modifiers] : undefined,
        );
        break;
      case "scroll": {
        const position = await this.sandbox.computerUse.mouse.getPosition();
        await this.sandbox.computerUse.mouse.scroll(
          position.x ?? 0,
          position.y ?? 0,
          input.direction,
          input.amount,
        );
        break;
      }
    }
    throwIfAborted(signal);
  }

  private ensureReady(): Promise<void> {
    this.#ready ??= (async () => {
      await this.sandbox.computerUse.start();
      const executable = await this.sandbox.process.executeCommand(
        "command -v chromium || command -v chromium-browser || command -v google-chrome",
      );
      const browser = executable.result?.trim().split(/\s+/u)[0];
      if (!browser)
        throw new Error("Daytona sandbox image does not include Chromium");
      await this.sandbox.process.executeCommand(
        `${browser} --no-sandbox --disable-dev-shm-usage --start-maximized about:blank >/tmp/oao-browser.log 2>&1 &`,
      );
    })();
    return this.#ready;
  }
}

export class DaytonaManagedProvider implements FlueSandboxProviderPort {
  readonly providerType = "daytona";
  readonly #client: Pick<Daytona, "list" | "get" | "create">;

  constructor(
    input: { readonly apiKey: string; readonly target?: string },
    client?: Pick<Daytona, "list" | "get" | "create">,
  ) {
    if (!input.apiKey)
      throw new Error("DAYTONA_API_KEY is required for hosted sandboxes");
    const clientOptions = {
      apiKey: input.apiKey,
      ...(input.target ? { target: input.target } : {}),
    } as ConstructorParameters<typeof Daytona>[0];
    this.#client = client ?? new Daytona(clientOptions);
  }

  async findByCreationKey(
    key: string,
    _policy?: SandboxEgressPolicy,
    _snapshotId?: string,
    purpose: "use" | "retire" = "use",
  ): Promise<SandboxHandle | undefined> {
    let orphan: SandboxHandle | undefined;
    for await (const sandbox of this.#client.list({
      labels: { oaoCreationKey: key },
    })) {
      if (purpose === "retire") {
        if (sandbox.state === SandboxState.DESTROYED) continue;
        if (orphan || sandbox.labels.oaoCreationKey !== key)
          throw new Error("Ambiguous Daytona workspace");
        orphan = this.wrap(sandbox);
        continue;
      }
      const action = daytonaSandboxRecoveryAction(sandbox.state);
      if (action === "skip") continue;
      if (action === "recover") {
        try {
          await sandbox.recover();
        } catch {
          continue;
        }
      } else if (action === "start") {
        await sandbox.start();
      }
      return this.wrap(sandbox);
    }
    return orphan;
  }

  async create(input: {
    readonly creationKey: string;
    readonly retentionMinutes?: number;
    readonly snapshotId: string;
    readonly targetPreference?: string;
    readonly egress: SandboxEgressPolicy;
  }): Promise<SandboxHandle> {
    const options = {
      labels: { oaoCreationKey: input.creationKey },
      networkBlockAll: input.egress.mode === "none",
      ...(input.egress.allowedDomains?.length
        ? { domainAllowList: input.egress.allowedDomains.join(",") }
        : {}),
      ...(input.egress.allowedCidrs?.length
        ? { networkAllowList: input.egress.allowedCidrs.join(",") }
        : {}),
      autoStopInterval: 15,
      autoDeleteInterval: input.retentionMinutes === undefined ? 60 : -1,
    };
    const sandbox = await this.#client.create({
      ...options,
      snapshot: input.snapshotId,
    });
    return this.wrap(sandbox);
  }

  async execute(input: {
    readonly sandbox: SandboxHandle;
    readonly command: string;
    readonly timeoutMs: number;
  }): Promise<{ readonly exitCode: number; readonly redactedOutput: string }> {
    const native = this.native(input.sandbox);
    const response = await native.process.executeCommand(
      input.command,
      undefined,
      undefined,
      Math.ceil(input.timeoutMs / 1_000),
    );
    return {
      exitCode: response.exitCode ?? 0,
      redactedOutput: response.result ?? "",
    };
  }

  async stop(sandbox: SandboxHandle): Promise<void> {
    await this.native(sandbox).stop();
  }

  async isMissing(providerRef: string) {
    try {
      return (
        (await this.#client.get(providerRef)).state === SandboxState.DESTROYED
      );
    } catch (error) {
      if (error instanceof DaytonaNotFoundError) return true;
      throw safeSandboxError(error, "Daytona sandbox lookup failed");
    }
  }

  async destroy(providerRef: string, creationKey: string) {
    try {
      const sandbox = await this.#client.get(providerRef);
      if (
        sandbox.id !== providerRef ||
        sandbox.labels.oaoCreationKey !== creationKey
      )
        throw new Error("Sandbox identity mismatch");
      if (sandbox.state !== SandboxState.DESTROYED)
        await sandbox.delete(60, true);
    } catch (error) {
      if (!(error instanceof DaytonaNotFoundError))
        throw safeSandboxError(error, "Daytona sandbox deletion failed");
    }
  }

  async captureWorkspace(sandbox: SandboxHandle): Promise<Uint8Array> {
    const native = this.native(sandbox);
    const workspaceDirectory = await resolveDaytonaWorkspaceDirectory(native);
    const archivePath = "/tmp/oao-workspace-backup.tar.gz";
    try {
      const result = await native.process.executeCommand(
        `tar ${WORKSPACE_BACKUP_TAR_EXCLUDES} -czf ${archivePath} .`,
        workspaceDirectory,
        undefined,
        300,
      );
      if ((result.exitCode ?? 0) !== 0)
        throw new Error("Workspace archive command failed");
      const size = await native.process.executeCommand(
        `test "$(stat -c%s ${archivePath})" -le ${MAX_WORKSPACE_ARCHIVE_BYTES}`,
        undefined,
        undefined,
        30,
      );
      if ((size.exitCode ?? 0) !== 0)
        throw new Error("Workspace archive exceeds the 512 MiB limit");
      const bytes = await native.fs.downloadFile(archivePath);
      if (bytes.byteLength > MAX_WORKSPACE_ARCHIVE_BYTES)
        throw new Error("Workspace archive exceeds the 512 MiB limit");
      return new Uint8Array(bytes);
    } finally {
      await native.process
        .executeCommand(`rm -f ${archivePath}`, undefined, undefined, 30)
        .catch(() => undefined);
    }
  }

  async listWorkspaceFiles(
    sandbox: SandboxHandle,
  ): Promise<readonly WorkspaceBackupFile[]> {
    const native = this.native(sandbox);
    const workspaceDirectory = await resolveDaytonaWorkspaceDirectory(native);
    const entries = await native.fs.listFiles(workspaceDirectory, {
      depth: MAX_WORKSPACE_MANIFEST_DEPTH,
    });
    const files: WorkspaceBackupFile[] = [];
    for (const entry of entries) {
      if (entry.isDir) continue;
      const reportedPath =
        entry.path ?? posix.join(workspaceDirectory, entry.name);
      const relative = posix.isAbsolute(reportedPath)
        ? posix.relative(workspaceDirectory, reportedPath)
        : reportedPath.replace(/^\.\//u, "");
      const path = posix.normalize(relative);
      if (
        !path ||
        path === "." ||
        path === ".." ||
        path.startsWith("../") ||
        path.startsWith("/") ||
        path.includes("\0") ||
        path.includes("\n") ||
        path.includes("\r") ||
        path.length > 1_024
      )
        throw new Error("Daytona returned an invalid workspace file path");
      if (excludedFromWorkspaceBackup(path)) continue;
      const name = posix.basename(path);
      if (
        name.length < 1 ||
        name.length > 255 ||
        !Number.isSafeInteger(entry.size) ||
        entry.size < 0
      )
        throw new Error("Daytona returned invalid workspace file metadata");
      files.push({ name, path, sizeBytes: entry.size });
      if (files.length > MAX_WORKSPACE_MANIFEST_FILES)
        throw new Error("Workspace contains too many files to back up safely");
    }
    return files.sort((left, right) => left.path.localeCompare(right.path));
  }

  async restoreWorkspace(
    sandbox: SandboxHandle,
    archive: Uint8Array,
  ): Promise<void> {
    if (archive.byteLength > MAX_WORKSPACE_ARCHIVE_BYTES)
      throw new Error("Workspace archive exceeds the 512 MiB limit");
    const native = this.native(sandbox);
    const workspaceDirectory = await resolveDaytonaWorkspaceDirectory(native);
    const archivePath = "/tmp/oao-workspace-restore.tar.gz";
    try {
      await native.fs.uploadFile(Buffer.from(archive), archivePath);
      const result = await native.process.executeCommand(
        `test "$(gzip -cd ${archivePath} | head -c ${MAX_EXPANDED_WORKSPACE_BYTES + 1} | wc -c)" -le ${MAX_EXPANDED_WORKSPACE_BYTES} && tar -tzf ${archivePath} >/dev/null && tar ${WORKSPACE_BACKUP_TAR_EXCLUDES} --no-same-owner --no-same-permissions -xzf ${archivePath} -C .`,
        workspaceDirectory,
        undefined,
        300,
      );
      if ((result.exitCode ?? 0) !== 0)
        throw new Error("Workspace restore command failed");
    } finally {
      await native.process
        .executeCommand(`rm -f ${archivePath}`, undefined, undefined, 30)
        .catch(() => undefined);
    }
  }

  flueFactory(
    sandbox: SandboxHandle,
    options: {
      readonly capabilities: readonly SandboxCapability[];
      readonly egress: SandboxEgressPolicy;
    },
  ) {
    const native = this.native(sandbox);
    const base = daytona(native);
    const browser = new DaytonaBrowserController(native, options.egress);
    return {
      ...base,
      tools: (flueSandbox: Sandbox) =>
        composeSandboxTools(flueSandbox, options.capabilities, browser),
    };
  }

  private native(handle: SandboxHandle): DaytonaSandbox {
    if (!handle.native)
      throw new Error("Daytona native sandbox handle is unavailable");
    return handle.native as DaytonaSandbox;
  }

  private wrap(sandbox: DaytonaSandbox): SandboxHandle {
    return { providerRef: sandbox.id, target: sandbox.target, native: sandbox };
  }
}

export const DAYTONA_TARGET_POSTURE = Object.freeze({
  configuredDefault: null,
  strictResidencyEnforced: false,
  statement:
    "DAYTONA_TARGET is an optional deployment preference; provider default is accepted and OAO does not claim residency enforcement.",
});
