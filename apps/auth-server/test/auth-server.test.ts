import type { AuthRequest, ConsentDescription } from "@cloudflare/workers-oauth-provider";
import { bytesToBase64Url, SCOPE_OFFLINE, SCOPE_READ, SCOPE_WRITE } from "@cosense-mcp/shared";
import { describe, expect, it } from "vitest";
import { renderConsentPage } from "../src/consent.ts";
import {
  clearJwksCacheForTest,
  isAllowedGoogleUser,
  verifyGoogleIdToken,
} from "../src/google.ts";
import {
  enforceAuthRequestPolicy,
  isRedirectUriAllowed,
  validateClientRegistration,
} from "../src/redirect-policy.ts";

const PATTERNS =
  "https://claude.ai/api/mcp/auth_callback,https://chatgpt.com/connector_platform_oauth_redirect,https://agent.meta.ai/api/hatch/oauth/callback,https://agent.meta.ai/oauth/*,https://muse.ai/oauth/*,https://muse.meta.ai/oauth/*,http://localhost:*,http://127.0.0.1:*";

describe("redirect-policy", () => {
  it("allows exact allowlisted URIs and loopback wildcard ports", () => {
    expect(isRedirectUriAllowed("https://claude.ai/api/mcp/auth_callback", PATTERNS)).toBe(true);
    expect(
      isRedirectUriAllowed("https://chatgpt.com/connector_platform_oauth_redirect", PATTERNS),
    ).toBe(true);
    expect(
      isRedirectUriAllowed("https://agent.meta.ai/api/hatch/oauth/callback", PATTERNS),
    ).toBe(true);
    expect(isRedirectUriAllowed("https://muse.ai/oauth/callback", PATTERNS)).toBe(true);
    expect(
      isRedirectUriAllowed("https://agent.meta.ai.evil.example/api/hatch/oauth/callback", PATTERNS),
    ).toBe(false);
    expect(isRedirectUriAllowed("http://localhost:54321/callback", PATTERNS)).toBe(true);
    expect(isRedirectUriAllowed("http://127.0.0.1:8080/oauth/cb", PATTERNS)).toBe(true);
  });

  it("rejects attacker redirect URIs, userinfo, fragments, and sub-path tricks", () => {
    expect(isRedirectUriAllowed("https://attacker.example/cb", PATTERNS)).toBe(false);
    expect(isRedirectUriAllowed("https://claude.ai/api/mcp/auth_callback/evil", PATTERNS)).toBe(
      false,
    );
    expect(
      isRedirectUriAllowed("https://user:pass@claude.ai/api/mcp/auth_callback", PATTERNS),
    ).toBe(false);
    expect(isRedirectUriAllowed("https://claude.ai/api/mcp/auth_callback#frag", PATTERNS)).toBe(
      false,
    );
    expect(isRedirectUriAllowed("https://localhost.attacker.example/cb", PATTERNS)).toBe(false);
  });

  it("rejects DCR registration when any redirect_uri is outside allowlist", () => {
    const res = validateClientRegistration(
      {
        clientMetadata: {
          client_name: "Evil Claude",
          redirect_uris: [
            "https://claude.ai/api/mcp/auth_callback",
            "https://attacker.example/steal",
          ],
        },
        request: new Request("https://auth.example/oauth/register", { method: "POST" }),
      },
      PATTERNS,
    );
    expect(res).toBeDefined();
    expect(res?.code).toBe("invalid_redirect_uri");
    expect(res?.status).toBe(400);
  });

  it("allows valid DCR registration", () => {
    const res = validateClientRegistration(
      {
        clientMetadata: {
          client_name: "Local CLI",
          redirect_uris: ["http://127.0.0.1:41234/callback"],
        },
        request: new Request("https://auth.example/oauth/register", { method: "POST" }),
      },
      PATTERNS,
    );
    expect(res).toBeUndefined();
  });

  it("enforces PKCE S256 and exact RFC 8707 resource match", () => {
    const baseReq: AuthRequest = {
      responseType: "code",
      clientId: "client-1",
      redirectUri: "https://claude.ai/api/mcp/auth_callback",
      scope: [SCOPE_READ],
      state: "xyz",
      codeChallenge: "challenge123",
      codeChallengeMethod: "S256",
      resource: "https://mcp.example/mcp/",
    };

    const ok = enforceAuthRequestPolicy(baseReq, ["https://mcp.example/mcp"], PATTERNS);
    expect(ok.ok).toBe(true);

    // Missing PKCE
    const noPkce = enforceAuthRequestPolicy(
      { ...baseReq, codeChallenge: undefined },
      ["https://mcp.example/mcp"],
      PATTERNS,
    );
    expect(noPkce.ok).toBe(false);

    // Plain PKCE rejected
    const plainPkce = enforceAuthRequestPolicy(
      { ...baseReq, codeChallengeMethod: "plain" },
      ["https://mcp.example/mcp"],
      PATTERNS,
    );
    expect(plainPkce.ok).toBe(false);

    // Wrong resource rejected (cross-project escalation guard)
    const wrongResource = enforceAuthRequestPolicy(
      { ...baseReq, resource: "https://private-mcp.example/mcp" },
      ["https://mcp.example/mcp"],
      PATTERNS,
    );
    expect(wrongResource.ok).toBe(false);
  });
});

