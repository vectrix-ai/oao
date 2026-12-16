import assert from "node:assert/strict";
import test from "node:test";
import type { Machines } from "@boxd-sh/sdk";
import { BoxdBrowserController } from "../src/browser.js";

function fixture() {
  const commands: string[][] = [];
  const removed: string[] = [];
  let batch: string[][] = [];
  const m = {
    fs: {
      async write(
        _id: string,
        path: string,
        data: string,
        options: { mode: number },
      ) {
        assert.match(path, /^\/tmp\/oao-browser-[\da-f-]+\.json$/u);
        assert.equal(options.mode, 0o600);
        batch = JSON.parse(data);
        commands.push(...batch);
      },
      async read(_id: string, path: string, options: { length: number }) {
        assert.equal(path, batch[1]?.[1]);
        assert.ok(options.length < 5_000_000);
        return new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);
      },
      async remove(_id: string, path: string) {
        removed.push(path);
      },
    },
    async exec(
      _id: string,
      { command, cwd }: { command: string; cwd: string },
    ) {
      assert.equal(cwd, "/");
      assert.match(
        command,
        /^agent-browser --session oao .* --json batch --bail < \/tmp\/oao-browser-[\da-f-]+\.json$/u,
      );
      return {
        exitCode: 0,
        stdout: JSON.stringify(
          batch.map(() => ({
            success: true,
            result: { snapshot: "textbox [ref=e1]" },
          })),
        ),
      };
    },
  };
  const controller = new BoxdBrowserController(
    "test",
    (fn) => fn(m as unknown as Machines),
    { mode: "restricted", allowedDomains: ["*.example.org"] },
  );
  return { controller, commands, removed, m };
}

test("browser validates destinations before contacting the machine", async () => {
  const { controller, commands } = fixture();
  for (const url of [
    "https://example.org",
    "https://badexample.org",
    "https://user:pass@sub.example.org",
    "file:///tmp/test",
    "javascript:alert(1)",
    "relative",
  ])
    await assert.rejects(controller.navigate(url));
  await assert.rejects(
    controller.interact({ action: "click", nodeId: "--config" }),
  );
  await assert.rejects(controller.snapshot(AbortSignal.abort()));
  assert.deepEqual(commands, []);
  await controller.navigate("http://127.0.0.1:8000");
  await controller.navigate("https://sub.example.org");
  assert.deepEqual(commands, [
    ["open", "http://127.0.0.1:8000/"],
    ["open", "https://sub.example.org/"],
  ]);
});

test("boxd maps accessibility actions and keeps arguments out of shell syntax", async () => {
  const { controller, commands, removed } = fixture();
  const result = await controller.snapshot();
  assert.equal(result.accessibilityTree, "textbox [ref=e1]");
  assert.equal(result.screenshotBase64, "/9j/2Q==");
  assert.equal(removed.length, 2);
  const value = "--config 'quoted' $(example)\nsecond line";
  await controller.interact({ action: "set_value", nodeId: "e1", value });
  await controller.interact({ action: "click", nodeId: "@e2" });
  await controller.interact({
    action: "press",
    key: "A",
    modifiers: ["ctrl", "Shift"],
  });
  await controller.interact({ action: "scroll", direction: "up", amount: 2 });
  assert.deepEqual(commands.slice(2), [
    ["fill", "@e1", value],
    ["click", "@e2"],
    ["press", "Control+Shift+A"],
    ["scroll", "up", "200"],
  ]);
});

test("browser cleans up failed snapshots and does not echo form input", async () => {
  const { controller, removed, m } = fixture();
  m.exec = async () => ({
    exitCode: 0,
    stdout: JSON.stringify([{ success: false, error: "private form input" }]),
  });
  await assert.rejects(controller.snapshot(), /Invalid browser response/u);
  assert.equal(removed.length, 2);
});
