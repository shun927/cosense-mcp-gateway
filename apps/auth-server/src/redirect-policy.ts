import type {
  AuthRequest,
  ClientRegistrationCallbackOptions,
  ClientRegistrationCallbackResult,
} from "@cloudflare/workers-oauth-provider";
import { normalizeResourceUrl, parseCsv } from "@cosense-mcp/shared";

/**
 * Validates a redirect URI against the configured allowlist patterns.
 *
 * Supported pattern forms:
 * - Exact URL: "https://claude.ai/api/mcp/auth_callback"
 * - Loopback wildcard port: "http://localhost:*" or "http://127.0.0.1:*" (any path on loopback)
 * - Explicit scheme prefix wildcard: "cursor://*" (only when explicitly configured)
 */
export function isRedirectUriAllowed(redirectUri: string, patternsCsv: string | undefined): boolean {
  const patterns = parseCsv(patternsCsv);
  if (patterns.length === 0) return false;

  let parsed: URL;
  try {
    parsed = new URL(redirectUri);
  } catch {
    return false;
  }

  // Never allow userinfo or fragments in redirect URIs (RFC 6749 §3.1.2)
  if (parsed.username || parsed.password || parsed.hash) {
    return false;
  }

  for (const pattern of patterns) {
    if (pattern === "http://localhost:*" || pattern === "http://127.0.0.1:*") {
      const expectedHost = pattern.startsWith("http://localhost:") ? "localhost" : "127.0.0.1";
      if (parsed.protocol === "http:" && parsed.hostname.toLowerCase() === expectedHost) {
        return true;
      }
      continue;
    }

    if (pattern.endsWith("*")) {
      const prefix = pattern.slice(0, -1);
      if (prefix.length > 0 && redirectUri.startsWith(prefix)) {
        return true;
      }
      continue;
    }

    let expected: URL;
    try {
      expected = new URL(pattern);
    } catch {
      continue;
    }

    if (
      parsed.protocol === expected.protocol &&
      parsed.host.toLowerCase() === expected.host.toLowerCase() &&
      parsed.pathname === expected.pathname &&
      parsed.search === expected.search
    ) {
      return true;
    }
  }

  return false;
}

/**
 * Callback for OAuthAuthorizationServer `clientRegistrationCallback`.
 * Rejects DCR registrations containing any redirect_uri outside the allowlist before KV write.
 */
export function validateClientRegistration(
  options: ClientRegistrationCallbackOptions,
  patternsCsv: string | undefined,
): ClientRegistrationCallbackResult | void {
  const rawUris = options.clientMetadata.redirect_uris;
  if (!Array.isArray(rawUris) || rawUris.length === 0) {
    return {
      code: "invalid_redirect_uri",
      description: "redirect_uris must be a non-empty array",
      status: 400,
    };
  }
  if (rawUris.length > 10) {
    return {
      code: "invalid_client_metadata",
      description: "Too many redirect_uris (maximum 10)",
      status: 400,
    };
  }

  for (const uri of rawUris) {
    if (typeof uri !== "string" || !isRedirectUriAllowed(uri, patternsCsv)) {
      return {
        code: "invalid_redirect_uri",
        description: "One or more redirect_uris are not permitted by server policy",
        status: 400,
      };
    }
  }
}

export interface AuthRequestPolicyResult {
  ok: true;
  resource: string;
}

export interface AuthRequestPolicyError {
  ok: false;
  status: number;
  code: string;
  description: string;
}

/**
 * Enforces strict OAuth 2.1 security invariants on parsed authorization requests:
 * 1. Redirect URI must match ALLOWED_REDIRECT_PATTERNS (prevents DCR/CIMD phishing).
 * 2. PKCE S256 is mandatory even for confidential clients.
 * 3. RFC 8707 `resource` must match one of ALLOWED_RESOURCES (exact normalized match).
 */
export function enforceAuthRequestPolicy(
  authRequest: AuthRequest,
  allowedResources: readonly string[],
  allowedRedirectPatternsCsv: string | undefined,
): AuthRequestPolicyResult | AuthRequestPolicyError {
  if (!isRedirectUriAllowed(authRequest.redirectUri, allowedRedirectPatternsCsv)) {
    return {
      ok: false,
      status: 400,
      code: "invalid_redirect_uri",
      description: "redirect_uri is not on the server allowlist",
    };
  }

  if (!authRequest.codeChallenge || authRequest.codeChallengeMethod !== "S256") {
    return {
      ok: false,
      status: 400,
      code: "invalid_request",
      description: "PKCE with code_challenge_method=S256 is required for all clients",
    };
  }

  const normalizedAllowed = new Set(allowedResources.map(normalizeResourceUrl));
  if (!authRequest.resource) {
    return {
      ok: false,
      status: 400,
      code: "invalid_target",
      description: "RFC 8707 resource parameter is required",
    };
  }

  let normalizedRequested: string;
  try {
    normalizedRequested = normalizeResourceUrl(authRequest.resource);
  } catch {
    return {
      ok: false,
      status: 400,
      code: "invalid_target",
      description: "Invalid resource parameter URL",
    };
  }

  if (!normalizedAllowed.has(normalizedRequested)) {
    return {
      ok: false,
      status: 400,
      code: "invalid_target",
      description: "Requested resource is not permitted by this authorization server",
    };
  }

  return { ok: true, resource: normalizedRequested };
}
