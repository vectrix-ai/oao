import type { FailureDiagnostic, Observation } from "@oao/domain";
import { safeDiagnostic } from "@oao/domain";
import {
  OBSERVABILITY_LEVELS,
  OBSERVABILITY_TYPES,
  type ObservabilityLevel,
} from "@oao/contracts";
import {
  withTenantTransaction,
  type PgPool,
  type TenantContext,
} from "@oao/db-postgres";
import {
  matchesEventKinds,
  retryDelayMs,
  type WebhookTransport,
} from "@oao/event-webhooks";
import type { ProviderCredentialCipher } from "@oao/provider-credentials";
import { SentryPlugin } from "./sentry.js";

export function credentialContext(tenant: TenantContext) {
  return {
    organizationId: tenant.organizationId,
    providerType: "sentry" as const,
    providerId: tenant.projectId,
  };
}
export function eventLevel(kind: string): ObservabilityLevel {
  if (kind === "runtime.unhandled_exception") return "fatal";
  if (kind === "model.retry_scheduled" || kind === "sandbox.recovery_failed")
    return "warning";
  if (
    kind === "api.internal_error" ||
    kind === "integration.test" ||
    kind.endsWith("failed") ||
    kind.endsWith("timed_out")
  )
    return "error";
  return "info";
}
export function subscribed(
  kind: string,
  level: ObservabilityLevel,
  patterns: string[] | null,
  alias?: string,
) {
  return (
    OBSERVABILITY_LEVELS.indexOf(eventLevel(kind)) >=
      OBSERVABILITY_LEVELS.indexOf(level) &&
    (matchesEventKinds(kind, patterns) ||
      (!!alias && matchesEventKinds(alias, patterns)))
  );
}

export async function enqueueProblem(
  pool: PgPool,
  tenant: TenantContext,
  kind: string,
  diagnostic: FailureDiagnostic,
  runId?: string,
  requestId?: string,
) {
  await withTenantTransaction(pool, tenant, (tx) =>
    tx.query(
      `INSERT INTO oao.observations (organization_id,project_id,connection_id,kind,diagnostic,service,run_id,request_id)
   SELECT organization_id,project_id,id,$3,$4,$5,$6,$7 FROM oao.sentry_connections WHERE organization_id=$1 AND project_id=$2`,
      [
        tenant.organizationId,
        tenant.projectId,
        kind,
        diagnostic,
        kind === "api.internal_error" ? "api" : "runtime-worker",
        runId ?? null,
        requestId ?? null,
      ],
    ),
  ).catch(() => undefined);
}

export async function recordStartup(
  pool: PgPool,
  tenant: TenantContext,
  runId: string,
  failure: FailureDiagnostic,
  recovered: boolean,
) {
  if (recovered)
    return enqueueProblem(
      pool,
      tenant,
      "sandbox.recovery_failed",
      failure,
      runId,
    );
  // Only a private row is touched. Keep this outside retained-workspace rollback.
  await withTenantTransaction(pool, tenant, async (tx) => {
    await tx.query("SET LOCAL lock_timeout='100ms'");
    await tx.query(
      `INSERT INTO oao.run_diagnostics(organization_id,project_id,connection_id,run_id,failure)
   SELECT c.organization_id,c.project_id,c.id,$3,$4 FROM oao.sentry_connections c
   JOIN oao.runs r ON r.organization_id=c.organization_id AND r.project_id=c.project_id AND r.id=$3
   WHERE c.organization_id=$1 AND c.project_id=$2
     AND (r.settled_at IS NULL OR EXISTS (
       SELECT 1 FROM oao.observations q
       WHERE q.organization_id=$1 AND q.project_id=$2 AND q.run_id=r.id AND q.connection_id=c.id
         AND q.kind IN ('run.failed','run.timed_out') AND q.attempts=0
     ))
   ON CONFLICT (organization_id,project_id,run_id) DO UPDATE SET failure=excluded.failure`,
      [tenant.organizationId, tenant.projectId, runId, failure],
    );
  });
}

