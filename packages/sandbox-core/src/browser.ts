import type { SandboxEgressPolicy } from "./index.js";

function isHostAllowed(hostname: string, policy: SandboxEgressPolicy): boolean {
  const normalized = hostname.toLowerCase().replace(/\.$/u, "");
  const loopback =
    normalized === "localhost" ||
    normalized === "127.0.0.1" ||
    normalized === "[::1]" ||
    normalized === "::1";
  if (loopback) return true;
  if (policy.mode === "none") return false;
  if (
    policy.allowedCidrs?.some(
      (cidr) => cidr === `${normalized}/32` || cidr === `${normalized}/128`,
    )
  )
    return true;
  return Boolean(
    policy.allowedDomains?.some((entry) => {
      const allowed = entry.toLowerCase();
      return allowed.startsWith("*.")
        ? normalized.endsWith(allowed.slice(1)) &&
            normalized !== allowed.slice(2)
        : normalized === allowed;
    }),
  );
}

export function validateBrowserUrl(
  value: string,
  policy: SandboxEgressPolicy,
): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new TypeError("Browser URL must be absolute");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:")
    throw new TypeError("Browser URL must use http or https");
  if (url.username || url.password)
    throw new TypeError("Browser URL must not include credentials");
  if (!isHostAllowed(url.hostname, policy))
    throw new Error("Browser URL is outside the sandbox egress allowlist");
  return url;
}
