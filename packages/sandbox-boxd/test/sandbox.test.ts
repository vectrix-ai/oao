import test from "node:test";
import {
  AuthenticationError,
  APIStatusError,
  NotFoundError,
} from "@boxd-sh/sdk";
import assert from "node:assert/strict";
import type {
  Boxd,
  MachineCreateFromSpecParams,
  MachineSpecBuilder,
  Machines,
} from "@boxd-sh/sdk";
import { BOXD_MACHINE_PRESETS } from "@oao/contracts";
import { observeSandboxStartup } from "@oao/sandbox-core";
import { BoxdManagedProvider } from "../src/index.js";

const key = "org:project:thread";
const preset = BOXD_MACHINE_PRESETS[0]!.id;
const policy = { mode: "none" } as const;
const root = "/home/boxd/workspace";

function fixture(
  inheritsSecrets = false,
  target?: "fra" | "nyc",
  destroyAfter = 3600,
) {
  const machine = {
    name: "",
    id: "instance",
    labels: {} as Record<string, string>,
    os: "linux",
    ssh: false,
    source: null,
    status: "running",
    region: (target ?? "fra") as string | null,
    networking: { networks: [], isolated: true },
    egressAllow: [] as string[],
  };
  const calls: string[] = [];
  const regions = [
    { id: "fra", home: true, orgState: "enabled" },
    { id: "nyc", home: false, orgState: "enabled" },
  ];
  const lifecycle: string[] = [];

  const machines = {
    proxies: {
      async setAuth(id: string, auth: string) {
        lifecycle.push("proxy");
        assert.equal(id, machine.id);
        assert.equal(auth, "on");
        return { auth: true };
      },
    },
    async create(params: MachineCreateFromSpecParams) {
      assert.equal(params.region, target ?? "fra");
      const spec = (params.spec as MachineSpecBuilder).resolve();
      assert.equal(spec.isolated, true);
      assert.equal(spec.size, "1x4");
      assert.equal(params.config?.ssh, false);
      assert.equal(params.config?.autoSuspendTimeout, 900);
      assert.equal(params.config?.autoDestroyTimeout, destroyAfter);
      assert.equal(spec.base, undefined);
      Object.assign(machine, {
        name: params.name,
        labels: spec.labels,
        egressAllow: spec.egress,
      });
      return machine;
    },
    async list() {
      return [machine];
    },
    async get() {
      if (lifecycle.includes("delete")) throw new NotFoundError("gone");
      return machine;
    },
    async delete() {
      lifecycle.push("delete");
    },
    async waitUntilReady() {
      lifecycle.push("ready");
      return machine;
    },
    async wake() {
      calls.push("wake");
    },
    async resume() {
      calls.push("resume");
    },
    async start() {
      calls.push("start");
    },
    async hibernate() {
      calls.push("hibernate");
    },
    async exec(
      _id: string,
      options: { command: string; cwd: string; timeout?: number },
    ) {
      calls.push(JSON.stringify(options));
      return { stdout: "ok", stderr: "warning", exitCode: 0 };
    },
    fs: {
      async mkdir(_id: string, path: string) {
        lifecycle.push("mkdir");
        assert.equal(path, root);
      },
      async read() {
        return new Uint8Array([0, 255]);
      },
      async *readStream() {
        yield new Uint8Array([1]);
        yield new Uint8Array([2]);
      },
      async write() {
        calls.push("write");
      },
      async remove() {
        calls.push("remove");
      },
      async *listIter(_id: string, path: string) {
        if (path === root) {
          yield { name: "folder", isDir: true };
          yield { name: "link", isSymlink: true, isDir: true };
        } else yield { name: "file", size: 5, isFile: true };
      },
    },
  };
  const regionApi = { list: async () => regions };
  const provider = new BoxdManagedProvider(
    { apiKey: "test-value", ...(target ? { target } : {}) },
    (options) => {
      assert.equal(options.target, target ?? "fra");
      return {
        machines: machines as unknown as Machines,
        snapshots: {} as Boxd["snapshots"],
        regions: regionApi as unknown as Boxd["regions"],
        orgs: {
          list: async () => [{ slug: "dedicated" }],
        } as unknown as Boxd["orgs"],
        secrets: {
          list: async () => (inheritsSecrets ? [{ scope: "all" }] : []),
        } as unknown as Boxd["secrets"],
        close: async () => {},
      };
    },
  );
  return { machine, calls, provider, regions, lifecycle, machines, regionApi };
}

