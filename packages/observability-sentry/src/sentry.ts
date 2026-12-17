import { randomUUID } from "node:crypto";
import manifest from "../package.json" with { type: "json" };
import {
  safeDiagnostic,
  type Observation,
  type ObservabilityPlugin,
} from "@oao/domain";
import {
  createWebhookTransport,
  validateWebhookEndpoint,
  type WebhookTransport,
} from "@oao/event-webhooks";

export function parseDsn(value: string) {
  const url = new URL(value);
  const match = /^(.*)\/([0-9]+)$/u.exec(url.pathname);
  if (
    !match ||
    url.search ||
    url.hash ||
    url.password ||
    !/^[a-zA-Z0-9_-]{8,128}$/u.test(url.username)
  )
    throw new TypeError("Invalid Sentry DSN");
  const key = url.username;
  url.username = "";
  url.pathname = match[1] + "/api/" + match[2] + "/envelope/";
  return { url: validateWebhookEndpoint(url.href).href, key };
}

// Construct from scalar fields only. Never serialize exception objects or payloads.
export function sentryBody(
  event: Observation,
  environment: string,
  release?: string,
) {
  const id = event.id.replaceAll("-", "");
  const d = event.diagnostic;
  const tags: Record<string, string> = {
    "oao.type": event.type,
    service: event.service,
  };
  for (const [key, value] of Object.entries({
    organization_id: event.organizationId,
    project_id: event.projectId,
    run_id: event.runId,
    thread_id: event.threadId,
    session_id: event.sessionId,
    agent_version_id: event.agentVersionId,
    request_id: event.requestId,
    sandbox_id: d?.sandboxId,
  }))
    if (value && /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/iu.test(value))
      tags[key] = value;
  if (event.outcome) tags.outcome = event.outcome;
  if (d) {
    tags.stage = d.stage;
    tags.operation = d.operation;
    tags.cause = d.cause;
    if (d.provider) tags.provider = d.provider;
  }
  const timestamp = event.timestamp.getTime() / 1000;
  const title = d
    ? [d.provider ?? d.stage, d.operation, d.cause].join(" · ")
    : event.type;
  const issue = event.level === "error" || event.level === "fatal";
  const header = issue ? { event_id: id } : {};
  const item = issue
    ? { type: "event" }
    : {
        type: "log",
        item_count: 1,
        content_type: "application/vnd.sentry.items.log+json",
      };
  const details = {
    operation_ms: d?.elapsedMs,
    previous_state: d?.previousState,
    status: d?.status,
    provider_source: d?.source,
    restore_started: d?.restoreStarted,
    recovery_cause: d?.recoveryCause,
    model_started: event.modelStarted,
  };
  if (!issue) {
    for (const [key, value] of Object.entries(details))
      if (value !== undefined) tags["oao." + key] = String(value);
  }
  const payload = issue
    ? {
        event_id: id,
        platform: "node",
        timestamp,
        environment,
        release,
        tags,
        level: event.level,
        fingerprint: [
          "oao",
          event.type,
          d?.provider ?? event.service,
          d?.operation ?? event.type,
          d?.cause === "unknown"
            ? (d.frames?.at(-1)?.filename ?? "unknown")
            : (d?.cause ?? event.type),
        ],
        exception: {
          values: [
            {
              type: event.type,
              value: title,
              ...(d?.frames?.length
                ? {
                    stacktrace: {
                      frames: d.frames.map(({ filename, lineno, colno }) => ({
                        filename,
                        lineno,
                        colno,
                        in_app: true,
                      })),
                    },
                  }
                : {}),
            },
          ],
        },
        contexts: { oao: details },
      }
    : {
        items: [
          {
            timestamp,
            trace_id: id,
            level: event.level === "warning" ? "warn" : event.level,
            severity_number:
              event.level === "debug" ? 5 : event.level === "info" ? 9 : 13,
            body: title,
            attributes: Object.fromEntries(
              Object.entries({
                ...tags,
                "sentry.environment": environment,
                ...(release ? { "sentry.release": release } : {}),
              }).map(([key, value]) => [key, { type: "string", value }]),
            ),
          },
        ],
      };
  return (
    [header, item, payload].map((part) => JSON.stringify(part)).join("\n") +
    "\n"
  );
}

export class SentryPlugin implements ObservabilityPlugin {
  private readonly endpoint;
  constructor(
    dsn: string,
    private readonly environment: string,
    private readonly release?: string,
    private readonly transport: WebhookTransport = createWebhookTransport({
      timeoutMs: 5000,
    }),
  ) {
    this.endpoint = parseDsn(dsn);
  }
  deliver(event: Observation) {
    return this.transport({
      url: this.endpoint.url,
      headers: {
        "content-type": "application/x-sentry-envelope",
        "x-sentry-auth":
          "Sentry sentry_version=7, sentry_key=" + this.endpoint.key,
      },
      body: sentryBody(event, this.environment, this.release),
    });
  }
}

export function releaseName(env: NodeJS.ProcessEnv) {
  const value = env.OAO_RELEASE;
  return value && /^[\w.@+-]{1,160}$/u.test(value)
    ? value
    : "oao@" + manifest.version;
}

// Only the operator's destination can receive failures with no project scope.
export function operatorReporter(
  service: Observation["service"],
  env: NodeJS.ProcessEnv,
  transport?: WebhookTransport,
) {
  let plugin: SentryPlugin | undefined;
  if (env.OAO_OPERATOR_SENTRY_DSN) {
    try {
      plugin = new SentryPlugin(
        env.OAO_OPERATOR_SENTRY_DSN,
        env.OAO_ENVIRONMENT || "production",
        releaseName(env),
        transport,
      );
    } catch {
      console.warn(
        "Invalid operator Sentry configuration. Reporting disabled.",
      );
    }
  }
  const pending = new Set<Promise<void>>();
  const last = new Map<string, number>();
  const report = (operation: string, error: unknown, fatal = false) => {
    if (!plugin) return;
    const diagnostic = safeDiagnostic(service, operation, error);
    if (fatal) {
      // An uncaughtException listener replaces Node's default stderr report.
      // Keep local source locations, but never dump the exception or its cause.
      console.error(JSON.stringify({ level: "fatal", ...diagnostic }));
    }
    if (pending.size >= 16) return;
    const key = operation + ":" + diagnostic.cause;
    if (!fatal && Date.now() - (last.get(key) ?? 0) < 60000) return;
    last.set(key, Date.now());
    const task = plugin
      .deliver({
        id: randomUUID(),
        service,
        type: fatal
          ? "runtime.unhandled_exception"
          : service === "api" && operation === "request"
            ? "api.internal_error"
            : "runtime.job_failed",
        level: fatal ? "fatal" : "error",
        timestamp: new Date(),
        diagnostic,
      })
      .then(
        () => undefined,
        () => undefined,
      )
      .finally(() => pending.delete(task));
    pending.add(task);
  };
  async function flush() {
    if (!pending.size) return;
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      Promise.allSettled([...pending]),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, 1500);
      }),
    ]);
    clearTimeout(timer);
  }
  function install() {
    if (!plugin) return;
    process.once("uncaughtException", (error, origin) => {
      report(origin, error, true);
      void flush().finally(() => process.exit(1));
    });
  }
  return { report, flush, install };
}
