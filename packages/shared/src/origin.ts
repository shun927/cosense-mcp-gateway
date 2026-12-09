import { parseCsv } from "./auth-types.ts";

export function isLoopbackHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === "localhost" || lower === "127.0.0.1" || lower === "::1" || lower === "[::1]";
}

export function isAllowedHost(request: Request, configuredServerUrl: string): boolean {
  const reqUrl = new URL(request.url);
  const hostHeader = request.headers.get("Host") ?? reqUrl.host;
  const expectedHost = new URL(configuredServerUrl).host.toLowerCase();
  const normalizedHost = hostHeader.toLowerCase();

  if (normalizedHost === expectedHost) return true;
  if (isLoopbackHost(reqUrl.hostname) && isLoopbackHost(hostHeader.split(":")[0] ?? "")) {
    return true;
  }
  return false;
}

export interface OriginCheckResult {
  allowed: boolean;
  origin: string | null;
}

/**
 * Validates the Origin header.
 * - No Origin header (CLI / server-to-server) => allowed, no CORS origin echoed.
 * - Present Origin => must match configured ALLOWED_ORIGINS or loopback (when local).
 */
export function checkOrigin(
  request: Request,
  allowedOriginsCsv: string | undefined,
  configuredServerUrl: string,
): OriginCheckResult {
  const origin = request.headers.get("Origin");
  if (!origin) {
    return { allowed: true, origin: null };
  }
  if (origin === "null") {
    return { allowed: false, origin: null };
  }

  let parsedOrigin: URL;
  try {
    parsedOrigin = new URL(origin);
  } catch {
    return { allowed: false, origin: null };
  }

  const normalizedOrigin = parsedOrigin.origin.toLowerCase();
  const allowedList = parseCsv(allowedOriginsCsv).map((item) => {
    try {
      return new URL(item).origin.toLowerCase();
    } catch {
      return item.toLowerCase();
    }
  });

  if (allowedList.includes(normalizedOrigin)) {
    return { allowed: true, origin: parsedOrigin.origin };
  }

  const reqHost = new URL(request.url).hostname;
  const configuredHost = new URL(configuredServerUrl).hostname;
  if (
    (isLoopbackHost(reqHost) || isLoopbackHost(configuredHost)) &&
    isLoopbackHost(parsedOrigin.hostname)
  ) {
    return { allowed: true, origin: parsedOrigin.origin };
  }

  return { allowed: false, origin: null };
}

export function applyCorsHeaders(headers: Headers, allowedOrigin: string | null): void {
  if (!allowedOrigin) return;
  headers.set("Access-Control-Allow-Origin", allowedOrigin);
  headers.set("Vary", "Origin");
  headers.set("Access-Control-Allow-Methods", "POST, GET, OPTIONS");
  headers.set(
    "Access-Control-Allow-Headers",
    "Authorization, Content-Type, Accept, MCP-Protocol-Version, Mcp-Session-Id",
  );
  headers.set("Access-Control-Expose-Headers", "WWW-Authenticate, MCP-Protocol-Version");
  headers.set("Access-Control-Max-Age", "600");
}
