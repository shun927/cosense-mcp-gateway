import type { ConsentDescription } from "@cloudflare/workers-oauth-provider";
import { SCOPE_OFFLINE, SCOPE_READ, SCOPE_WRITE } from "@cosense-mcp/shared";
import { html } from "hono/html";

const SCOPE_LABELS: Record<string, { label: string; description: string; defaultChecked: boolean }> =
  {
    [SCOPE_READ]: {
      label: "ノート検索・閲覧 (mcp:read)",
      description: "Cosense の検索・本文取得・最新一覧取得を許可します。",
      defaultChecked: true,
    },
    [SCOPE_WRITE]: {
      label: "公開ノート作成・追記 (mcp:write)",
      description:
        "新規ページ作成と末尾追記を許可します（公開プロジェクトでは全世界に公開されます）。",
      defaultChecked: false,
    },
    [SCOPE_OFFLINE]: {
      label: "継続アクセス (offline_access)",
      description: "リフレッシュトークンによる自動更新（最長30日）を許可します。",
      defaultChecked: true,
    },
  };

export async function renderConsentPage(params: {
  details: ConsentDescription;
  handle: string;
  resource: string;
}): Promise<string> {
  const { details, handle, resource } = params;
  const clientType = details.clientDomain
    ? `Client ID Metadata Document (${details.clientDomain})`
    : "Dynamic / Registered Client (未検証の名前)";

  const scopesToShow = Array.from(
    new Set([
      SCOPE_READ,
      ...details.scope.filter((s) => s in SCOPE_LABELS),
    ]),
  );

  const page = html`<!doctype html>
    <html lang="ja">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <title>アクセス承認 - Cosense Remote MCP Gateway</title>
        <style>
          body {
            font-family: system-ui, -apple-system, sans-serif;
            background: #f6f8fa;
            color: #1f2328;
            margin: 0;
            padding: 24px;
          }
          main {
            max-width: 560px;
            margin: 32px auto;
            background: #fff;
            border: 1px solid #d0d7de;
            border-radius: 12px;
            padding: 24px;
            box-shadow: 0 2px 8px rgba(0, 0, 0, 0.06);
          }
          h1 {
            font-size: 1.25rem;
            margin-top: 0;
          }
          .meta {
            background: #f6f8fa;
            border-radius: 8px;
            padding: 12px;
            font-size: 0.9rem;
            word-break: break-all;
            margin-bottom: 16px;
          }
          .warn {
            background: #fff8c5;
            border: 1px solid #d4a72c;
            border-radius: 8px;
            padding: 10px 12px;
            font-size: 0.85rem;
            margin-bottom: 16px;
          }
          .scope-item {
            display: block;
            border: 1px solid #d0d7de;
            border-radius: 8px;
            padding: 10px 12px;
            margin-bottom: 10px;
          }
          .scope-desc {
            display: block;
            color: #57606a;
            font-size: 0.82rem;
            margin-top: 4px;
            margin-left: 22px;
          }
          .actions {
            display: flex;
            gap: 12px;
            margin-top: 20px;
          }
          button {
            flex: 1;
            padding: 10px 16px;
            border-radius: 8px;
            border: 1px solid #d0d7de;
            font-size: 0.95rem;
            cursor: pointer;
          }
          button[value="approve"] {
            background: #1f883d;
            color: #fff;
            border-color: #1f883d;
          }
          button[value="deny"] {
            background: #fff;
            color: #cf222e;
          }
        </style>
      </head>
      <body>
        <main>
          <h1>${details.clientName} にアクセスを許可しますか？</h1>
          <div class="meta">
            <div><strong>クライアント種別:</strong> ${clientType}</div>
            <div><strong>対象リソース:</strong> ${resource}</div>
            <div><strong>送信先 Redirect URI:</strong> ${details.redirectUri}</div>
          </div>
          ${details.redirectIsLoopback
            ? html`<div class="warn">
                このリダイレクト先はローカル端末（${details.redirectHost}）上のアプリです。身に覚えのないリンクの場合は拒否してください。
              </div>`
            : ""}
          <form method="post" action="/authorize">
            <input type="hidden" name="handle" value="${handle}" />
            ${scopesToShow.map((scope) => {
              const info = SCOPE_LABELS[scope];
              if (!info) return "";
              const checked = info.defaultChecked;
              return html`<label class="scope-item">
                ${checked
                  ? html`<input type="checkbox" name="scope" value="${scope}" checked />`
                  : html`<input type="checkbox" name="scope" value="${scope}" />`}
                <strong>${info.label}</strong>
                <span class="scope-desc">${info.description}</span>
              </label>`;
            })}
            <div class="actions">
              <button type="submit" name="decision" value="approve">
                Google で本人確認して許可
              </button>
              <button type="submit" name="decision" value="deny">拒否</button>
            </div>
          </form>
        </main>
      </body>
    </html>`;

  return String(await page);
}

export async function renderErrorPage(title: string, message: string): Promise<string> {
  const page = html`<!doctype html>
    <html lang="ja">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <title>${title}</title>
        <style>
          body {
            font-family: system-ui, sans-serif;
            padding: 32px;
            background: #f6f8fa;
            color: #1f2328;
          }
          main {
            max-width: 520px;
            margin: 0 auto;
            background: #fff;
            border: 1px solid #d0d7de;
            border-radius: 12px;
            padding: 24px;
          }
        </style>
      </head>
      <body>
        <main>
          <h1>${title}</h1>
          <p>${message}</p>
        </main>
      </body>
    </html>`;
  return String(await page);
}
