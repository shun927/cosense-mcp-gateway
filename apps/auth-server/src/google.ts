import { base64UrlToBytes, sha256Base64Url, timingSafeEqualString } from "@cosense-mcp/shared";

const GOOGLE_AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
const GOOGLE_JWKS_URL = "https://www.googleapis.com/oauth2/v3/certs";
const GOOGLE_ISSUERS = new Set(["https://accounts.google.com", "accounts.google.com"]);

interface GoogleJwk extends JsonWebKey {
  kid?: string;
  alg?: string;
  use?: string;
}

interface JwksCacheEntry {
  keys: GoogleJwk[];
  expiresAt: number;
}

let jwksCache: JwksCacheEntry | null = null;

export interface VerifiedGoogleIdentity {
  sub: string;
  email: string;
  emailVerified: boolean;
}

export async function buildGoogleAuthorizeUrl(params: {
  clientId: string;
  redirectUri: string;
  state: string;
  codeVerifier: string;
  nonce: string;
}): Promise<string> {
  const url = new URL(GOOGLE_AUTH_URL);
  url.searchParams.set("client_id", params.clientId);
  url.searchParams.set("redirect_uri", params.redirectUri);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", "openid email profile");
  url.searchParams.set("state", params.state);
  url.searchParams.set("nonce", params.nonce);
  url.searchParams.set("code_challenge", await sha256Base64Url(params.codeVerifier));
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("prompt", "select_account");
  return url.toString();
}

export async function exchangeGoogleCodeForIdToken(params: {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  code: string;
  codeVerifier: string;
  fetcher?: typeof fetch;
}): Promise<string> {
  const fetchFn = params.fetcher ?? ((input, init) => globalThis.fetch(input, init));
  const body = new URLSearchParams({
    client_id: params.clientId,
    client_secret: params.clientSecret,
    redirect_uri: params.redirectUri,
    grant_type: "authorization_code",
    code: params.code,
    code_verifier: params.codeVerifier,
  });

  const res = await fetchFn(GOOGLE_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body: body.toString(),
    signal: AbortSignal.timeout(10_000),
    redirect: "manual",
  });

  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    throw new Error(`Google token exchange failed with HTTP ${res.status}`);
  }

  const json = (await res.json()) as { id_token?: unknown };
  if (typeof json.id_token !== "string" || json.id_token.length === 0) {
    throw new Error("Google token response did not include an id_token");
  }
  return json.id_token;
}

async function fetchGoogleJwks(
  forceRefresh: boolean,
  fetcher: typeof fetch,
): Promise<GoogleJwk[]> {
  const now = Date.now();
  if (!forceRefresh && jwksCache && jwksCache.expiresAt > now) {
    return jwksCache.keys;
  }

  const res = await fetcher(GOOGLE_JWKS_URL, {
    method: "GET",
    headers: { Accept: "application/json" },
    signal: AbortSignal.timeout(10_000),
    redirect: "manual",
  });
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    throw new Error(`Failed to fetch Google JWKS (HTTP ${res.status})`);
  }

  const data = (await res.json()) as { keys?: GoogleJwk[] };
  if (!Array.isArray(data.keys) || data.keys.length === 0) {
    throw new Error("Google JWKS response had no keys");
  }

  const cacheControl = res.headers.get("Cache-Control") ?? "";
  const maxAgeMatch = cacheControl.match(/max-age=(\d+)/i);
  const ttlSeconds = maxAgeMatch ? Math.min(Number(maxAgeMatch[1]), 3600) : 300;
  jwksCache = {
    keys: data.keys,
    expiresAt: now + Math.max(ttlSeconds, 60) * 1000,
  };
  return data.keys;
}

export function clearJwksCacheForTest(): void {
  jwksCache = null;
}

function decodeJwtPart<T>(part: string): T {
  const bytes = base64UrlToBytes(part);
  return JSON.parse(
    new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes),
  ) as T;
}

/**
 * Verifies a Google OIDC ID token using RS256 JWKS signature verification and strict claim checks.
 */
export async function verifyGoogleIdToken(params: {
  idToken: string;
  expectedClientId: string;
  expectedNonce: string;
  nowSeconds?: number;
  fetcher?: typeof fetch;
}): Promise<VerifiedGoogleIdentity> {
  const fetcher = params.fetcher ?? ((input, init) => globalThis.fetch(input, init));
  const parts = params.idToken.split(".");
  if (parts.length !== 3) {
    throw new Error("Malformed ID token");
  }
  const [headerPart, payloadPart, signaturePart] = parts as [string, string, string];

  const header = decodeJwtPart<{ alg?: string; kid?: string; typ?: string }>(headerPart);
  if (header.alg !== "RS256" || typeof header.kid !== "string" || header.kid.length === 0) {
    throw new Error("Unsupported ID token algorithm or missing kid");
  }

  let keys = await fetchGoogleJwks(false, fetcher);
  let jwk = keys.find((k) => k.kid === header.kid);
  if (!jwk) {
    keys = await fetchGoogleJwks(true, fetcher);
    jwk = keys.find((k) => k.kid === header.kid);
  }
  if (!jwk) {
    throw new Error("No matching Google JWK found for token kid");
  }

  const cryptoKey = await crypto.subtle.importKey(
    "jwk",
    jwk,
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["verify"],
  );

  const signingInput = new TextEncoder().encode(`${headerPart}.${payloadPart}`);
  const signatureBytes = base64UrlToBytes(signaturePart);
  const validSig = await crypto.subtle.verify(
    "RSASSA-PKCS1-v1_5",
    cryptoKey,
    signatureBytes,
    signingInput,
  );
  if (!validSig) {
    throw new Error("Invalid Google ID token signature");
  }

  const payload = decodeJwtPart<Record<string, unknown>>(payloadPart);
  const now = params.nowSeconds ?? Math.floor(Date.now() / 1000);
  const skew = 60;

  if (typeof payload.iss !== "string" || !GOOGLE_ISSUERS.has(payload.iss)) {
    throw new Error("Invalid Google ID token issuer");
  }
  if (payload.aud !== params.expectedClientId) {
    throw new Error("Google ID token audience mismatch");
  }
  if (typeof payload.exp !== "number" || payload.exp <= now - skew) {
    throw new Error("Google ID token is expired");
  }
  if (typeof payload.iat === "number" && payload.iat > now + skew) {
    throw new Error("Google ID token iat is in the future");
  }
  if (payload.nonce !== params.expectedNonce) {
    throw new Error("Google ID token nonce mismatch");
  }
  if (payload.email_verified !== true) {
    throw new Error("Google account email is not verified");
  }
  if (typeof payload.sub !== "string" || payload.sub.length === 0 || payload.sub.includes(":")) {
    throw new Error("Invalid Google sub claim");
  }
  if (typeof payload.email !== "string" || payload.email.length === 0) {
    throw new Error("Missing Google email claim");
  }

  return {
    sub: payload.sub,
    email: payload.email,
    emailVerified: true,
  };
}

export async function isAllowedGoogleUser(
  identity: VerifiedGoogleIdentity,
  allowedSub: string | undefined,
  allowedEmail: string | undefined,
): Promise<boolean> {
  if (!identity.emailVerified) return false;
  if (!allowedSub || !allowedEmail) return false;

  const [subMatches, emailMatches] = await Promise.all([
    timingSafeEqualString(identity.sub, allowedSub.trim()),
    timingSafeEqualString(identity.email.toLowerCase(), allowedEmail.trim().toLowerCase()),
  ]);
  return subMatches && emailMatches;
}
