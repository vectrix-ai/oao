import { createReadStream } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { posix } from "node:path";
import { Boxd, Machine, NotFoundError, type Machines } from "@boxd-sh/sdk";
import {
  sandboxFromDriver,
  type SandboxDriver,
  type SandboxFactory,
} from "@flue/runtime";
import {
  BOXD_MACHINE_PRESETS,
  DEFAULT_BOXD_REGION,
  isBoxdRegion,
  type BoxdRegion,
  boxdConfigurationError,
  type SandboxCapability,
} from "@oao/contracts";
import {
  type FlueSandboxProviderPort,
  type NativePdfSupport,
  type SandboxEgressPolicy,
  type SandboxHandle,
  type ToolSnapshot,
  type ToolSnapshotStore,
  SandboxPolicyError,
  safeSandboxError,
  sandboxOperation,
  sandboxState,
  composeSandboxTools,
  sandboxShell,
  provisionSandboxTools,
  isReservedWorkspaceSkillPath,
  throwIfAborted,
  MAX_WORKSPACE_ARCHIVE_BYTES,
  MAX_EXPANDED_WORKSPACE_BYTES,
  MAX_WORKSPACE_MANIFEST_DEPTH,
  MAX_WORKSPACE_MANIFEST_FILES,
} from "@oao/sandbox-core";

import { sameSize, resolveToolSnapshot } from "./snapshots.js";
import { BoxdBrowserController } from "./browser.js";

const ROOT = "/home/boxd/workspace";
type Connection = { readonly apiKey: string; readonly target?: string };
type MachineRecord = Awaited<ReturnType<Machines["get"]>>;

function connectionRegion({
  target = DEFAULT_BOXD_REGION,
}: Connection): BoxdRegion {
  if (!isBoxdRegion(target)) throw new Error("Invalid boxd region");
  return target;
}

function client(options: Connection) {
  if (!options.apiKey) throw new Error("Invalid boxd connection");
  return new Boxd({
    apiKey: options.apiKey,
    // Pin both the home endpoint and machine region. The SDK otherwise
    // honors process-wide endpoint and region overrides.
    baseURL: "https://boxd.sh:9443",
    region: connectionRegion(options),
    timeout: 300_000,
  });
}

type Client = Pick<
  Boxd,
  "machines" | "snapshots" | "close" | "orgs" | "secrets" | "regions"
>;

async function assertRegionEnabled(sdk: Client, region: BoxdRegion) {
  const regions = await sdk.regions.list();
  if (!regions.some((r) => r.id === region && r.orgState === "enabled"))
    throw new SandboxPolicyError(
      `The selected boxd region (${region}) must be enabled`,
    );
}

function assertMachineRegion(machine: MachineRecord, region: BoxdRegion) {
  if (machine.region !== region)
    throw new SandboxPolicyError(
      `Unable to verify boxd machine placement in ${region}`,
    );
}

// boxd API keys are scoped to one organization. Even an isolated machine can
// inherit credentials at exec time, and host-bound secrets bypass its allowlist.
// The secrets API returns scope metadata only. Never fetch environment values.
async function assertCleanAccount(sdk: Client) {
  const orgs = await sdk.orgs.list();
  if (orgs.length !== 1 || !orgs[0]?.slug)
    throw new SandboxPolicyError("Use an organization-scoped boxd API key");
  const [personal, shared] = await Promise.all([
    sdk.secrets.list(),
    sdk.secrets.list({ org: orgs[0].slug }),
  ]);
  if (
    [...personal, ...shared].some(
      (secret) =>
        secret.scope !== "unattached" && secret.scope !== "private-unattached",
    )
  )
    throw new SandboxPolicyError(
      "Use a dedicated boxd organization without inherited secrets",
    );
}

export async function listBoxdSnapshots(options: Connection) {
  const region = connectionRegion(options);
  const sdk = client(options);
  try {
    await assertRegionEnabled(sdk, region);
    await assertCleanAccount(sdk);
    // Authenticate and check region access without exposing account machines.
    await sdk.machines.list({
      region,
      labels: { "oao-workspace": "catalog-probe" },
    });
    return BOXD_MACHINE_PRESETS;
  } catch {
    throw new Error(
      "Could not verify boxd credentials, secret scopes, and region",
    );
  } finally {
    await sdk.close();
  }
}