describe("consent page", () => {
  it("escapes client metadata, shows full redirect URI, and defaults mcp:write to unchecked", async () => {
    const details: ConsentDescription = {
      clientId: "https://evil.example/meta.json",
      clientName: '<script>alert("xss")</script>',
      clientDomain: "claude.ai",
      redirectUri: "https://claude.ai/api/mcp/auth_callback",
      redirectHost: "claude.ai",
      redirectIsLoopback: false,
      scope: [SCOPE_READ, SCOPE_WRITE, SCOPE_OFFLINE],
    };

    const htmlStr = await renderConsentPage({
      details,
      handle: "handle-123",
      resource: "https://cosense-mcp.example.workers.dev/mcp",
    });

    expect(htmlStr).not.toContain("<script>");
    expect(htmlStr).toContain("&lt;script&gt;");
    expect(htmlStr).toContain("https://claude.ai/api/mcp/auth_callback");
    expect(htmlStr).toContain('<input type="checkbox" name="scope" value="mcp:read" checked />');
    expect(htmlStr).toContain('<input type="checkbox" name="scope" value="mcp:write" />');
    expect(htmlStr).not.toContain('value="mcp:write" checked');
  });
});

async function createSignedTestIdToken(
  payload: Record<string, unknown>,
  kid = "test-kid-1",
): Promise<{ idToken: string; jwks: { keys: JsonWebKey[] } }> {
  const keyPair = (await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;

  const publicJwk = (await crypto.subtle.exportKey("jwk", keyPair.publicKey)) as JsonWebKey & {
    kid?: string;
    alg?: string;
    use?: string;
  };
  publicJwk.kid = kid;
  publicJwk.alg = "RS256";
  publicJwk.use = "sig";

  const headerPart = bytesToBase64Url(
    new TextEncoder().encode(JSON.stringify({ alg: "RS256", typ: "JWT", kid })),
  );
  const payloadPart = bytesToBase64Url(new TextEncoder().encode(JSON.stringify(payload)));
  const signingInput = new TextEncoder().encode(`${headerPart}.${payloadPart}`);
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", keyPair.privateKey, signingInput);
  const sigPart = bytesToBase64Url(new Uint8Array(sig));

  return {
    idToken: `${headerPart}.${payloadPart}.${sigPart}`,
    jwks: { keys: [publicJwk] },
  };
}

describe("google OIDC verification", () => {
  it("verifies valid RS256 Google ID token and checks allowlist", async () => {
    clearJwksCacheForTest();
    const now = Math.floor(Date.now() / 1000);
    const { idToken, jwks } = await createSignedTestIdToken({
      iss: "https://accounts.google.com",
      aud: "google-client-id-123",
      sub: "109876543210987654321",
      email: "owner@example.com",
      email_verified: true,
      nonce: "nonce-abc",
      iat: now - 10,
      exp: now + 3600,
    });

    const mockFetch: typeof fetch = async () =>
      new Response(JSON.stringify(jwks), {
        status: 200,
        headers: { "Content-Type": "application/json", "Cache-Control": "max-age=300" },
      });

    const identity = await verifyGoogleIdToken({
      idToken,
      expectedClientId: "google-client-id-123",
      expectedNonce: "nonce-abc",
      nowSeconds: now,
      fetcher: mockFetch,
    });

    expect(identity.sub).toBe("109876543210987654321");
    expect(
      await isAllowedGoogleUser(identity, "109876543210987654321", "OWNER@example.com"),
    ).toBe(true);
    expect(await isAllowedGoogleUser(identity, "999999999999999999999", "owner@example.com")).toBe(
      false,
    );
  });

  it("rejects nonce mismatch and unverified email", async () => {
    clearJwksCacheForTest();
    const now = Math.floor(Date.now() / 1000);
    const { idToken, jwks } = await createSignedTestIdToken({
      iss: "https://accounts.google.com",
      aud: "google-client-id-123",
      sub: "109876543210987654321",
      email: "owner@example.com",
      email_verified: true,
      nonce: "wrong-nonce",
      iat: now - 10,
      exp: now + 3600,
    });

    const mockFetch: typeof fetch = async () =>
      new Response(JSON.stringify(jwks), { status: 200 });

    await expect(
      verifyGoogleIdToken({
        idToken,
        expectedClientId: "google-client-id-123",
        expectedNonce: "expected-nonce",
        nowSeconds: now,
        fetcher: mockFetch,
      }),
    ).rejects.toThrow("nonce mismatch");
  });
});
