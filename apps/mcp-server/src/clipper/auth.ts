import {
  CLIPPER_TOKEN_MIN_LENGTH,
  hmacSha256Base64Url,
  isLoopbackHost,
  timingSafeEqualString,
} from "@cosense-mcp/shared";

export const CLIPPER_SESSION_TTL_SECONDS = 30 * 24 * 60 * 60; // 30 days
export const CLIPPER_CSRF_HEADER = "X-Requested-With";
export const CLIPPER_CSRF_VALUE = "cosense-clipper";

interface OptionalClipperEnv {
  CLIPPER_TOKEN?: string;
}

export type ClipperAuthResult =
  | { ok: true; method: "bearer" | "cookie" }
  | { ok: false; status: 401 | 503; error: "unauthorized" | "clipper_not_configured" };

export function getConfiguredClipperToken(env: Env): string | null {
  const raw = (env as unknown as OptionalClipperEnv).CLIPPER_TOKEN?.trim();
  if (!raw || raw.length < CLIPPER_TOKEN_MIN_LENGTH) {
    return null;
  }
  return raw;
}

function isSecureRequest(request: Request): boolean {
  return new URL(request.url).protocol === "https:";
}

export function getClipperCookieName(request: Request): string {
  return isSecureRequest(request) ? "__Host-clipper_session" : "clipper_session";
}

function parseCookieHeader(header: string | null): Map<string, string> {
  const cookies = new Map<string, string>();
  if (!header) return cookies;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const name = part.slice(0, eq).trim();
    const val = part.slice(eq + 1).trim();
    if (name) {
      cookies.set(name, val);
    }
  }
  return cookies;
}

export async function signClipperSession(
  clipperToken: string,
  expSec: number,
): Promise<string> {
  const sig = await hmacSha256Base64Url(clipperToken, `cosense-clipper-session:v1:${expSec}`);
  return `${expSec}.${sig}`;
}

export async function verifyClipperSessionToken(
  sessionValue: string,
  clipperToken: string,
  nowSec = Math.floor(Date.now() / 1000),
): Promise<boolean> {
  const dot = sessionValue.indexOf(".");
  if (dot <= 0) return false;
  const expStr = sessionValue.slice(0, dot);
  const providedSig = sessionValue.slice(dot + 1);
  if (!/^\d{10,12}$/.test(expStr) || providedSig.length < 32) {
    return false;
  }
  const expSec = Number(expStr);
  if (!Number.isSafeInteger(expSec) || expSec <= nowSec) {
    return false;
  }
  if (expSec > nowSec + CLIPPER_SESSION_TTL_SECONDS + 300) {
    return false;
  }
  const expectedSig = await hmacSha256Base64Url(
    clipperToken,
    `cosense-clipper-session:v1:${expSec}`,
  );
  return timingSafeEqualString(providedSig, expectedSig);
}

export async function createClipperSessionCookie(
  request: Request,
  clipperToken: string,
  nowSec = Math.floor(Date.now() / 1000),
): Promise<string> {
  const expSec = nowSec + CLIPPER_SESSION_TTL_SECONDS;
  const value = await signClipperSession(clipperToken, expSec);
  const name = getClipperCookieName(request);
  const attrs = [
    `${name}=${value}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${CLIPPER_SESSION_TTL_SECONDS}`,
  ];
  if (isSecureRequest(request)) {
    attrs.push("Secure");
  }
  return attrs.join("; ");
}

export function clearClipperSessionCookie(request: Request): string {
  const name = getClipperCookieName(request);
  const attrs = [`${name}=`, "Path=/", "HttpOnly", "SameSite=Lax", "Max-Age=0"];
  if (isSecureRequest(request)) {
    attrs.push("Secure");
  }
  return attrs.join("; ");
}

export async function verifyClipperRequest(
  request: Request,
  env: Env,
  nowSec = Math.floor(Date.now() / 1000),
): Promise<ClipperAuthResult> {
  const expected = getConfiguredClipperToken(env);
  if (!expected) {
    return { ok: false, status: 503, error: "clipper_not_configured" };
  }

  const authHeader = request.headers.get("Authorization");
  if (authHeader !== null) {
    if (!authHeader.startsWith("Bearer ")) {
      return { ok: false, status: 401, error: "unauthorized" };
    }
    const provided = authHeader.slice("Bearer ".length).trim();
    const ok = await timingSafeEqualString(provided, expected);
    return ok
      ? { ok: true, method: "bearer" }
      : { ok: false, status: 401, error: "unauthorized" };
  }

  const cookies = parseCookieHeader(request.headers.get("Cookie"));
  const sessionVal =
    cookies.get(getClipperCookieName(request)) ??
    cookies.get("__Host-clipper_session") ??
    cookies.get("clipper_session");
  if (sessionVal && (await verifyClipperSessionToken(sessionVal, expected, nowSec))) {
    return { ok: true, method: "cookie" };
  }

  return { ok: false, status: 401, error: "unauthorized" };
}

/**
 * Origin check dedicated to /clip and /clip/api/* routes.
 * Allows requests with no Origin header (top-level navigation, iOS Shortcuts, CLI)
 * and same-origin requests from the /clip web UI, while rejecting cross-origin requests.
 */
export function isAllowedClipperOrigin(
  request: Request,
  configuredServerUrl: string,
): boolean {
  const origin = request.headers.get("Origin");
  if (!origin) return true;
  if (origin === "null") return false;

  let parsedOrigin: URL;
  try {
    parsedOrigin = new URL(origin);
  } catch {
    return false;
  }

  const serverOrigin = new URL(configuredServerUrl).origin.toLowerCase();
  if (parsedOrigin.origin.toLowerCase() === serverOrigin) {
    return true;
  }

  const reqHost = new URL(request.url).hostname;
  const configuredHost = new URL(configuredServerUrl).hostname;
  if (
    (isLoopbackHost(reqHost) || isLoopbackHost(configuredHost)) &&
    isLoopbackHost(parsedOrigin.hostname)
  ) {
    return true;
  }

  return false;
}