function identity(key: string) {
  const hash = createHash("sha256").update(key).digest("hex");
  return { name: "oao-" + hash.slice(0, 24), hash };
}
function allowed(policy: SandboxEgressPolicy) {
  if (policy.mode === "none") return ["none"];
  const entries = [
    ...new Set([
      ...(policy.allowedDomains ?? []),
      ...(policy.allowedCidrs ?? []),
    ]),
  ];
  if (!entries.length || boxdConfigurationError(null, policy))
    throw new Error("Invalid boxd egress policy");
  return entries.sort();
}

// The API normalizes a single-host CIDR to a bare address.
function canonicalEgress(entries: readonly string[]) {
  return [
    ...new Set(entries.map((entry) => entry.replace(/\/32$/u, ""))),
  ].sort();
}

function checkMachine(
  machine: MachineRecord,
  key: string,
  policy: SandboxEgressPolicy,
  preset: string,
  region: BoxdRegion,
  snapshot?: ToolSnapshot,
) {
  assertMachineRegion(machine, region);
  if (snapshot) {
    const size = BOXD_MACHINE_PRESETS.find((p) => p.id === preset);
    if (
      !size ||
      !sameSize(machine.resources, size) ||
      machine.shared ||
      machine.source?.kind !== "snapshot" ||
      machine.source.id !== snapshot.id ||
      machine.source.version !== snapshot.version ||
      machine.source.name !== snapshot.name
    )
      throw new SandboxPolicyError("Unverified boxd snapshot source");
  } else if (machine.source)
    throw new SandboxPolicyError("Unexpected boxd machine source");
  const { hash, name } = identity(key);
  if (
    machine.name !== name ||
    machine.labels["oao-workspace"] !== hash ||
    machine.labels["oao-preset"] !== preset ||
    machine.os !== "linux" ||
    machine.ssh ||
    !machine.networking.isolated ||
    machine.networking.networks.length ||
    JSON.stringify(canonicalEgress(machine.egressAllow)) !==
      JSON.stringify(canonicalEgress(allowed(policy)))
  )
    throw new SandboxPolicyError(
      "boxd machine identity or network policy mismatch",
    );
}

async function requirePrivateProxy(m: Machines, id: string) {
  const route = await m.proxies.setAuth(id, "on");
  if (!route.auth)
    throw new SandboxPolicyError("boxd HTTPS authentication is required");
}

function checkedPath(path: string) {
  const normalized = posix.resolve(ROOT, path);
  if (isReservedWorkspaceSkillPath(normalized))
    throw new Error("Workspace skills are managed by OAO");
  return normalized;
}

type WithMachines = <T>(
  fn: (machines: Machines, sdk: Client) => Promise<T>,
) => Promise<T>;

function toolTransport(
  id: string,
  run: WithMachines,
): Parameters<typeof sandboxShell>[1] {
  return {
    execute: (command) =>
      run(
        async (m) => (await m.exec(id, { command, timeout: 180_000 })).exitCode,
      ),
    upload: (local, remote) =>
      run(async (m) => {
        await m.fs.write(
          id,
          remote,
          createReadStream(local, { highWaterMark: 1024 * 1024 }),
          { mode: 0o600 },
        );
      }),
  };
}

function driver(
  id: string,
  run: WithMachines,
  archive?: string,
): SandboxDriver {
  const prepare = sandboxShell(archive, toolTransport(id, run));
  return {
    async readFile(path) {
      return new TextDecoder().decode(
        await run((m) => m.fs.read(id, checkedPath(path))),
      );
    },
    readFileBuffer(path) {
      return run((m) => m.fs.read(id, checkedPath(path)));
    },
    async writeFile(path, data) {
      await run((m) => m.fs.write(id, checkedPath(path), data));
    },
    async stat(path) {
      const entry = await run((m) => m.fs.stat(id, checkedPath(path)));
      return {
        isFile: entry.isFile,
        isDirectory: entry.isDir,
        size: entry.size,
        mtime: entry.mtime,
      };
    },
    async readdir(path) {
      return (await run((m) => m.fs.list(id, checkedPath(path)))).map(
        (e) => e.name,
      );
    },
    async exists(path) {
      if (isReservedWorkspaceSkillPath(posix.resolve(ROOT, path))) return false;
      return run((m) => m.fs.exists(id, checkedPath(path)));
    },
    async mkdir(path, options) {
      const dir = checkedPath(path);
      if (options?.recursive) return run((m) => m.fs.mkdir(id, dir));
      const result = await run((m) =>
        m.exec(id, { command: ["mkdir", "--", dir] }),
      );
      if (result.exitCode !== 0) throw new Error("Directory creation failed");
    },
    async rm(path, options) {
      const file = checkedPath(path);
      await run(async (m) => {
        if (options?.force && !(await m.fs.exists(id, file))) return;
        await m.fs.remove(id, file, { recursive: options?.recursive ?? false });
      });
    },
    async exec(command, options) {
      throwIfAborted(options?.signal);
      const prepared = await prepare(command);
      throwIfAborted(options?.signal);
      const result = await run((m) =>
        m.exec(id, {
          command: prepared,
          cwd: options?.cwd ?? ROOT,
          ...(options?.env ? { env: options.env } : {}),
          ...(options?.timeoutMs ? { timeout: options.timeoutMs } : {}),
        }),
      );
      throwIfAborted(options?.signal);
      return {
        stdout: result.stdout,
        stderr: result.stderr,
        exitCode: result.exitCode,
      };
    },
  };
}

