import {
  AuthorizationError,
  OAuthAuthorizationServer,
  type ValidatedAccessToken,
} from "@cloudflare/workers-oauth-provider";
import {
  ADMIN_TOKEN_MIN_LENGTH,
  logError,
  logInfo,
  logWarn,
  normalizeResourceUrl,
  parseCsv,
  randomBase64Url,
  SCOPE_READ,
  SUPPORTED_SCOPES,
  timingSafeEqualString,
  type OAuthUserProps,
} from "@cosense-mcp/shared";
import { WorkerEntrypoint } from "cloudflare:workers";
import { renderConsentPage, renderErrorPage } from "./consent.ts";
import {
  buildGoogleAuthorizeUrl,
  exchangeGoogleCodeForIdToken,
  isAllowedGoogleUser,
  verifyGoogleIdToken,
} from "./google.ts";
import {
  enforceAuthRequestPolicy,
  isRedirectUriAllowed,
  validateClientRegistration,
} from "./redirect-policy.ts";

interface UpstreamStateData {
  verifier: string;
  nonce: string;
}

const serverCache = new Map<string, OAuthAuthorizationServer<Env>>();

function getAllowedResources(env: Env): string[] {
  const resources = parseCsv(env.ALLOWED_RESOURCES).map(normalizeResourceUrl);
  if (resources.length === 0) {
    throw new Error("ALLOWED_RESOURCES must contain at least one resource URL");
  }
  return resources;
}

function getAuthorizationServer(env: Env): OAuthAuthorizationServer<Env> {
  const resources = getAllowedResources(env);
  const dcrEnabled = env.DCR_ENABLED === "true";
  const ttl = Number(env.REFRESH_TOKEN_TTL_SECONDS || 2_592_000);
  const cacheKey = `${env.ISSUER}|${resources.join(",")}|${dcrEnabled}|${ttl}|${env.ALLOWED_REDIRECT_PATTERNS ?? ""}`;

  const existing = serverCache.get(cacheKey);
  if (existing) return existing;

  const instance = new OAuthAuthorizationServer<Env>({
    issuer: env.ISSUER,
    resources,
    scopesSupported: [...SUPPORTED_SCOPES],
    clientIdMetadataDocumentEnabled: true,
    // Disable KV fallback caching of CIMD documents to conserve Free-tier KV write budget
    clientIdMetadataDocumentFallback: false,
    clientRegistrationEndpoint: dcrEnabled ? "/oauth/register" : undefined,
    clientRegistrationTTL: 30 * 24 * 60 * 60,
    refreshTokenTTL: Number.isFinite(ttl) && ttl >= 60 ? Math.floor(ttl) : 2_592_000,
    clientRegistrationCallback: (opts) =>
      validateClientRegistration(opts, env.ALLOWED_REDIRECT_PATTERNS),
    onError: (err) => {
      logWarn("oauth_as_error", {
        code: err.code,
        status: err.status,
        category: err.internal.category,
        reason: err.internal.reason,
      });
    },
  });

  serverCache.set(cacheKey, instance);
  return instance;
}

function getClientIp(request: Request): string {
  return request.headers.get("CF-Connecting-IP") ?? "unknown";
}

async function checkRateLimit(
  limiter: RateLimit | undefined,
  key: string,
): Promise<Response | null> {
  if (!limiter) return null;
  const { success } = await limiter.limit({ key });
  if (!success) {
    return new Response(
      JSON.stringify({ error: "too_many_requests", error_description: "Rate limit exceeded" }),
      {
        status: 429,
        headers: {
          "Content-Type": "application/json",
          "Retry-After": "60",
        },
      },
    );
  }
  return null;
}

async function verifyAdminBearer(request: Request, env: Env): Promise<Response | null> {
  const expected = env.AUTH_ADMIN_TOKEN;
  if (!expected || expected.length < ADMIN_TOKEN_MIN_LENGTH) {
    return new Response(JSON.stringify({ error: "admin_not_configured" }), {
      status: 503,
      headers: { "Content-Type": "application/json" },
    });
  }
  const auth = request.headers.get("Authorization") ?? "";
  if (!auth.startsWith("Bearer ")) {
    return new Response(JSON.stringify({ error: "unauthorized" }), {
      status: 401,
      headers: { "Content-Type": "application/json" },
    });
  }
  const token = auth.slice("Bearer ".length).trim();
  const ok = await timingSafeEqualString(token, expected);
  if (!ok) {
    return new Response(JSON.stringify({ error: "unauthorized" }), {
      status: 401,
      headers: { "Content-Type": "application/json" },
    });
  }
  return null;
}

