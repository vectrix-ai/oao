import { AsyncLocalStorage } from "node:async_hooks";
import { safeDiagnostic, type FailureDiagnostic } from "@oao/domain";
import type { ManagedSandboxFactory } from "./index.js";

interface Startup {
  provider?: string;
  sandboxId?: string;
  state?: string;
  restoreStarted?: boolean;
  failure?: FailureDiagnostic;
  recovery?: FailureDiagnostic;
}
const current = new AsyncLocalStorage<Startup>();
const states = new Set([
  "stopped",
  "archived",
  "running",
  "started",
  "starting",
  "error",
  "destroyed",
  "build_failed",
  "failed",
  "hibernated",
  "suspended",
  "creating",
  "unknown",
]);
export function sandboxIdentity(provider?: string, sandboxId?: string) {
  const scope = current.getStore();
  if (!scope) return;
  if (provider === "boxd" || provider === "daytona") scope.provider = provider;
  if (sandboxId) scope.sandboxId = sandboxId;
}
export function sandboxState(state?: string) {
  const scope = current.getStore();
  if (scope) scope.state = state && states.has(state) ? state : "unknown";
}
export async function sandboxOperation<T>(
  operation: string,
  work: () => Promise<T>,
): Promise<T> {
  const scope = current.getStore();
  if (!scope) return work();
  if (operation === "restore") scope.restoreStarted = true;
  const start = performance.now();
  try {
    return await work();
  } catch (error) {
    // Inner operations (start, wake, etc.) take precedence over outer lookup.
    const diagnostic: FailureDiagnostic = {
      ...safeDiagnostic("sandbox", operation, error),
      restoreStarted: scope.restoreStarted === true,
      elapsedMs: Math.round(performance.now() - start),
      ...(scope.provider ? { provider: scope.provider } : {}),
      ...(scope.sandboxId ? { sandboxId: scope.sandboxId } : {}),
      ...(scope.state ? { previousState: scope.state } : {}),
      ...(scope.recovery ? { recoveryCause: scope.recovery.cause } : {}),
    };
    if (operation === "recover") scope.recovery = diagnostic;
    else if (!scope.failure || scope.failure.operation === "provider")
      scope.failure =
        operation === "provider" || !scope.failure
          ? diagnostic
          : { ...scope.failure, operation };
    throw error;
  }
}

/** The outer callback runs after any retained-workspace transaction rolls back. */
export function observeSandboxStartup(
  factory: ManagedSandboxFactory,
  record: (diagnostic: FailureDiagnostic, recovered: boolean) => Promise<void>,
): ManagedSandboxFactory {
  async function report(diagnostic: FailureDiagnostic, recovered: boolean) {
    // Limit the delay even if the pool is saturated. Reporting must never
    // change the sandbox outcome or hide the original exception.
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        record(diagnostic, recovered),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, 250);
        }),
      ]);
    } catch {
      // The run can still be diagnosed from its terminal state.
    } finally {
      clearTimeout(timer);
    }
  }
  return {
    ...factory,
    async createSandbox(input) {
      const scope: Startup = {};
      try {
        const sandbox = await current.run(scope, () =>
          sandboxOperation("configure", () => factory.createSandbox(input)),
        );
        if (scope.recovery) await report(scope.recovery, true);
        return sandbox;
      } catch (error) {
        if (scope.failure) await report(scope.failure, false);
        throw error;
      }
    },
  };
}
