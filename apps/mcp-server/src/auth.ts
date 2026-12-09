import {
  insufficientScope,
  OAuthResourceServer,
  type AuthorizationServerBinding,
  type OAuthResourceTokenValidation,
} from "@cloudflare/workers-oauth-provider";
import {
  ADMIN_TOKEN_MIN_LENGTH,
  normalizeResourceUrl,
  SCOPE_READ,
  SCOPE_WRITE,
  timingSafeEqualString,
  VM_TOKEN_MIN_LENGTH,
  VM_TOKEN_PREFIX,
  type OAuthUserProps,
  type VerifiedMcpAuth,
} from "@cosense-mcp/shared";
import { createMcpHandler } from "agents/mcp/server";
import { GatewayRepository } from "./db/repository.ts";
import { createCosenseMcpServer } from "./mcp/server.ts";

export const MAX_MCP_BODY_BYTES = 128 * 1024;

interface OptionalSecretsEnv {
  VM_READ_TOKEN?: string;
  VM_WRITE_TOKEN?: string;
}

/**
 * Reads a request body up to maxBytes without trusting Content-Length alone.
 * Returns null when body exceeds maxBytes.
 */
export async function readBoundedBody(
  request: Request,
  maxBytes: number,
): Promise<Uint8Array | null> {
  const declaredLen = request.headers.get("Content-Length");
  if (declaredLen !== null) {
    const parsed = Number(declaredLen);
    if (Number.isFinite(parsed) && parsed > maxBytes) {
      await request.body?.cancel().catch(() => {});
      return null;
    }
  }

  if (!request.body) {
    return new Uint8Array(0);
  }

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

export async function validateVmScopedToken(
  token: string,
  resource: string,
  env: Env,
): Promise<OAuthResourceTokenValidation<VerifiedMcpAuth> | null> {
  if (!token.startsWith(VM_TOKEN_PREFIX) || token.length < VM_TOKEN_MIN_LENGTH) {
    return null;
  }

  const opt = env as unknown as OptionalSecretsEnv;

  if (
    opt.VM_WRITE_TOKEN &&
    opt.VM_WRITE_TOKEN.startsWith(VM_TOKEN_PREFIX) &&
    opt.VM_WRITE_TOKEN.length >= VM_TOKEN_MIN_LENGTH &&
    (await timingSafeEqualString(token, opt.VM_WRITE_TOKEN))
  ) {
    const scopes = [SCOPE_READ, SCOPE_WRITE];
    return {
      audience: resource,
      userId: "vm-write",
      clientId: "vm-write",
      scope: scopes,
      props: {
        userId: "vm-write",
        clientId: "vm-write",
        authMethod: "vm_token",
        scopes,
      },
    };
  }

  if (
    opt.VM_READ_TOKEN &&
    opt.VM_READ_TOKEN.startsWith(VM_TOKEN_PREFIX) &&
    opt.VM_READ_TOKEN.length >= VM_TOKEN_MIN_LENGTH &&
    (await timingSafeEqualString(token, opt.VM_READ_TOKEN))
  ) {
    const scopes = [SCOPE_READ];
    return {
      audience: resource,
      userId: "vm-read",
      clientId: "vm-read",
      scope: scopes,
      props: {
        userId: "vm-read",
        clientId: "vm-read",
        authMethod: "vm_token",
        scopes,
      },
    };
  }

  return null;
}

export async function verifyAdminToken(request: Request, env: Env): Promise<Response | null> {
  const expected = env.ADMIN_ACCESS_TOKEN;
  if (!expected || expected.length < ADMIN_TOKEN_MIN_LENGTH) {
    return new Response(JSON.stringify({ error: "admin_not_configured" }), {
      status: 503,
      headers: { "Content-Type": "application/json" },
    });
  }
  const header = request.headers.get("Authorization") ?? "";
  if (!header.startsWith("Bearer ")) {
    return new Response(JSON.stringify({ error: "unauthorized" }), {
      status: 401,
      headers: { "Content-Type": "application/json" },
    });
  }
  const provided = header.slice("Bearer ".length).trim();
  const ok = await timingSafeEqualString(provided, expected);
  if (!ok) {
    return new Response(JSON.stringify({ error: "unauthorized" }), {
      status: 401,
      headers: { "Content-Type": "application/json" },
    });
  }
  return null;
}

const resourceServerCache = new Map<string, OAuthResourceServer<Env, VerifiedMcpAuth>>();

export function getResourceServer(env: Env): OAuthResourceServer<Env, VerifiedMcpAuth> {
  const canonicalResource = normalizeResourceUrl(env.MCP_SERVER_URL);
  const authServerUrl = env.AUTH_SERVER_URL.replace(/\/+$/, "");
  const cacheKey = `${canonicalResource}|${authServerUrl}`;

  const existing = resourceServerCache.get(cacheKey);
  if (existing) return existing;

  const rs = new OAuthResourceServer<Env, VerifiedMcpAuth>({
    resourceMetadata: {
      resource: canonicalResource,
      authorization_servers: [authServerUrl],
      bearer_methods_supported: ["header"],
      resource_name: `Cosense Remote MCP (${env.COSENSE_PROJECT})`,
    },
    requiredScopes: [SCOPE_READ],
    validateToken: (currentEnv) => async (resource, token) => {
      if (token.startsWith(VM_TOKEN_PREFIX)) {
        return validateVmScopedToken(token, resource, currentEnv);
      }
      const authBinding = currentEnv.AUTH_SERVER as unknown as AuthorizationServerBinding<OAuthUserProps>;
      const validated = await authBinding.validateToken(resource, token);
      if (!validated) return null;

      // Always derive effective scopes from the live validated token, never cached props
      const authProps: VerifiedMcpAuth = {
        userId: validated.userId,
        clientId: validated.clientId,
        authMethod: "oauth",
        scopes: [...validated.scope],
        email: validated.props?.email,
      };
      return {
        props: authProps,
        audience: validated.audience,
        expiresAt: validated.expiresAt,
        scope: validated.scope,
        userId: validated.userId,
        clientId: validated.clientId,
      };
    },
    handler: {
      async fetch(request, currentEnv, ctx) {
        if (!ctx.auth.scope.includes(SCOPE_READ)) {
          return insufficientScope(ctx.auth, [SCOPE_READ]);
        }

        if (request.method !== "POST") {
          return new Response("Method Not Allowed", {
            status: 405,
            headers: { Allow: "POST, OPTIONS" },
          });
        }

        const boundedBytes = await readBoundedBody(request, MAX_MCP_BODY_BYTES);
        if (boundedBytes === null) {
          return new Response(
            JSON.stringify({
              error: "payload_too_large",
              error_description: `Request body exceeds ${MAX_MCP_BODY_BYTES} bytes`,
            }),
            {
              status: 413,
              headers: { "Content-Type": "application/json" },
            },
          );
        }

        const verifiedAuth: VerifiedMcpAuth = {
          userId: ctx.auth.userId ?? ctx.props.userId,
          clientId: ctx.auth.clientId ?? ctx.props.clientId,
          authMethod: ctx.props.authMethod,
          scopes: [...ctx.auth.scope],
          email: ctx.props.email,
        };

        const repo = new GatewayRepository(currentEnv.DB);
        const writeEnabledRuntime = await repo.isWriteEnabled();

        const rebuiltRequest = new Request(request.url, {
          method: request.method,
          headers: request.headers,
          body: boundedBytes,
        });

        // Outer router strictly enforces Host/Origin/CORS; disable duplicate CORS inside createMcpHandler
        const handler = createMcpHandler(
          () =>
            createCosenseMcpServer({
              env: currentEnv,
              auth: verifiedAuth,
              writeEnabledRuntime,
            }),
          {
            route: "/mcp",
            corsOptions: false,
            allowedOriginHostnames: "*",
            authContext: { props: verifiedAuth as unknown as Record<string, unknown> },
          },
        );

        return handler(rebuiltRequest, currentEnv, ctx);
      },
    },
  });

  resourceServerCache.set(cacheKey, rs);
  return rs;
}
