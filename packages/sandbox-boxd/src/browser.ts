import { randomUUID } from "node:crypto";
import type { Machines } from "@boxd-sh/sdk";
import {
  type BrowserInteraction,
  type BrowserSnapshot,
  type SandboxBrowserController,
  type SandboxEgressPolicy,
  throwIfAborted,
  validateBrowserUrl,
} from "@oao/sandbox-core";

function interaction(input: BrowserInteraction): string[] {
  switch (input.action) {
    case "click":
    case "set_value": {
      if (!/^@?e[0-9]+$/u.test(input.nodeId))
        throw new Error(
          "Use a node reference from the latest browser snapshot",
        );
      const ref = input.nodeId.startsWith("@")
        ? input.nodeId
        : "@" + input.nodeId;
      return input.action === "click"
        ? ["click", ref]
        : ["fill", ref, input.value];
    }
    case "press": {
      const keys = [
        ...(input.modifiers ?? []).map((modifier) => {
          switch (modifier.toLowerCase()) {
            case "ctrl":
            case "control":
              return "Control";
            case "cmd":
            case "meta":
              return "Meta";
            case "shift":
              return "Shift";
            case "alt":
              return "Alt";
            default:
              throw new Error("Unknown browser key modifier");
          }
        }),
        input.key,
      ];
      return ["press", keys.join("+")];
    }
    case "scroll":
      // Daytona measures scroll in wheel ticks. agent-browser uses pixels.
      return ["scroll", input.direction, String((input.amount ?? 3) * 100)];
  }
}

// The named Chromium session lives inside the isolated machine. Flue can
// recreate this controller between any two actions, including snapshot and click.
export class BoxdBrowserController implements SandboxBrowserController {
  constructor(
    private readonly id: string,
    private readonly run: <T>(
      fn: (machines: Machines) => Promise<T>,
    ) => Promise<T>,
    private readonly policy: SandboxEgressPolicy,
  ) {}

  async navigate(value: string, signal?: AbortSignal): Promise<void> {
    const url = validateBrowserUrl(value, this.policy);
    await this.batch([["open", url.href]], signal);
  }

  async interact(
    input: BrowserInteraction,
    signal?: AbortSignal,
  ): Promise<void> {
    await this.batch([interaction(input)], signal);
  }

  async snapshot(signal?: AbortSignal): Promise<BrowserSnapshot> {
    const path = "/tmp/oao-screen-" + randomUUID() + ".jpg";
    const snapshot = await this.batch(
      [["snapshot"], ["screenshot", path]],
      signal,
      path,
    );
    if (!snapshot) throw new Error("boxd browser snapshot unavailable");
    return snapshot;
  }

  private async batch(
    commands: string[][],
    signal?: AbortSignal,
    screenshot?: string,
  ) {
    throwIfAborted(signal);
    const input = "/tmp/oao-browser-" + randomUUID() + ".json";
    const result = await this.run(async (m) => {
      try {
        // Batch stdin keeps page text, leading dashes and user values out of
        // shell syntax and CLI options. Never return the CLI's echoed commands.
        await m.fs.write(this.id, input, JSON.stringify(commands), {
          mode: 0o600,
        });
        throwIfAborted(signal);
        const response = await m.exec(this.id, {
          cwd: "/",
          command:
            "agent-browser --session oao --screenshot-format jpeg --screenshot-quality 70 --json batch --bail < " +
            input,
          timeout: 30_000,
        });
        if (response.exitCode !== 0) throw new Error("Browser action failed");
        const rows: unknown = JSON.parse(response.stdout);
        if (
          !Array.isArray(rows) ||
          rows.length !== commands.length ||
          rows.some((row) => row?.success !== true)
        )
          throw new Error("Invalid browser response");
        if (!screenshot) return;
        const tree: unknown = rows[0].result?.snapshot;
        if (typeof tree !== "string")
          throw new Error("No browser accessibility tree");
        const limit = 4 * 1024 * 1024;
        const bytes = await m.fs.read(this.id, screenshot, {
          length: limit + 1,
        });
        if (bytes.length > limit || bytes[0] !== 0xff || bytes[1] !== 0xd8)
          throw new Error("Invalid browser screenshot");
        return {
          accessibilityTree: tree,
          screenshotBase64: Buffer.from(bytes).toString("base64"),
        };
      } finally {
        await m.fs.remove(this.id, input).catch(() => undefined);
        if (screenshot)
          await m.fs.remove(this.id, screenshot).catch(() => undefined);
      }
    });
    throwIfAborted(signal);
    return result;
  }
}
