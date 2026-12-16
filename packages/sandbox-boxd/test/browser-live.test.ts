import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { BOXD_MACHINE_PRESETS } from "@oao/contracts";
import { BoxdManagedProvider } from "../src/index.js";

const key = process.env.OAO_TEST_BOXD_FRA_API_KEY;
test(
  "boxd Chromium returns usable node references and a JPEG in Frankfurt",
  {
    skip: !key && "requires a dedicated OAO_TEST_BOXD_FRA_API_KEY",
  },
  async () => {
    const provider = new BoxdManagedProvider({ apiKey: key!, target: "fra" });
    const creationKey = randomUUID();
    const egress = { mode: "none" } as const;
    const handle = await provider.create({
      creationKey,
      egress,
      snapshotId: BOXD_MACHINE_PRESETS[0]!.id,
      targetPreference: "fra",
    });
    try {
      const factory = provider.flueFactory(handle, {
        capabilities: ["shell", "browser", "filesystem_write"],
        egress,
      });
      const workspace = await factory.createSandbox({ id: creationKey });
      await workspace.writeFile(
        "index.html",
        `<button onclick="this.textContent='Done'">Start</button>`,
      );
      await workspace.exec(
        "python3 -m http.server 8765 -b 127.0.0.1 >/dev/null 2>&1 & sleep 1",
      );
      const tools = factory.tools?.(workspace, { subagents: {} });
      assert.ok(tools);
      const call = (name: string, args: Record<string, string> = {}) =>
        tools.find((t) => t.name === name)!.execute(randomUUID(), args);
      await call("browser_navigate", { url: "http://127.0.0.1:8765/" });
      const result = await call("browser_snapshot");
      const tree = result.content.find((c) => c.type === "text");
      const image = result.content.find((c) => c.type === "image");
      assert.ok(image?.type === "image" && image.data.startsWith("/9j/"));
      const nodeId =
        tree?.type === "text" &&
        /button.*Start.*ref=(e\d+)/u.exec(tree.text)?.[1];
      assert.ok(nodeId);
      await call("browser_interact", { action: "click", nodeId });
      const after = await call("browser_snapshot");
      assert.ok(
        after.content.some(
          (c) => c.type === "text" && /button.*Done/u.test(c.text),
        ),
      );
    } finally {
      await provider.destroy(handle.providerRef, creationKey);
    }
  },
);