async function handleAuthorize(
  request: Request,
  env: Env,
  as: OAuthAuthorizationServer<Env>,
): Promise<Response> {
  const limited = await checkRateLimit(env.AUTHORIZE_LIMITER, `auth:${getClientIp(request)}`);
  if (limited) return limited;

  const oauth = as.getOAuthApi(env);
  const allowedResources = getAllowedResources(env);

  if (request.method === "GET") {
    const authRequest = await oauth.parseAuthRequest(request);
    const policy = enforceAuthRequestPolicy(
      authRequest,
      allowedResources,
      env.ALLOWED_REDIRECT_PATTERNS,
    );
    if (!policy.ok) {
      logWarn("authorize_policy_rejected", {
        code: policy.code,
        reason: policy.description,
      });
      return new Response(await renderErrorPage("認可エラー", policy.description), {
        status: policy.status,
        headers: { "Content-Type": "text/html; charset=utf-8" },
      });
    }

    const details = await oauth.describeConsent(authRequest);
    const consent = await oauth.beginConsent(authRequest);
    consent.headers.set("Content-Type", "text/html; charset=utf-8");
    return new Response(
      await renderConsentPage({
        details,
        handle: consent.handle,
        resource: policy.resource,
      }),
      { headers: consent.headers },
    );
  }

  if (request.method === "POST") {
    const form = await request.formData();
    const handle = String(form.get("handle") ?? "");
    const decision = String(form.get("decision") ?? "");

    if (!handle) {
      return new Response(await renderErrorPage("不正なリクエスト", "同意ハンドルが欠落しています。"), {
        status: 400,
        headers: { "Content-Type": "text/html; charset=utf-8" },
      });
    }

    if (decision !== "approve") {
      const denied = await oauth.denyConsent(request, handle);
      return new Response(null, { status: 302, headers: denied.headers });
    }

    const requestedScopes = form
      .getAll("scope")
      .map(String)
      .filter((s) => (SUPPORTED_SCOPES as readonly string[]).includes(s));

    if (!requestedScopes.includes(SCOPE_READ)) {
      requestedScopes.unshift(SCOPE_READ);
    }

    const approved = await oauth.approveConsent(request, handle, {
      scope: Array.from(new Set(requestedScopes)),
    });

    // Re-check policy on stored request before initiating Google OIDC
    const policy = enforceAuthRequestPolicy(
      approved.request,
      allowedResources,
      env.ALLOWED_REDIRECT_PATTERNS,
    );
    if (!policy.ok) {
      return new Response(await renderErrorPage("認可エラー", policy.description), {
        status: policy.status,
        headers: { "Content-Type": "text/html; charset=utf-8" },
      });
    }

    const verifier = randomBase64Url(48);
    const nonce = randomBase64Url(24);
    const upstream = await oauth.beginUpstream(approved.request, {
      data: { verifier, nonce } satisfies UpstreamStateData,
      headers: approved.headers,
    });

    const callbackUrl = new URL("/callback", env.ISSUER).toString();
    const googleUrl = await buildGoogleAuthorizeUrl({
      clientId: env.GOOGLE_CLIENT_ID,
      redirectUri: callbackUrl,
      state: upstream.state,
      codeVerifier: verifier,
      nonce,
    });

    upstream.headers.set("Location", googleUrl);
    return new Response(null, { status: 302, headers: upstream.headers });
  }

  return new Response("Method Not Allowed", {
    status: 405,
    headers: { Allow: "GET, POST" },
  });
}

async function handleCallback(
  request: Request,
  env: Env,
  as: OAuthAuthorizationServer<Env>,
): Promise<Response> {
  const oauth = as.getOAuthApi(env);
  const url = new URL(request.url);
  const upstreamError = url.searchParams.get("error");
  if (upstreamError) {
    return new Response(
      await renderErrorPage("Google 認証キャンセル", "Google 認証がキャンセルされました。"),
      {
        status: 400,
        headers: { "Content-Type": "text/html; charset=utf-8" },
      },
    );
  }

  const resumed = await oauth.finishUpstream<UpstreamStateData>(request);
  const code = url.searchParams.get("code");
  if (!code) {
    return new Response(
      await renderErrorPage("認証エラー", "Google から認可コードが返されませんでした。"),
      {
        status: 400,
        headers: { "Content-Type": "text/html; charset=utf-8" },
      },
    );
  }

  // Re-verify redirect_uri allowlist before issuing code
  if (!isRedirectUriAllowed(resumed.request.redirectUri, env.ALLOWED_REDIRECT_PATTERNS)) {
    return new Response(
      await renderErrorPage("拒否されました", "許可されていないリダイレクト先です。"),
      {
        status: 403,
        headers: { "Content-Type": "text/html; charset=utf-8" },
      },
    );
  }

  const callbackUrl = new URL("/callback", env.ISSUER).toString();
  const idToken = await exchangeGoogleCodeForIdToken({
    clientId: env.GOOGLE_CLIENT_ID,
    clientSecret: env.GOOGLE_CLIENT_SECRET,
    redirectUri: callbackUrl,
    code,
    codeVerifier: resumed.data.verifier,
  });

  const identity = await verifyGoogleIdToken({
    idToken,
    expectedClientId: env.GOOGLE_CLIENT_ID,
    expectedNonce: resumed.data.nonce,
  });

  const allowed = await isAllowedGoogleUser(
    identity,
    env.ALLOWED_GOOGLE_SUB,
    env.ALLOWED_GOOGLE_EMAIL,
  );
  if (!allowed) {
    logWarn("google_user_denied", {
      reason: "allowlist_mismatch",
      emailDomain: identity.email.split("@")[1] ?? "unknown",
    });
    return new Response(
      await renderErrorPage(
        "アクセス拒否 (403)",
        "このアカウントはこの Cosense MCP Gateway の利用を許可されていません。",
      ),
      {
        status: 403,
        headers: { "Content-Type": "text/html; charset=utf-8" },
      },
    );
  }

  const props: OAuthUserProps = {
    userId: identity.sub,
    email: identity.email,
    authMethod: "oauth",
  };

  const { redirectTo } = await oauth.completeAuthorization({
    request: resumed.request,
    userId: identity.sub,
    metadata: {
      email: identity.email,
      approvedAt: Date.now(),
      redirectHost: new URL(resumed.request.redirectUri).host,
    },
    scope: resumed.request.scope,
    props,
  });

  logInfo("oauth_authorization_completed", {
    clientId: resumed.request.clientId,
    scopes: resumed.request.scope,
    resource: resumed.request.resource,
  });

  resumed.headers.set("Location", redirectTo);
  return new Response(null, { status: 302, headers: resumed.headers });
}