test("startup retains boxd region and resume errors before SDK sanitization", async () => {
  const { provider, machine, machines, regionApi } = fixture();
  await provider.create({
    creationKey: key,
    snapshotId: preset,
    egress: policy,
  });
  machine.status = "suspended";
  machines.resume = async () => {
    throw new APIStatusError("private", undefined, { httpStatus: 503 });
  };
  const received: string[] = [];
  const observed = observeSandboxStartup(
    {
      async createSandbox() {
        await provider.findByCreationKey(key, policy, preset);
        throw new Error("unexpected success");
      },
      async persistWorkspace() {},
    },
    async (diagnostic) => {
      received.push(diagnostic.operation + ":" + diagnostic.cause);
      received.push(String(diagnostic.status));
    },
  );
  await assert.rejects(
    observed.createSandbox({ id: "test" }),
    /boxd sandbox operation failed/u,
  );
  regionApi.list = async () => {
    throw new AuthenticationError("private", 16, { httpStatus: 401 });
  };
  await assert.rejects(
    observed.createSandbox({ id: "test" }),
    /boxd sandbox operation failed/u,
  );
  assert.deepEqual(received, [
    "resume:http_503",
    "503",
    "regions.list:AuthenticationError",
    "401",
  ]);
});

test("isolated creation, policy verification and recovery before tools", async () => {
  const { machine, calls, provider } = fixture();
  const handle = await provider.create({
    creationKey: key,
    snapshotId: preset,
    egress: policy,
  });
  assert.deepEqual(machine.egressAllow, ["none"]);
  assert.ok(!JSON.stringify(machine.labels).includes(key));
  await provider.stop(handle);
  for (const status of ["hibernated", "suspended", "stopped"]) {
    machine.status = status;
    assert.deepEqual(
      await provider.findByCreationKey(key, policy, preset),
      handle,
    );
  }
  assert.deepEqual(calls, ["hibernate", "wake", "resume", "start"]);
  machine.egressAllow = [];
  await assert.rejects(provider.findByCreationKey(key, policy, preset));
  assert.equal(calls.length, 4);
  await assert.rejects(
    provider.create({ creationKey: key, snapshotId: "other", egress: policy }),
  );
  await assert.rejects(
    provider.create({
      creationKey: key,
      snapshotId: preset,
      egress: { mode: "restricted" },
    }),
  );
});

test("restricted creation, Flue tools, archive transfer and manifest", async () => {
  const { machine, calls, provider } = fixture();
  const handle = await provider.create({
    creationKey: key,
    snapshotId: preset,
    egress: {
      mode: "restricted",
      allowedDomains: ["api.example.com"],
      allowedCidrs: ["8.8.8.0/24"],
    },
  });
  assert.deepEqual(machine.egressAllow, ["8.8.8.0/24", "api.example.com"]);
  const browser = provider.flueFactory(handle, {
    capabilities: ["browser"],
    egress: policy,
  });
  const workspace = await browser.createSandbox({ id: "browser" });
  const tools = browser.tools?.(workspace, { subagents: {} });
  assert.deepEqual(
    tools?.map((t) => t.name),
    ["browser_navigate", "browser_snapshot", "browser_interact"],
  );
  await assert.rejects(
    tools![0]!.execute("navigate", { url: "https://example.com" }),
    /allowlist/u,
  );
  assert.deepEqual(calls, []);
  const factory = provider.flueFactory(handle, {
    capabilities: ["filesystem_read", "shell"],
  });
  const sandbox = await factory.createSandbox({ id: "test" });
  assert.deepEqual(
    await sandbox.readFileBuffer(root + "/file"),
    new Uint8Array([0, 255]),
  );
  assert.equal(await sandbox.exists(root + "/.agents/skills/x"), false);
  await assert.rejects(sandbox.readFile(root + "/.agents/skills/x"));
  assert.deepEqual(await sandbox.exec("pwd", { timeoutMs: 1000 }), {
    stdout: "ok",
    stderr: "warning",
    exitCode: 0,
  });
  assert.deepEqual(JSON.parse(calls[0]!), {
    command: "pwd",
    cwd: root,
    timeout: 1000,
  });
  const archive = await provider.captureWorkspace(handle);
  assert.deepEqual([...archive], [1, 2]);
  await provider.restoreWorkspace(handle, archive);
  assert.equal(calls.filter((c) => c === "remove").length, 2);
  assert.deepEqual(await provider.listWorkspaceFiles(handle), [
    { name: "file", path: "folder/file", sizeBytes: 5 },
  ]);
});

test("boxd normalizes host CIDRs while inherited secrets fail closed", async () => {
  const egress = { mode: "restricted", allowedCidrs: ["8.8.8.8/32"] } as const;
  const { provider, machine } = fixture();
  const handle = await provider.create({
    creationKey: key,
    snapshotId: preset,
    egress,
  });
  machine.egressAllow = ["8.8.8.8"];
  assert.deepEqual(
    await provider.findByCreationKey(key, egress, preset),
    handle,
  );
  const unsafe = fixture(true);
  await assert.rejects(
    unsafe.provider.create({
      creationKey: key,
      snapshotId: preset,
      egress: policy,
    }),
  );
  assert.equal(unsafe.machine.name, "");
});

