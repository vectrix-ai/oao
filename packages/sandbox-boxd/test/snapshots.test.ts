import { strict as assert } from "node:assert";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  NotFoundError,
  type Boxd,
  type MachineCreateParams,
  type MachineSpecBuilder,
} from "@boxd-sh/sdk";
import { BOXD_MACHINE_PRESETS } from "@oao/contracts";
import type { ToolSnapshot, ToolSnapshotStore } from "@oao/sandbox-core";
import { BoxdManagedProvider } from "../src/index.js";

const preset = BOXD_MACHINE_PRESETS[0]!;
const policy = { mode: "none" } as const;
const input = { creationKey: "test", egress: policy, snapshotId: preset.id };
const archive = fileURLToPath(import.meta.url);
function fixture() {
  const events: string[] = [];
  let pin: ToolSnapshot | undefined;
  const seed = {
    name: "",
    id: "seed",
    os: "linux",
    ssh: false,
    shared: false,
    source: null,
    region: "fra",
    networking: { networks: [], isolated: true },
    egressAllow: ["none"],
    resources: { vcpu: 1, memoryBytes: 4 * 1024 ** 3 },
  };
  const vm = {
    ...seed,
    id: "agent",
    labels: {},
    idle: { destroyAfter: 3600 },
    status: "running",
    source: { kind: "snapshot", id: "saved", name: "", version: 1 },
  };
  const snapshot = {
    id: "saved",
    name: "",
    os: "linux",
    region: "fra",
    status: "ready",
    storage: "local",
    version: 1,
    ...seed.resources,
  };
  const store: ToolSnapshotStore = {
    async resolve(region, id, digest, available, build) {
      assert.equal(region, "fra");
      assert.equal(id, preset.id);
      assert.match(digest, /^[0-9a-f]{64}$/u);
      if (!pin || !(await available(pin))) pin = await build();
      return pin;
    },
    async trusted(_region, _preset, source) {
      return (
        source.id === pin?.id &&
        source.version === pin.version &&
        source.name === pin.name
      );
    },
  };
  const snapshots = {
    async get(id: string) {
      assert.equal(id, "saved");
      return snapshot;
    },
    async unarchive(id: string, { region }: { region: string }) {
      assert.equal(id, snapshot.id);
      assert.equal(region, "fra");
      events.push("unarchive");
      snapshot.storage = "local";
    },
    async create(id: string, name: string) {
      assert.equal(id, seed.id);
      events.push("save");
      snapshot.name = name;
      return { ...snapshot, pausedAutomations: 0 };
    },
  };
  const machines = {
    async create(params: MachineCreateParams) {
      assert.equal(params.region, "fra");
      assert.equal(params.config?.ssh, false);
      if (params.spec) {
        events.push("build");
        const spec = (params.spec as MachineSpecBuilder).resolve();
        assert.equal(spec.isolated, true);
        assert.equal(spec.base, undefined);
        assert.deepEqual(spec.egress, ["none"]);
        assert.ok(!spec.labels?.["oao-workspace"]);
        assert.equal(params.deleteAfter, 900);
        seed.name = params.name!;
        return seed;
      }
      events.push("restore");
      assert.equal(params.fromSnapshot, pin?.id);
      assert.equal(params.snapshotVersion, 1);
      assert.equal(params.isolated, true);
      vm.name = params.name!;
      vm.labels = params.labels!;
      vm.source.name = snapshot.name;
      vm.idle.destroyAfter = params.config!.autoDestroyTimeout!;
      return vm;
    },
    async get(id: string) {
      return id === seed.id ? seed : vm;
    },
    async waitUntilReady(id: string) {
      return this.get(id);
    },
    async list() {
      return [vm];
    },
    async wake() {
      events.push("wake");
    },
    async setEgressAllow(_id: string, entries: string[]) {
      events.push("restrict");
      vm.egressAllow = entries;
    },
    proxies: {
      async setAuth() {
        return { auth: true };
      },
    },
    fs: {
      async mkdir() {
        events.push("workspace");
      },
      async write(
        _id: string,
        _path: string,
        stream: AsyncIterable<Uint8Array>,
      ) {
        for await (const chunk of stream) assert.ok(chunk.length);
        events.push("upload");
      },
    },
    async exec(id: string, { command }: { command: string }) {
      assert.equal(id, seed.id);
      return { exitCode: command.startsWith("test -f") ? 1 : 0 };
    },
    async delete(id: string) {
      events.push("delete-" + id);
    },
  };
  const sdk = {
    machines,
    snapshots,
    orgs: { list: async () => [{ slug: "test" }] },
    secrets: { list: async () => [] },
    regions: { list: async () => [{ id: "fra", orgState: "enabled" }] },
    close: async () => {},
  } as unknown as Boxd;
  const provider = new BoxdManagedProvider(
    {
      apiKey: "test",
      target: "fra",
      snapshots: store,
      toolsArchive: archive,
      useToolSnapshots: true,
    },
    () => sdk,
  );
  return { provider, snapshot, seed, vm, events, snapshots, machines };
}

