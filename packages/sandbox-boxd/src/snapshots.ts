import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { Machine, NotFoundError, type Boxd } from "@boxd-sh/sdk";
import type { BoxdRegion, BOXD_MACHINE_PRESETS } from "@oao/contracts";
import {
  archiveDigest,
  SandboxPolicyError,
  type ToolSnapshot,
  type ToolSnapshotStore,
} from "@oao/sandbox-core";

type Preset = (typeof BOXD_MACHINE_PRESETS)[number];
type MachineRecord = Awaited<ReturnType<Boxd["machines"]["get"]>>;

export function sameSize(
  resources: Pick<MachineRecord["resources"], "vcpu" | "memoryBytes">,
  preset: Preset,
) {
  return (
    resources.vcpu === preset.cpu &&
    resources.memoryBytes === preset.memoryGiB * 1024 ** 3
  );
}

function checkBuilder(
  machine: MachineRecord,
  id: string,
  name: string,
  region: BoxdRegion,
  preset: Preset,
) {
  if (
    !id ||
    machine.id !== id ||
    machine.region !== region ||
    machine.name !== name ||
    machine.os !== "linux" ||
    machine.source ||
    machine.shared ||
    machine.ssh ||
    !machine.networking.isolated ||
    machine.networking.networks.length ||
    machine.egressAllow.length !== 1 ||
    machine.egressAllow[0] !== "none" ||
    !sameSize(machine.resources, preset)
  )
    throw new SandboxPolicyError("Unsafe boxd tool snapshot builder");
}

export async function resolveToolSnapshot(
  sdk: Pick<Boxd, "machines" | "snapshots">,
  store: ToolSnapshotStore,
  region: BoxdRegion,
  preset: Preset,
  archive: string,
  install: (builder: string) => Promise<void>,
  checkAccount: () => Promise<void>,
) {
  const digest = await archiveDigest(archive);
  const { snapshots, machines } = sdk;
  async function ready(pin: ToolSnapshot, creating: boolean) {
    const deadline = Date.now() + 90_000;
    let unarchiving = false;
    do {
      const info = await snapshots.get(pin.id, { region });
      if (
        info.id !== pin.id ||
        info.name !== pin.name ||
        info.region !== region ||
        info.os !== "linux" ||
        (info.version !== null && info.version !== pin.version) ||
        info.status === "failed"
      )
        throw new SandboxPolicyError(
          "Unexpected boxd tool snapshot identity or state",
        );
      if (info.status === "ready" && info.version === pin.version) {
        if (!sameSize(info, preset))
          throw new SandboxPolicyError("Unexpected boxd tool snapshot size");
        if (info.storage === "local") return;
        if (
          !creating &&
          !unarchiving &&
          (info.storage === "archived" || info.storage === "archiving")
        ) {
          await snapshots.unarchive(pin.id, { region });
          unarchiving = true;
        }
      }
      await delay(500);
    } while (Date.now() < deadline);
    throw new SandboxPolicyError(
      "Timed out waiting for the boxd tool snapshot",
    );
  }

  return store.resolve(
    region,
    preset.id,
    digest,
    async (pin) => {
      try {
        await ready(pin, false);
        return true;
      } catch (error) {
        if (error instanceof NotFoundError) return false;
        throw error;
      }
    },
    async () => {
      // A snapshot includes memory. Never capture an agent machine, even if
      // the workspace is empty. This builder receives no run input or credentials.
      const name = "oao-tools-" + randomUUID().replaceAll("-", "").slice(0, 20);
      const builder = await machines.create({
        region,
        name,
        spec: Machine.spec()
          .size(`${preset.cpu}x${preset.memoryGiB}`)
          .isolated()
          .egress("none"),
        config: {
          ssh: false,
          autoDestroyTimeout: 900,
          autoSuspendTimeout: 900,
        },
        deleteAfter: 900,
      });
      try {
        checkBuilder(builder, builder.id, name, region, preset);
        if (!(await machines.proxies.setAuth(builder.id, "on")).auth)
          throw new SandboxPolicyError("boxd HTTPS authentication is required");
        checkBuilder(
          await machines.waitUntilReady(builder.id),
          builder.id,
          name,
          region,
          preset,
        );
        await install(builder.id);
        if ((await archiveDigest(archive)) !== digest)
          throw new SandboxPolicyError(
            "Sandbox tools changed during installation",
          );
        await checkAccount();
        checkBuilder(
          await machines.get(builder.id),
          builder.id,
          name,
          region,
          preset,
        );
        const saved = await snapshots.create(builder.id, name, { region });
        if (
          saved.name !== name ||
          !saved.id ||
          saved.version !== 1 ||
          saved.pausedAutomations
        )
          throw new SandboxPolicyError("Unexpected boxd snapshot capture");
        const pin = { id: saved.id, name, version: saved.version };
        await ready(pin, true);
        return pin;
      } finally {
        // The builder also has a hard deletion timer. A transient teardown
        // failure must not discard a verified capture or mask a setup error.
        await machines.delete(builder.id).catch(() => undefined);
      }
    },
  );
}