interface Claim {
  organization_id: TenantContext["organizationId"];
  project_id: TenantContext["projectId"];
  id: string;
  lease: string;
}
interface Work {
  kind: string;
  diagnostic: FailureDiagnostic | null;
  failure: FailureDiagnostic | null;
  service: Observation["service"];
  occurred_at: Date;
  attempts: number;
  environment: string;
  minimum_level: ObservabilityLevel;
  event_types: string[] | null;
  ciphertext: Buffer;
  nonce: Buffer;
  tag: Buffer;
  key_version: number;
  request_id: string | null;
  run_id: string | null;
  thread_id: string | null;
  session_id: string | null;
  agent_version_id: string | null;
  code: string | null;
  last_kind: string | null;
  model_started: boolean;
}
function classify(row: Work) {
  const terminal = [
    "run.failed",
    "run.timed_out",
    "run.completed",
    "run.cancelled",
  ].includes(row.kind);
  const failed = row.kind === "run.failed" || row.kind === "run.timed_out";
  let kind = row.kind;
  let diagnostic = row.diagnostic;
  if (failed && row.failure) {
    kind = "sandbox.failed";
    diagnostic = row.failure;
  } else if (failed) {
    const stage =
      row.code === "empty_reply"
        ? "reply"
        : row.last_kind?.startsWith("model.")
          ? "model"
          : row.last_kind?.startsWith("sandbox.")
            ? "sandbox"
            : row.last_kind
              ? "tool"
              : "dispatch";
    diagnostic = safeDiagnostic(
      stage,
      row.kind === "run.timed_out" ? "timeout" : stage,
      { code: row.code },
    );
  }
  return { kind, diagnostic, terminal };
}