test("builds only from a dedicated offline seed, then restores the pinned ID and version", async () => {
  const { provider, events, vm } = fixture();
  const first = await provider.create(input);
  assert.deepEqual(events, [
    "build",
    "upload",
    "save",
    "delete-seed",
    "restore",
    "workspace",
  ]);
  assert.deepEqual(
    await provider.findByCreationKey("test", policy, preset.id),
    first,
  );
  await provider.create({
    ...input,
    creationKey: "next",
    retentionMinutes: 0,
    egress: { mode: "restricted", allowedDomains: ["example.org"] },
  });
  assert.equal(vm.idle.destroyAfter, 0);
  assert.deepEqual(events.slice(6), [
    "workspace",
    "restore",
    "restrict",
    "workspace",
  ]);
});

test("rejects foreign provenance before waking a machine", async () => {
  const { provider, events, vm } = fixture();
  await provider.create(input);
  vm.status = "hibernated";
  vm.source.version++;
  await assert.rejects(
    provider.findByCreationKey("test", policy, preset.id),
    /Untrusted/u,
  );
  assert.ok(!events.includes("wake"));
});

test("rejects a changed snapshot version or region and never restores it", async () => {
  for (const change of [
    { version: 2 },
    { region: "nyc" },
    { vcpu: 8 },
    { id: "foreign" },
  ]) {
    const { provider, events, snapshot } = fixture();
    await provider.create(input);
    Object.assign(snapshot, change);
    await assert.rejects(
      provider.create(input),
      /Unexpected boxd tool snapshot/u,
    );
    assert.equal(events.filter((x) => x === "restore").length, 1);
  }
});

test("a missing snapshot rebuilds once and a failed builder is removed", async () => {
  const { provider, events, snapshots } = fixture();
  await provider.create(input);
  const get = snapshots.get;
  snapshots.get = async () => {
    snapshots.get = get;
    throw new NotFoundError("gone");
  };
  await provider.create(input);
  assert.equal(events.filter((x) => x === "build").length, 2);
  const bad = fixture();
  bad.seed.egressAllow = [];
  await assert.rejects(bad.provider.create(input), /Unsafe boxd/u);
  assert.deepEqual(bad.events, ["build", "delete-seed"]);
});

test("unexpected inherited egress fails closed before applying a restricted policy", async () => {
  const { provider, events, vm } = fixture();
  vm.egressAllow = ["unexpected.example"];
  await assert.rejects(
    provider.create({
      ...input,
      egress: { mode: "restricted", allowedDomains: ["example.org"] },
    }),
    /policy mismatch/u,
  );
  assert.ok(!events.includes("restrict"));
  assert.equal(events.at(-1), "delete-agent");
});

test("unarchives the registered snapshot before restoring without a new upload", async () => {
  const { provider, snapshot, events } = fixture();
  await provider.create(input);
  snapshot.storage = "archived";
  await provider.create({ ...input, creationKey: "next" });
  assert.deepEqual(events.slice(6), ["unarchive", "restore", "workspace"]);
});

test("rejects a substituted builder before uploading and removes the original", async () => {
  const { provider, machines, events, seed } = fixture();
  machines.waitUntilReady = async () => ({ ...seed, id: "another" });
  await assert.rejects(provider.create(input), /Unsafe boxd/u);
  assert.deepEqual(events, ["build", "delete-seed"]);
});

test("rejects a restored agent with the builder's deletion timer", async () => {
  const { provider, vm, events } = fixture();
  Object.assign(vm, { deleteAt: new Date() });
  await assert.rejects(provider.create(input), /restore timers/u);
  assert.deepEqual(events.slice(-2), ["restore", "delete-agent"]);
});

test("a failed builder deletion keeps the verified snapshot and its hard cleanup timer", async () => {
  const { provider, machines, events } = fixture();
  machines.delete = async () => {
    throw new Error("transport failure");
  };
  await provider.create(input);
  await provider.create({ ...input, creationKey: "next" });
  assert.equal(events.filter((x) => x === "save").length, 1);
  assert.equal(events.filter((x) => x === "restore").length, 2);
});

test("prepares a durable snapshot before allocating a retained workspace", async () => {
  const { provider, events } = fixture();
  await provider.prepareCreation(preset.id);
  assert.deepEqual(events, ["build", "upload", "save", "delete-seed"]);
  await provider.create({ ...input, retentionMinutes: 0 });
  assert.deepEqual(events.slice(4), ["restore", "workspace"]);
});