test("boxd pins workloads to Frankfurt when both regions are enabled", async () => {
  const { provider, regions, machine, calls } = fixture();
  const handle = await provider.create({
    creationKey: key,
    snapshotId: preset,
    egress: policy,
  });
  assert.equal(handle.target, "fra");
  regions[0]!.home = false;
  regions[1]!.home = true;
  machine.status = "hibernated";
  assert.deepEqual(
    await provider.findByCreationKey(key, policy, preset),
    handle,
  );
  assert.deepEqual(calls, ["wake"]);
  const result = await provider.execute({
    sandbox: handle,
    command: "pwd",
    timeoutMs: 1000,
  });
  assert.equal(result.exitCode, 0);
});

test("New York uses its own region for creation and reuse, even with Frankfurt disabled", async () => {
  const { provider, regions, machine, calls } = fixture(false, "nyc");
  regions[0]!.orgState = "available";
  const input = {
    creationKey: key,
    snapshotId: preset,
    egress: policy,
    targetPreference: "nyc",
  };
  const handle = await provider.create(input);
  assert.equal(handle.target, "nyc");
  machine.status = "hibernated";
  assert.deepEqual(
    await provider.findByCreationKey(key, policy, preset),
    handle,
  );
  assert.deepEqual(calls, ["wake"]);
  machine.region = "fra";
  await assert.rejects(
    provider.findByCreationKey(key, policy, preset),
    /placement in nyc/u,
  );
  assert.deepEqual(calls, ["wake"]);
  regions[0]!.orgState = "enabled";
  regions[1]!.orgState = "available";
  await assert.rejects(provider.create(input), /nyc.*must be enabled/u);
});

test("boxd refuses unknown or conflicting targets and never falls back when Frankfurt is unavailable", async () => {
  assert.throws(
    () => new BoxdManagedProvider({ apiKey: "test-value", target: "all" }),
    /Invalid boxd region/u,
  );
  const input = { creationKey: key, snapshotId: preset, egress: policy };
  const { provider, regions, machine, calls } = fixture();
  await assert.rejects(provider.create({ ...input, targetPreference: "nyc" }));
  assert.equal(machine.name, "");
  const handle = await provider.create(input);
  machine.status = "hibernated";
  for (const state of ["available", "requested", "unknown"]) {
    regions[0]!.orgState = state;
    await assert.rejects(provider.create(input), /fra.*must be enabled/u);
    await assert.rejects(
      provider.findByCreationKey(key, policy, preset),
      /fra.*must be enabled/u,
    );
  }
  regions.shift();
  await assert.rejects(provider.create(input));
  await assert.rejects(
    provider.execute({ sandbox: handle, command: "pwd", timeoutMs: 1000 }),
  );
  assert.deepEqual(calls, []);
});

test("boxd rejects unverified machine regions before setup or wake", async () => {
  const input = { creationKey: key, snapshotId: preset, egress: policy };
  for (const region of ["nyc", null]) {
    const { machine, provider, calls, lifecycle, machines } = fixture();
    machine.region = region;
    await assert.rejects(provider.create(input), /machine placement in fra/u);
    assert.deepEqual(lifecycle, ["delete"]);
    machine.status = "hibernated";
    await assert.rejects(provider.findByCreationKey(key, policy, preset));
    assert.deepEqual(calls, []);
    assert.deepEqual(lifecycle, ["delete"]);
    machine.region = "fra";
    machines.waitUntilReady = async () => ({ ...machine, region });
    await assert.rejects(provider.create(input));
    assert.deepEqual(lifecycle, ["delete", "proxy", "delete"]);
  }
});

test("boxd redacts errors from the SDK", async () => {
  const { machines, provider } = fixture();
  machines.list = async () => {
    throw new Error("sensitive provider response");
  };
  await assert.rejects(provider.findByCreationKey(key, policy, preset), {
    message: "boxd sandbox operation failed",
  });
});

test("managed retention disables boxd destruction and deletes the verified machine without waking it", async () => {
  for (const retentionMinutes of [0, 240]) {
    const { provider, machine, lifecycle, calls } = fixture(false, "fra", 0);
    await provider.create({
      creationKey: key,
      snapshotId: preset,
      egress: policy,
      retentionMinutes,
    });
    machine.status = "hibernated";
    assert.equal(
      (await provider.findByCreationKey(key, policy, preset, "retire"))
        ?.providerRef,
      machine.id,
    );
    assert.equal(await provider.isMissing(machine.id), false);
    await assert.rejects(provider.destroy(machine.id, "other"));
    await provider.destroy(machine.id, key);
    assert.equal(await provider.isMissing(machine.id), true);
    await provider.destroy(machine.id, key);
    assert.deepEqual(calls, []);
    assert.equal(lifecycle.filter((action) => action === "delete").length, 1);
  }
});