interface Options {
  pool: PgPool;
  cipher: ProviderCredentialCipher;
  release?: string | undefined;
  transport?: WebhookTransport;
  onError?: (error: unknown) => void;
}
async function deliverClaim(options: Options, claim: Claim) {
  const { pool, cipher } = options;
  const tenant = {
    organizationId: claim.organization_id,
    projectId: claim.project_id,
  };
  const ids = [tenant.organizationId, tenant.projectId, claim.id, claim.lease];
  const row = await withTenantTransaction(
    pool,
    tenant,
    async (tx) =>
      (
        await tx.query<Work>(
          `SELECT q.kind,q.service,q.diagnostic,q.attempts,q.occurred_at,q.run_id,
    c.environment,c.minimum_level,c.event_types,c.ciphertext,c.nonce,c.tag,c.key_version,
    r.thread_id,r.session_id,r.agent_version_id,COALESCE(q.request_id,d.request_id) AS request_id,d.failure,
    COALESCE(t.safe_detail->>'code',rd.safe_error->>'code') AS code,
    (EXISTS(SELECT 1 FROM oao.model_invocations m WHERE m.organization_id=$1 AND m.project_id=$2 AND m.run_id=q.run_id)
     OR EXISTS(SELECT 1 FROM oao.product_events e WHERE e.organization_id=$1 AND e.project_id=$2
       AND e.aggregate_type='run' AND e.aggregate_id=q.run_id AND e.event_kind='model.invocation_started')) AS model_started,
    (SELECT event_kind FROM oao.product_events e WHERE e.organization_id=$1 AND e.project_id=$2
     AND e.aggregate_type='run' AND e.aggregate_id=q.run_id AND e.event_kind ~ '^(model|tool_call|mcp|sandbox|harness)[.]'
     ORDER BY e.aggregate_sequence DESC LIMIT 1) AS last_kind
   FROM oao.observations q JOIN oao.sentry_connections c ON c.organization_id=$1 AND c.project_id=$2 AND c.id=q.connection_id
   LEFT JOIN oao.runs r ON r.organization_id=$1 AND r.project_id=$2 AND r.id=q.run_id
   LEFT JOIN oao.run_diagnostics d ON d.organization_id=$1 AND d.project_id=$2 AND d.run_id=q.run_id
   LEFT JOIN oao.timeline_entries t ON t.organization_id=$1 AND t.project_id=$2 AND t.run_id=q.run_id AND t.entry_sequence=1
   LEFT JOIN oao.runtime_dispatches rd ON rd.organization_id=$1 AND rd.project_id=$2 AND rd.run_id=q.run_id
   WHERE q.organization_id=$1 AND q.project_id=$2 AND q.id=$3 AND q.lease=$4 AND q.due_at>clock_timestamp()`,
          ids,
        )
      ).rows[0],
  );
  if (!row) return;
  const { kind, diagnostic, terminal } = classify(row);
  const selected =
    kind === "integration.test" ||
    (OBSERVABILITY_TYPES.some((type) => type === kind) &&
      subscribed(kind, row.minimum_level, row.event_types, row.kind));
  let failure: string | null = null;
  let delay = retryDelayMs(row.attempts - 1);
  if (selected) {
    try {
      const dsn = cipher.decrypt(
        { ...row, keyVersion: row.key_version },
        credentialContext(tenant),
      );
      const plugin = new SentryPlugin(
        dsn,
        row.environment,
        options.release,
        options.transport,
      );
      const response = await plugin.deliver({
        ...tenant,
        id: claim.id,
        type: kind,
        level: eventLevel(kind),
        service: row.service,
        timestamp: row.occurred_at,
        ...(terminal
          ? { outcome: row.kind.slice(4), modelStarted: row.model_started }
          : {}),
        ...(diagnostic ? { diagnostic } : {}),
        ...(row.run_id ? { runId: row.run_id } : {}),
        ...(row.thread_id ? { threadId: row.thread_id } : {}),
        ...(row.session_id ? { sessionId: row.session_id } : {}),
        ...(row.agent_version_id
          ? { agentVersionId: row.agent_version_id }
          : {}),
        ...(row.request_id ? { requestId: row.request_id } : {}),
      });
      if (response.status < 200 || response.status >= 300)
        failure = "http_" + response.status;
      if (response.retryAfterMs)
        delay = Math.min(300000, Math.max(delay, response.retryAfterMs));
    } catch {
      failure = "delivery_failed";
    }
  }
  await withTenantTransaction(pool, tenant, async (tx) => {
    const retry = failure && row.attempts < 8;
    const guard =
      "WHERE organization_id=$1 AND project_id=$2 AND id=$3 AND lease=$4";
    const result = retry
      ? await tx.query(
          "UPDATE oao.observations SET lease=NULL,due_at=clock_timestamp()+$5*interval '1 millisecond' " +
            guard,
          [...ids, delay],
        )
      : await tx.query("DELETE FROM oao.observations " + guard, ids);
    if (!result.rowCount) return;
    if (terminal && !retry)
      await tx.query(
        "DELETE FROM oao.run_diagnostics WHERE organization_id=$1 AND project_id=$2 AND run_id=$3",
        [...ids.slice(0, 2), row.run_id],
      );
    if (selected)
      await tx.query(
        `UPDATE oao.sentry_connections SET last_error=$3,
   last_delivered_at=CASE WHEN $3::text IS NULL THEN clock_timestamp() ELSE last_delivered_at END
   WHERE organization_id=$1 AND project_id=$2 AND key_version=$4`,
        [...ids.slice(0, 2), failure, row.key_version],
      );
  });
}

export async function deliverObservations(options: Options) {
  const claims = await options.pool.query<Claim>(
    "SELECT * FROM oao.claim_observations()",
  );
  const results = await Promise.allSettled(
    claims.rows.map((claim) => deliverClaim(options, claim)),
  );
  const failed = results.find((result) => result.status === "rejected");
  if (failed) throw failed.reason;
  return claims.rows.length;
}
export function startObservations(options: Options) {
  let stopped = false;
  let timer: NodeJS.Timeout;
  let active: Promise<void>;
  function poll() {
    active = deliverObservations(options)
      .catch((error) => {
        options.onError?.(error);
        return 0;
      })
      .then((count) => {
        if (!stopped) timer = setTimeout(poll, count === 8 ? 50 : 1000);
      });
  }
  poll();
  return {
    async stop() {
      stopped = true;
      clearTimeout(timer);
      await active;
    },
  };
}
