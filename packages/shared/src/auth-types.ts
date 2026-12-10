export const SCOPE_READ = "mcp:read" as const;
export const SCOPE_WRITE = "mcp:write" as const;
export const SCOPE_OFFLINE = "offline_access" as const;

export const SUPPORTED_SCOPES = [SCOPE_READ, SCOPE_WRITE, SCOPE_OFFLINE] as const;

export type McpScope = typeof SCOPE_READ | typeof SCOPE_WRITE;

export type AuthMethod = "oauth" | "vm_token" | "clipper_token";

export interface OAuthUserProps {
  userId: string;
  email: string;
  authMethod: "oauth";
}

export interface VerifiedMcpAuth {
  userId: string;
  clientId: string;
  authMethod: AuthMethod;
  scopes: string[];
  email?: string;
}

export const VM_TOKEN_PREFIX = "cmcp_vm_";
/** Prefix (8 chars) + 32 random bytes base64url (43 chars) = 51 chars minimum */
export const VM_TOKEN_MIN_LENGTH = 51;
export const CLIPPER_TOKEN_PREFIX = "cmcp_clip_";
export const CLIPPER_TOKEN_MIN_LENGTH = 32;
export const ADMIN_TOKEN_MIN_LENGTH = 32;

export function parseCsv(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

export function normalizeResourceUrl(raw: string): string {
  const url = new URL(raw);
  if (url.pathname.length > 1 && url.pathname.endsWith("/")) {
    url.pathname = url.pathname.replace(/\/+$/, "");
  }
  url.hash = "";
  return url.toString();
}