export class BoxdManagedProvider implements FlueSandboxProviderPort {
  readonly providerType = "boxd";
  readonly #run: WithMachines;
  readonly #region: BoxdRegion;
  readonly #archive: string | undefined;
  readonly #snapshots: ToolSnapshotStore | undefined;
  readonly #useToolSnapshots: boolean;
  constructor(
    options: Connection & {
      readonly toolsArchive?: string;
      readonly snapshots?: ToolSnapshotStore;
      readonly useToolSnapshots?: boolean;
    },
    connect: (options: Connection) => Client = client,
  ) {
    this.#region = connectionRegion(options);
    this.#archive = options.toolsArchive;
    this.#snapshots = options.snapshots;
    this.#useToolSnapshots = options.useToolSnapshots ?? false;
    const connection = { apiKey: options.apiKey, target: this.#region };
    // Flue can recreate factories between tool calls and finish hooks. Scope the
    // transport to each operation so abandoned factories don't leak gRPC channels.
    this.#run = async (fn) => {
      const sdk = connect(connection);
      try {
        await sandboxOperation("regions.list", () =>
          assertRegionEnabled(sdk, this.#region),
        );
        return await sandboxOperation("provider", () => fn(sdk.machines, sdk));
      } catch (error) {
        throw safeSandboxError(error, "boxd sandbox operation failed");
      } finally {
        await sdk.close();
      }
    };
  }
  async findByCreationKey(
    key: string,
    policy: SandboxEgressPolicy,
    preset: string,
    purpose: "use" | "retire" = "use",
  ) {
    return this.#run(async (m, sdk) => {
      const matches =
        // The client is pinned. Passing a list override would let the SDK
        // substitute it for missing region metadata before the wake check.
        (
          await sandboxOperation("lookup", () =>
            m.list({
              labels: { "oao-workspace": identity(key).hash },
            }),
          )
        ).filter((machine) => machine.status !== "destroyed");
      if (!matches.length) return undefined;
      if (matches.length !== 1)
        throw new SandboxPolicyError("Ambiguous boxd workspace");
      const machine = matches[0]!;
      if (purpose === "retire") {
        assertMachineRegion(machine, this.#region);
        if (machine.labels["oao-workspace"] !== identity(key).hash)
          throw new SandboxPolicyError("boxd workspace identity mismatch");
        return { providerRef: machine.id, target: this.#region };
      }
      let snapshot: ToolSnapshot | undefined;
      if (machine.source) {
        const { id, name, version, kind } = machine.source;
        if (
          kind !== "snapshot" ||
          !id ||
          !version ||
          !(await this.#snapshots?.trusted(this.#region, preset, {
            id,
            name,
            version,
          }))
        )
          throw new SandboxPolicyError("Untrusted boxd snapshot source");
        snapshot = { id, name, version };
      }
      checkMachine(machine, key, policy, preset, this.#region, snapshot);
      await assertCleanAccount(sdk);
      await requirePrivateProxy(m, machine.id);
      sandboxState(machine.status);
      switch (machine.status) {
        case "hibernated":
          await sandboxOperation("wake", () => m.wake(machine.id));
          break;
        case "suspended":
          await sandboxOperation("resume", () => m.resume(machine.id));
          break;
        case "stopped":
          await sandboxOperation("start", () => m.start(machine.id));
          break;
        case "failed":
          throw new SandboxPolicyError("Failed boxd workspace");
      }
      return this.ready(m, machine.id, key, policy, preset, snapshot);
    });
  }
  private async ready(
    m: Machines,
    id: string,
    key: string,
    policy: SandboxEgressPolicy,
    preset: string,
    snapshot?: ToolSnapshot,
  ) {
    const machine = await sandboxOperation("waitUntilReady", () =>
      m.waitUntilReady(id),
    );
    checkMachine(machine, key, policy, preset, this.#region, snapshot);
    await m.fs.mkdir(id, ROOT);
    return { providerRef: id, target: this.#region };
  }
  private async toolSnapshot(
    sdk: Client,
    preset: (typeof BOXD_MACHINE_PRESETS)[number],
  ) {
    const archive = this.#archive;
    if (!this.#snapshots || !archive || !this.#useToolSnapshots) return;
    return resolveToolSnapshot(
      sdk,
      this.#snapshots,
      this.#region,
      preset,
      archive,
      async (id) => {
        await provisionSandboxTools(
          archive,
          toolTransport(id, (fn) => fn(sdk.machines, sdk)),
        );
      },
      () => assertCleanAccount(sdk),
    );
  }
  async prepareCreation(snapshotId: string) {
    if (!this.#snapshots || !this.#archive || !this.#useToolSnapshots) return;
    const preset = BOXD_MACHINE_PRESETS.find((p) => p.id === snapshotId);
    if (!preset) throw new Error("Unknown boxd machine preset");
    await this.#run(async (_, sdk) => {
      await assertCleanAccount(sdk);
      await this.toolSnapshot(sdk, preset);
    });
  }
  async create(input: Parameters<FlueSandboxProviderPort["create"]>[0]) {
    if (
      input.targetPreference !== undefined &&
      input.targetPreference !== this.#region
    )
      throw new SandboxPolicyError(
        "The requested region does not match the boxd connection",
      );
    const preset = BOXD_MACHINE_PRESETS.find((p) => p.id === input.snapshotId);
    if (!preset) throw new Error("Unknown boxd machine preset");
    const { name, hash } = identity(input.creationKey);
    const entries = allowed(input.egress);
    const labels = { "oao-workspace": hash, "oao-preset": preset.id };
    const config = {
      ssh: false,
      autoSuspendTimeout: 900,
      autoDestroyTimeout: input.retentionMinutes === undefined ? 3600 : 0,
    };
    return this.#run(async (m, sdk) => {
      await assertCleanAccount(sdk);
      const snapshot = await this.toolSnapshot(sdk, preset);
      const machine = await sandboxOperation("create", async () =>
        snapshot
          ? await m.create({
              region: this.#region,
              name,
              config,
              labels,
              isolated: true,
              fromSnapshot: snapshot.id,
              snapshotVersion: snapshot.version,
            })
          : await m.create({
              region: this.#region,
              name,
              config,
              spec: Machine.spec()
                .size(`${preset.cpu}x${preset.memoryGiB}`)
                .isolated()
                .label(labels)
                .egress(...entries),
            }),
      );
      try {
        assertMachineRegion(machine, this.#region);
        if (snapshot) {
          // Restore with the captured deny-all policy. Never merge allowlists.
          checkMachine(
            machine,
            input.creationKey,
            { mode: "none" },
            preset.id,
            this.#region,
            snapshot,
          );
          if (
            machine.deleteAt ||
            machine.idle.destroyAfter !== config.autoDestroyTimeout
          )
            throw new SandboxPolicyError("Unexpected boxd restore timers");
        }
        await requirePrivateProxy(m, machine.id);
        if (snapshot && input.egress.mode === "restricted")
          await m.setEgressAllow(machine.id, entries);
        return await this.ready(
          m,
          machine.id,
          input.creationKey,
          input.egress,
          preset.id,
          snapshot,
        );
      } catch (error) {
        await m.delete(machine.id).catch(() => undefined);
        throw error;
      }
    });
  }
  async isMissing(providerRef: string) {
    return this.#run(async (machines) => {
      try {
        const machine = await machines.get(providerRef);
        assertMachineRegion(machine, this.#region);
        return machine.status === "destroyed";
      } catch (error) {
        if (error instanceof NotFoundError) return true;
        throw error;
      }
    });
  }
  async destroy(providerRef: string, creationKey: string) {
    await this.#run(async (machines) => {
      try {
        const machine = await machines.get(providerRef);
        assertMachineRegion(machine, this.#region);
        if (
          machine.id !== providerRef ||
          machine.labels["oao-workspace"] !== identity(creationKey).hash
        )
          throw new SandboxPolicyError("boxd workspace identity mismatch");
        if (machine.status !== "destroyed") await machines.delete(providerRef);
      } catch (error) {
        if (!(error instanceof NotFoundError)) throw error;
      }
    });
  }
  async stop(sandbox: SandboxHandle) {
    await this.#run((m) => m.hibernate(sandbox.providerRef));
  }
  async execute(input: Parameters<FlueSandboxProviderPort["execute"]>[0]) {
    const command = await sandboxShell(
      this.#archive,
      toolTransport(input.sandbox.providerRef, this.#run),
    )(input.command);
    const result = await this.#run((m) =>
      m.exec(input.sandbox.providerRef, {
        command,
        cwd: ROOT,
        timeout: input.timeoutMs,
      }),
    );
    return {
      exitCode: result.exitCode,
      redactedOutput: "Sandbox command completed",
    };
  }
  flueFactory(
    sandbox: SandboxHandle,
    options: {
      readonly capabilities: readonly SandboxCapability[];
      readonly nativePdf?: NativePdfSupport;
      readonly egress?: SandboxEgressPolicy;
    },
  ): SandboxFactory {
    const browser = new BoxdBrowserController(
      sandbox.providerRef,
      this.#run,
      options.egress ?? { mode: "none" },
    );
    return {
      createSandbox: async () =>
        sandboxFromDriver(
          driver(
            sandbox.providerRef,
            this.#run,
            options.capabilities.includes("shell") ? this.#archive : undefined,
          ),
          ROOT,
        ),
      tools: (workspace) =>
        composeSandboxTools(
          workspace,
          options.capabilities,
          browser,
          options.nativePdf,
        ),
    };
  }
  async captureWorkspace({ providerRef: id }: SandboxHandle) {
    return this.#run(async (m) => {
      const archive = "/tmp/oao-" + randomUUID() + ".tar.gz";
      try {
        const result = await m.exec(id, {
          command: ["tar", "-czf", archive, "."],
          cwd: ROOT,
          timeout: 300_000,
        });
        if (result.exitCode !== 0) throw new Error("Workspace capture failed");
        const chunks: Uint8Array[] = [];
        let size = 0;
        for await (const chunk of m.fs.readStream(id, archive)) {
          size += chunk.byteLength;
          if (size > MAX_WORKSPACE_ARCHIVE_BYTES)
            throw new Error("Workspace archive exceeds the 512 MiB limit");
          chunks.push(chunk);
        }
        return Buffer.concat(chunks, size);
      } finally {
        await m.fs.remove(id, archive).catch(() => undefined);
      }
    });
  }
  async restoreWorkspace({ providerRef: id }: SandboxHandle, data: Uint8Array) {
    if (data.byteLength > MAX_WORKSPACE_ARCHIVE_BYTES)
      throw new Error("Workspace archive exceeds the 512 MiB limit");
    await this.#run(async (m) => {
      const archive = "/tmp/oao-" + randomUUID() + ".tar.gz";
      try {
        await m.fs.write(id, archive, data);
        const result = await m.exec(id, {
          command: `test "$(gzip -cd ${archive} | head -c ${MAX_EXPANDED_WORKSPACE_BYTES + 1} | wc -c)" -le ${MAX_EXPANDED_WORKSPACE_BYTES} && tar -tzf ${archive} >/dev/null && tar --no-same-owner --no-same-permissions -xzf ${archive}`,
          cwd: ROOT,
          timeout: 300_000,
        });
        if (result.exitCode !== 0) throw new Error("Workspace restore failed");
      } finally {
        await m.fs.remove(id, archive).catch(() => undefined);
      }
    });
  }
  async listWorkspaceFiles({ providerRef: id }: SandboxHandle) {
    return this.#run(async (m) => {
      const files: { name: string; path: string; sizeBytes: number }[] = [];
      const pending = [""];
      let count = 0;
      while (pending.length) {
        const dir = pending.pop()!;
        for await (const entry of m.fs.listIter(id, posix.join(ROOT, dir))) {
          const name = entry.name;
          const path = posix.join(dir, name);
          if (
            !name ||
            name === "." ||
            name === ".." ||
            /[/\0\n\r]/u.test(name) ||
            name.length > 255 ||
            path.length > 1024 ||
            path.split("/").length > MAX_WORKSPACE_MANIFEST_DEPTH ||
            ++count > MAX_WORKSPACE_MANIFEST_FILES
          )
            throw new Error("Invalid or oversized boxd workspace");
          if (entry.isSymlink) continue;
          if (entry.isDir) pending.push(path);
          else if (
            entry.isFile &&
            Number.isSafeInteger(entry.size) &&
            entry.size >= 0
          )
            files.push({ path, name, sizeBytes: entry.size });
        }
      }
      return files.sort((a, b) => a.path.localeCompare(b.path));
    });
  }
}
