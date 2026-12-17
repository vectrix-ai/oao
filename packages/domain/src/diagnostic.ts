import type { FailureDiagnostic } from "./index.js";

// Provider messages, even Error.cause and stack headers, can contain secrets.
// Only known machine codes and source locations are diagnostic data.
const codes = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ENOTFOUND",
  "ETIMEDOUT",
  "EAI_AGAIN",
  "UND_ERR_CONNECT_TIMEOUT",
  "TimeoutError",
  "AbortError",
  "RangeError",
  "ReferenceError",
  "TypeError",
  "SyntaxError",
  "APIConnectionError",
  "AuthenticationError",
  "PermissionDeniedError",
  "RegionNotEnabledError",
  "ConflictError",
  "NotFoundError",
  "RateLimitError",
  "AgentOutdatedError",
  "DaytonaError",
  "DaytonaBadRequestError",
  "DaytonaValidationError",
  "DaytonaAuthorizationError",
  "DaytonaSpotEvictedError",
  "DaytonaGoneError",
  "DaytonaUnprocessableEntityError",
  "DaytonaRateLimitError",
  "DaytonaTimeoutError",
  "DaytonaQueueTimeoutError",
  "DaytonaAuthenticationError",
  "DaytonaConnectionTimeoutError",
  "DaytonaConnectionError",
  "DaytonaServiceUnavailableError",
  "DaytonaNotFoundError",
  "DaytonaForbiddenError",
  "DaytonaBadGatewayError",
  "DaytonaConflictError",
  "DaytonaInternalServerError",
  "UNAVAILABLE",
  "RESOURCE_EXHAUSTED",
  "PERMISSION_DENIED",
  "DEADLINE_EXCEEDED",
  "NOT_FOUND",
  "UNAUTHENTICATED",
  "RATE_LIMIT_EXCEEDED",
  "SANDBOX_NOT_FOUND",
  "INSUFFICIENT_RESOURCES",
  "model_preset_unavailable",
  "model_provider_removed",
  "skill_package_unavailable",
  "run_file_storage_unavailable",
  "empty_reply",
  "flue_incarnation_mismatch",
  "backup_missing",
  "timeout",
  "connection_failed",
]);
export function safeDiagnostic(
  stage: string,
  operation: string,
  error: unknown,
): FailureDiagnostic {
  const result: FailureDiagnostic = { stage, operation, cause: "unknown" };
  try {
    if (!error || typeof error !== "object") return result;
    const source = error as Record<string, unknown>;
    if (
      source.source === "DAYTONA_API" ||
      source.source === "DAYTONA_DAEMON" ||
      source.source === "DAYTONA_PROXY"
    )
      result.source = source.source;
    const response = source.response as { status?: unknown } | null;
    const status =
      source.statusCode ??
      source.httpStatus ??
      source.status ??
      response?.status;
    if (
      typeof status === "number" &&
      Number.isInteger(status) &&
      status >= 400 &&
      status <= 599
    )
      result.status = status;
    // Node fetch wraps network failures in a TypeError. Only inspect the
    // nested machine code, never copy the cause or the response body.
    const nested = source.cause as { code?: unknown } | null;
    for (const candidate of [source.code, nested?.code, source.name]) {
      if (typeof candidate === "string" && codes.has(candidate)) {
        result.cause = candidate;
        break;
      }
    }
    if (
      (result.cause === "unknown" || result.cause === "DaytonaError") &&
      result.status
    )
      result.cause = "http_" + result.status;
    if (
      result.cause === "unknown" &&
      typeof source.grpcCode === "number" &&
      Number.isInteger(source.grpcCode) &&
      source.grpcCode >= 1 &&
      source.grpcCode <= 16
    )
      result.cause = "grpc_" + source.grpcCode;
    if (
      (stage === "api" || stage === "runtime-worker") &&
      error instanceof Error &&
      typeof error.message === "string"
    ) {
      const missing =
        /^(DATABASE_URL|APP_ORIGIN|AUTH_PROVIDER|API_KEY_PEPPER|IAP_EXPECTED_AUDIENCE|WORKOS_CALLBACK_URL|WORKOS_API_KEY|WORKOS_CLIENT_ID|WORKOS_COOKIE_PASSWORD|WORKOS_WEBHOOK_SECRET) is required(?: outside local development)?$/u.exec(
          error.message,
        );
      if (missing) result.cause = "missing_" + missing[1];
    }
    if (error instanceof Error && typeof error.stack === "string") {
      const frames = [];
      for (const line of error.stack.slice(0, 16384).split("\n").slice(1)) {
        const match =
          /^\s+at [^\n]*\/((?:packages|apps|@oao)\/[a-z-]+\/(?:src|dist)\/[a-zA-Z0-9_./-]+\.[jt]s):(\d+):(\d+)\)?$/u.exec(
            line,
          );
        if (match?.[1])
          frames.push({
            filename: match[1],
            lineno: Number(match[2]),
            colno: Number(match[3]),
          });
        if (frames.length === 12) break;
      }
      if (frames.length) result.frames = frames.reverse();
    }
  } catch {
    /* Ignore throwing accessors on unknown exceptions. */
  }
  return result;
}