async function handleAdminGrants(
  request: Request,
  env: Env,
  as: OAuthAuthorizationServer<Env>,
): Promise<Response> {
  const limited = await checkRateLimit(env.ADMIN_LIMITER, `admin:${getClientIp(request)}`);
  if (limited) return limited;

  const authError = await verifyAdminBearer(request, env);
  if (authError) return authError;

  const oauth = as.getOAuthApi(env);
  const url = new URL(request.url);
  const userId = env.ALLOWED_GOOGLE_SUB?.trim();
  if (!userId) {
    return new Response(JSON.stringify({ error: "allowed_user_not_configured" }), {
      status: 503,
      headers: { "Content-Type": "application/json" },
    });
  }

  if (request.method === "GET" && url.pathname === "/admin/grants") {
    const cursor = url.searchParams.get("cursor") ?? undefined;
    const list = await oauth.listUserGrants(userId, { limit: 100, cursor });
    return new Response(JSON.stringify(list), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }

  if (request.method === "DELETE" && url.pathname.startsWith("/admin/grants/")) {
    const grantId = decodeURIComponent(url.pathname.slice("/admin/grants/".length));
    if (!grantId) {
      return new Response(JSON.stringify({ error: "missing_grant_id" }), {
        status: 400,
        headers: { "Content-Type": "application/json" },
      });
    }
    await oauth.revokeGrant(grantId, userId);
    logInfo("oauth_grant_revoked", { grantId });
    return new Response(JSON.stringify({ revoked: true, grantId }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }

  return new Response("Method Not Allowed", { status: 405 });
}

export default class AuthServer extends WorkerEntrypoint<Env> {
  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    if (request.method === "GET" && url.pathname === "/health") {
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }

    const as = getAuthorizationServer(this.env);

    if (url.pathname === "/admin/grants" || url.pathname.startsWith("/admin/grants/")) {
      return handleAdminGrants(request, this.env, as);
    }

    if (url.pathname === "/oauth/register") {
      const limited = await checkRateLimit(
        this.env.REGISTER_LIMITER,
        `reg:${getClientIp(request)}`,
      );
      if (limited) return limited;
    }

    try {
      if (url.pathname === "/authorize") {
        return await handleAuthorize(request, this.env, as);
      }
      if (url.pathname === "/callback") {
        return await handleCallback(request, this.env, as);
      }
    } catch (error) {
      if (error instanceof AuthorizationError) {
        logWarn("oauth_authorization_error", {
          code: error.code,
          description: error.description,
        });
        if (error.redirectTo) {
          return Response.redirect(error.redirectTo, 302);
        }
        return new Response(await renderErrorPage("認可エラー", error.description), {
          status: 400,
          headers: { "Content-Type": "text/html; charset=utf-8" },
        });
      }
      logError("auth_server_unhandled_error", {
        pathname: url.pathname,
        message: error instanceof Error ? error.message : String(error),
      });
      return new Response(
        await renderErrorPage("認証エラー", "認証処理中にエラーが発生しました。"),
        {
          status: 500,
          headers: { "Content-Type": "text/html; charset=utf-8" },
        },
      );
    }

    return as.fetch(request, this.env, this.ctx);
  }

  async validateToken(
    resource: string,
    token: string,
  ): Promise<ValidatedAccessToken<OAuthUserProps> | null> {
    const as = getAuthorizationServer(this.env);
    return as.validateToken<OAuthUserProps>(normalizeResourceUrl(resource), token, this.env);
  }
}
