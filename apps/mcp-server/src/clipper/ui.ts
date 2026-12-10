import { CLIPPER_CSRF_HEADER, CLIPPER_CSRF_VALUE } from "./auth.ts";

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function safeInlineJson(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

const BASE_STYLES = `
:root {
  color-scheme: light dark;
  --bg: #f6f7f9;
  --card: #ffffff;
  --text: #181a1f;
  --muted: #5f6672;
  --border: #dcdfe6;
  --accent: #2563eb;
  --accent-hover: #1d4ed8;
  --accent-soft: #eff6ff;
  --ok-bg: #ecfdf5;
  --ok-text: #065f46;
  --ok-border: #a7f3d0;
  --warn-bg: #fffbeb;
  --warn-text: #92400e;
  --warn-border: #fde68a;
  --err-bg: #fef2f2;
  --err-text: #991b1b;
  --err-border: #fecaca;
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #0f1115;
    --card: #171a21;
    --text: #eef0f4;
    --muted: #9aa3b2;
    --border: #2b313d;
    --accent: #3b82f6;
    --accent-hover: #60a5fa;
    --accent-soft: #172554;
    --ok-bg: #052e23;
    --ok-text: #a7f3d0;
    --ok-border: #065f46;
    --warn-bg: #3b2809;
    --warn-text: #fde68a;
    --warn-border: #92400e;
    --err-bg: #3b1014;
    --err-text: #fecaca;
    --err-border: #991b1b;
  }
}
* { box-sizing: border-box; }
body {
  margin: 0;
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "Hiragino Sans", "Noto Sans JP", sans-serif;
  background: var(--bg);
  color: var(--text);
  line-height: 1.5;
  font-size: 15px;
}
.wrap { max-width: 720px; margin: 0 auto; padding: 16px 14px 48px; }
header { display: flex; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 14px; }
h1 { font-size: 1.15rem; margin: 0; display: flex; align-items: center; gap: 8px; }
.card {
  background: var(--card);
  border: 1px solid var(--border);
  border-radius: 12px;
  padding: 16px;
  margin-bottom: 14px;
}
label { display: block; font-size: 0.85rem; font-weight: 600; margin-bottom: 5px; color: var(--muted); }
input[type="text"], input[type="url"], input[type="password"], textarea, select {
  width: 100%;
  padding: 10px 12px;
  border-radius: 8px;
  border: 1px solid var(--border);
  background: var(--bg);
  color: var(--text);
  font-size: 15px;
  font-family: inherit;
}
textarea { resize: vertical; min-height: 76px; }
textarea.mono { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 13.5px; min-height: 180px; }
.field { margin-bottom: 12px; }
.row { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
.row > .grow { flex: 1 1 220px; }
button, .btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  padding: 10px 16px;
  border-radius: 8px;
  border: 1px solid var(--border);
  background: var(--card);
  color: var(--text);
  font-size: 14px;
  font-weight: 600;
  cursor: pointer;
  text-decoration: none;
  min-height: 40px;
}
button.primary, .btn.primary {
  background: var(--accent);
  border-color: var(--accent);
  color: #fff;
}
button.primary:hover, .btn.primary:hover { background: var(--accent-hover); }
button.small { padding: 6px 10px; font-size: 12.5px; min-height: 32px; }
button:disabled { opacity: 0.55; cursor: not-allowed; }
.toggles { display: flex; flex-wrap: wrap; gap: 14px; margin: 10px 0; }
.toggle { display: inline-flex; align-items: center; gap: 6px; font-size: 0.9rem; font-weight: 500; color: var(--text); cursor: pointer; }
.toggle input { width: 17px; height: 17px; accent-color: var(--accent); }
.chips { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 6px; }
.chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 5px 10px;
  border-radius: 999px;
  border: 1px solid var(--border);
  background: var(--bg);
  font-size: 13px;
  cursor: pointer;
  user-select: none;
}
.chip.active {
  background: var(--accent-soft);
  border-color: var(--accent);
  color: var(--accent);
  font-weight: 600;
}
.badge {
  display: inline-block;
  font-size: 12px;
  padding: 2px 8px;
  border-radius: 999px;
  border: 1px solid var(--border);
  color: var(--muted);
}
.banner {
  border-radius: 10px;
  padding: 11px 13px;
  margin-bottom: 12px;
  font-size: 14px;
  border: 1px solid transparent;
}
.banner.ok { background: var(--ok-bg); color: var(--ok-text); border-color: var(--ok-border); }
.banner.warn { background: var(--warn-bg); color: var(--warn-text); border-color: var(--warn-border); }
.banner.err { background: var(--err-bg); color: var(--err-text); border-color: var(--err-border); }
.muted { color: var(--muted); font-size: 0.85rem; }
.hidden { display: none !important; }
details summary { cursor: pointer; font-weight: 600; padding: 4px 0; }
pre.code {
  background: var(--bg);
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 10px;
  font-size: 12.5px;
  overflow-x: auto;
  white-space: pre-wrap;
  word-break: break-all;
}
`;

export function renderClipperLoginPage(params: {
  configured: boolean;
  initialQuery: string;
}): string {
  const notConfiguredHtml = params.configured
    ? ""
    : `<div class="banner warn">
        <strong>CLIPPER_TOKEN が未設定です。</strong><br>
        Worker の Secret に 32 文字以上の <code>CLIPPER_TOKEN</code> を設定してから再読み込みしてください。
      </div>`;

  return `<!doctype html>
<html lang="ja">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="robots" content="noindex,nofollow">
  <title>Cosense Web Clipper - ログイン</title>
  <style>${BASE_STYLES}</style>
</head>
<body>
  <div class="wrap">
    <header>
      <h1>Cosense Web Clipper</h1>
    </header>
    <div class="card">
      ${notConfiguredHtml}
      <div id="err" class="banner err hidden"></div>
      <form id="loginForm">
        <div class="field">
          <label for="token">クリッパートークン (CLIPPER_TOKEN)</label>
          <input id="token" name="token" type="password" autocomplete="current-password" placeholder="cmcp_clip_..." required ${params.configured ? "" : "disabled"}>
          <p class="muted" style="margin:6px 0 0;">初回のみ入力します。認証後はこのブラウザに HttpOnly Cookie（30日間有効）で保存され、ブックマークレットの URL にはトークンを含めません。</p>
        </div>
        <button type="submit" class="primary" ${params.configured ? "" : "disabled"}>ログインして続ける</button>
      </form>
    </div>
  </div>
  <script>
    (function () {
      var form = document.getElementById("loginForm");
      var errEl = document.getElementById("err");
      var redirectQuery = ${safeInlineJson(params.initialQuery)};
      form.addEventListener("submit", async function (e) {
        e.preventDefault();
        errEl.classList.add("hidden");
        var token = document.getElementById("token").value.trim();
        if (!token) return;
        try {
          var res = await fetch("/clip/api/login", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              ${JSON.stringify(CLIPPER_CSRF_HEADER)}: ${JSON.stringify(CLIPPER_CSRF_VALUE)}
            },
            body: JSON.stringify({ token: token })
          });
          var data = await res.json().catch(function () { return {}; });
          if (!res.ok) {
            errEl.textContent = data.message || "認証に失敗しました (" + res.status + ")";
            errEl.classList.remove("hidden");
            return;
          }
          window.location.replace("/clip" + (redirectQuery || ""));
        } catch (err) {
          errEl.textContent = "通信エラーが発生しました";
          errEl.classList.remove("hidden");
        }
      });
    })();
  </script>
</body>
</html>`;
}

export function renderClipperQuickSavePage(params: {
  autoMode: "close" | "open";
  url: string;
  title: string;
  selection: string;
  note: string;
}): string {
  const payload = {
    autoMode: params.autoMode,
    url: params.url,
    title: params.title,
    selection: params.selection,
    note: params.note,
  };

  return `<!doctype html>
<html lang="ja">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="robots" content="noindex,nofollow">
  <title>Cosense に保存中...</title>
  <style>
    ${BASE_STYLES}
    .quick-wrap { max-width: 440px; margin: 14px auto; padding: 0 12px; }
    .quick-card { cursor: pointer; position: relative; overflow: hidden; }
    .spinner {
      display: inline-block;
      width: 16px;
      height: 16px;
      border: 2px solid var(--border);
      border-top-color: var(--accent);
      border-radius: 50%;
      animation: spin 0.7s linear infinite;
      vertical-align: -2px;
      margin-right: 8px;
    }
    @keyframes spin { to { transform: rotate(360deg); } }
    .quick-title { font-weight: 600; margin: 6px 0 8px; word-break: break-word; }
    .quick-hint { font-size: 12.5px; color: var(--muted); margin: 0 0 10px; }
    .progress-track {
      position: absolute;
      left: 0;
      right: 0;
      bottom: 0;
      height: 4px;
      background: var(--border);
    }
    .progress-fill {
      height: 100%;
      width: 100%;
      background: var(--accent);
      transform-origin: left center;
      transition: width 5s linear;
    }
  </style>
</head>
<body>
  <div class="quick-wrap">
    <div id="quickCard" class="card quick-card">
      <div id="status" class="banner"><span class="spinner"></span>Cosense に保存しています...</div>
      <div id="pageTitle" class="quick-title">${escapeHtml(params.title || params.url)}</div>
      <p id="hint" class="quick-hint">タップすると自動クローズを止めて詳細を編集できます</p>
      <div id="actions" class="row">
        <button id="detailEarlyBtn" type="button" class="small">詳細・メモを追加</button>
      </div>
      <div id="progressTrack" class="progress-track hidden">
        <div id="progressFill" class="progress-fill"></div>
      </div>
    </div>
  </div>
  <script>
    (function () {
      var data = ${safeInlineJson(payload)};
      var cardEl = document.getElementById("quickCard");
      var statusEl = document.getElementById("status");
      var titleEl = document.getElementById("pageTitle");
      var hintEl = document.getElementById("hint");
      var actionsEl = document.getElementById("actions");
      var detailEarlyBtn = document.getElementById("detailEarlyBtn");
      var progressTrack = document.getElementById("progressTrack");
      var progressFill = document.getElementById("progressFill");

      var closeTimer = null;
      var paused = false;
      var openDetailAfterSave = false;
      var savedOut = null;

      function buildEditUrl(afterSaveOut) {
        var qs = new URLSearchParams();
        if (data.url) qs.set("url", data.url);
        var finalTitle = (afterSaveOut && afterSaveOut.title) || data.title;
        if (finalTitle) qs.set("title", finalTitle);
        if (data.selection) qs.set("selection", data.selection);
        if (data.note) qs.set("note", data.note);
        if (afterSaveOut && afterSaveOut.title) {
          qs.set("mode", "append");
          qs.set("targetTitle", afterSaveOut.title);
          qs.set("afterQuickSave", "1");
          if (afterSaveOut.url) qs.set("savedUrl", afterSaveOut.url);
        }
        return "/clip?" + qs.toString();
      }

      function pauseAutoClose(reasonText) {
        if (paused) return;
        paused = true;
        if (closeTimer) {
          clearTimeout(closeTimer);
          closeTimer = null;
        }
        progressTrack.classList.add("hidden");
        if (reasonText) {
          hintEl.textContent = reasonText;
        }
      }

      function goToDetailEditor(afterSaveOut) {
        pauseAutoClose("詳細画面を開いています...");
        try {
          if (window.outerWidth < 560 || window.outerHeight < 560) {
            window.resizeTo(700, 820);
          }
        } catch (e) {}
        window.location.href = buildEditUrl(afterSaveOut);
      }

      cardEl.addEventListener("click", function () {
        if (savedOut && !paused) {
          pauseAutoClose("自動クローズを停止しました（ボタンから操作できます）");
        }
      });

      detailEarlyBtn.addEventListener("click", function (e) {
        e.stopPropagation();
        if (savedOut) {
          goToDetailEditor(savedOut);
          return;
        }
        openDetailAfterSave = true;
        pauseAutoClose("保存完了後に詳細編集画面へ移動します...");
        detailEarlyBtn.disabled = true;
      });

      function showError(msg) {
        pauseAutoClose("");
        hintEl.classList.add("hidden");
        statusEl.className = "banner err";
        statusEl.textContent = msg;
        actionsEl.innerHTML = "";
        var editBtn = document.createElement("button");
        editBtn.type = "button";
        editBtn.className = "primary";
        editBtn.textContent = "編集画面で開く";
        editBtn.addEventListener("click", function (e) {
          e.stopPropagation();
          goToDetailEditor(null);
        });
        actionsEl.appendChild(editBtn);
      }

      (async function () {
        try {
          var res = await fetch("/clip/api/save", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              ${JSON.stringify(CLIPPER_CSRF_HEADER)}: ${JSON.stringify(CLIPPER_CSRF_VALUE)}
            },
            body: JSON.stringify({
              url: data.url,
              title: data.title || undefined,
              selection: data.selection || undefined,
              note: data.note || undefined,
              summarize: false
            })
          });
          if (res.status === 401) {
            window.location.reload();
            return;
          }
          var out = await res.json().catch(function () { return {}; });
          if (!res.ok) {
            showError(out.message || "保存に失敗しました (" + res.status + ")");
            return;
          }

          savedOut = out;
          if (openDetailAfterSave) {
            goToDetailEditor(out);
            return;
          }

          if (data.autoMode === "open" && out.url) {
            statusEl.className = "banner ok";
            statusEl.textContent = "保存しました。Cosense を開いています...";
            titleEl.textContent = out.title || "";
            window.location.replace(out.url);
            return;
          }

          var verb =
            out.status === "already_present"
              ? "すでに同じ内容があります"
              : out.action === "created"
                ? "保存しました（新規作成）"
                : "既存ページに追記しました";
          statusEl.className = "banner ok";
          statusEl.textContent = verb;
          titleEl.textContent = out.title || "";

          actionsEl.innerHTML = "";
          var detailBtn = document.createElement("button");
          detailBtn.type = "button";
          detailBtn.className = "primary small";
          detailBtn.textContent = "詳細・メモを追加";
          detailBtn.addEventListener("click", function (e) {
            e.stopPropagation();
            goToDetailEditor(out);
          });
          actionsEl.appendChild(detailBtn);

          if (out.url) {
            var openBtn = document.createElement("a");
            openBtn.className = "btn small";
            openBtn.href = out.url;
            openBtn.target = "_blank";
            openBtn.rel = "noopener noreferrer";
            openBtn.textContent = "Cosense で開く";
            openBtn.addEventListener("click", function (e) {
              e.stopPropagation();
              pauseAutoClose("Cosense を開きました");
            });
            actionsEl.appendChild(openBtn);
          }

          var closeBtn = document.createElement("button");
          closeBtn.type = "button";
          closeBtn.className = "small";
          closeBtn.textContent = "閉じる";
          closeBtn.addEventListener("click", function (e) {
            e.stopPropagation();
            window.close();
          });
          actionsEl.appendChild(closeBtn);

          if (!paused) {
            hintEl.textContent = "約 5 秒後に自動で閉じます（タップで停止）";
            progressTrack.classList.remove("hidden");
            requestAnimationFrame(function () {
              requestAnimationFrame(function () {
                progressFill.style.width = "0%";
              });
            });
            closeTimer = setTimeout(function () {
              window.close();
              setTimeout(function () {
                if (!window.closed) {
                  progressTrack.classList.add("hidden");
                  hintEl.textContent = "保存完了です。元のアプリへ戻るか、ボタンから詳細を編集できます。";
                }
              }, 300);
            }, 5000);
          }
        } catch (err) {
          showError("通信エラーが発生しました");
        }
      })();
    })();
  </script>
</body>
</html>`;
}

export function renderClipperAppPage(params: {
  project: string;
  writeEnabled: boolean;
  initialUrl: string;
  initialTitle: string;
  initialSelection: string;
  initialNote: string;
  initialMode?: "auto" | "append";
  initialTargetTitle?: string;
  afterQuickSave?: boolean;
  savedPageUrl?: string;
}): string {
  const initialMode = params.initialMode === "append" ? "append" : "auto";
  const afterQuickSave = params.afterQuickSave === true;
  const initialTargetTitle = params.initialTargetTitle ?? (afterQuickSave ? params.initialTitle : "");
  const initialState = {
    url: params.initialUrl,
    title: params.initialTitle,
    selection: params.initialSelection,
    note: params.initialNote,
    writeEnabled: params.writeEnabled,
    mode: initialMode,
    targetTitle: initialTargetTitle,
    afterQuickSave,
    savedPageUrl: params.savedPageUrl ?? "",
  };

  return `<!doctype html>
<html lang="ja">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="robots" content="noindex,nofollow">
  <title>Cosense Web Clipper</title>
  <style>${BASE_STYLES}</style>
</head>
<body>
  <div class="wrap">
    <header>
      <h1>Cosense Web Clipper <span class="badge">${escapeHtml(params.project)}</span></h1>
      <button id="logoutBtn" type="button" class="small">ログアウト</button>
    </header>

    <div id="writeDisabledBanner" class="banner warn ${params.writeEnabled ? "hidden" : ""}">
      現在書き込みが無効化されています（<code>ENABLE_WRITE</code> または管理者キルスイッチを確認してください）。プレビューのみ利用できます。
    </div>
    ${
      afterQuickSave
        ? `<div class="card" style="padding:12px 16px;">
      <div class="row" style="justify-content:space-between;">
        <div>
          <div class="muted" style="font-size:12px;">保存済みページに追記</div>
          <div style="font-weight:700;margin-top:2px;">${escapeHtml(initialTargetTitle || params.initialTitle)}</div>
        </div>
        ${
          params.savedPageUrl
            ? `<a class="btn small" href="${escapeHtml(params.savedPageUrl)}" target="_blank" rel="noopener noreferrer">Cosense で開く</a>`
            : ""
        }
      </div>
    </div>`
        : ""
    }
    <div id="statusBanner" class="banner hidden"></div>
    <div id="resultCard" class="card hidden"></div>

    <div class="card">
      <div class="field ${afterQuickSave ? "hidden" : ""}">
        <label for="urlInput">URL</label>
        <div class="row">
          <input id="urlInput" class="grow" type="url" placeholder="https://example.com/article" value="${escapeHtml(params.initialUrl)}">
          <button id="fetchBtn" type="button">情報取得</button>
        </div>
      </div>

      <div id="metaBadges" class="row hidden" style="margin-bottom:10px;"></div>
      <div id="existingBanner" class="banner warn hidden"></div>
      <div id="dlpBanner" class="banner err hidden"></div>
      <div id="warningsBanner" class="banner warn hidden"></div>

      <div class="field ${afterQuickSave ? "hidden" : ""}">
        <label for="titleInput">ページタイトル</label>
        <input id="titleInput" type="text" placeholder="記事タイトル" value="${escapeHtml(params.initialTitle)}">
      </div>

      <div class="field">
        <label for="noteInput">${afterQuickSave ? "追記するメモ" : "メモ（任意）"}</label>
        <textarea id="noteInput" placeholder="感想やメモを入力...">${escapeHtml(params.initialNote)}</textarea>
      </div>

      <div class="field ${afterQuickSave ? "hidden" : ""}">
        <label for="excerptInput">抜粋 / 引用（選択テキスト・OGP概要）</label>
        <textarea id="excerptInput" placeholder="Webページの抜粋や選択テキスト">${escapeHtml(params.initialSelection)}</textarea>
      </div>

      <div class="row">
        <div class="field grow ${afterQuickSave ? "hidden" : ""}">
          <label for="modeSelect">保存先</label>
          <select id="modeSelect">
            <option value="auto" ${initialMode === "auto" ? "selected" : ""}>新規作成（同名があれば下に区切り付きで追記）</option>
            <option value="append" ${initialMode === "append" ? "selected" : ""}>指定した既存ページの下に追記</option>
          </select>
        </div>
        <div class="field grow">
          <label for="tagsInput">タグ（任意・スペース区切り）</label>
          <input id="tagsInput" type="text" placeholder="例: WebClip">
        </div>
      </div>

      <div id="targetTitleField" class="field ${initialMode === "append" && !afterQuickSave ? "" : "hidden"}">
        <label for="targetTitleInput">追記先の既存ページタイトル</label>
        <input id="targetTitleInput" type="text" placeholder="既存のCosenseページ名" value="${escapeHtml(initialTargetTitle)}">
      </div>

      <div class="toggles">
        <label class="toggle">
          <input id="autoLinkToggle" type="checkbox" checked>
          既存ページ名の自動 [リンク]（控えめ）
        </label>
        <label class="toggle">
          <input id="summarizeToggle" type="checkbox">
          ${afterQuickSave ? "AI 要約も追記する" : "AI 要約を生成（Workers AI）"}
        </label>
        <label id="supplementToggleLabel" class="toggle hidden">
          <input id="supplementToggle" type="checkbox" ${afterQuickSave ? "checked" : ""}>
          追加分のみ追記
        </label>
      </div>

      <div id="inlineLinksSection" class="field hidden">
        <label>自動 [ブラケットリンク] 候補（タップで ON/OFF）</label>
        <div id="inlineLinksChips" class="chips"></div>
      </div>

      <div id="relatedSection" class="field hidden">
        <label>関連する既存ページ（タップで ON/OFF）</label>
        <div id="relatedChips" class="chips"></div>
      </div>

      ${
        afterQuickSave
          ? `<details style="margin:10px 0 14px;">
        <summary class="muted">追記されるテキストを確認・直接編集</summary>
        <div style="margin-top:8px;">
          <div class="row" style="margin-bottom:8px;">
            <button id="refreshPreviewBtn" type="button" class="small">プレビューを更新</button>
          </div>
          <textarea id="bodyPreview" class="mono" placeholder="メモ・タグ・AI 要約を入力するとここにプレビューが出ます"></textarea>
        </div>
      </details>`
          : `<div class="row" style="margin-bottom:12px;">
        <button id="refreshPreviewBtn" type="button">プレビューを更新</button>
      </div>

      <div class="field">
        <label for="bodyPreview">Cosense 書き込みプレビュー（保存前に直接編集できます）</label>
        <textarea id="bodyPreview" class="mono" placeholder="「情報取得」または「プレビューを更新」を押すと Cosense 記法が表示されます"></textarea>
      </div>`
      }

      <div class="row">
        <button id="saveBtn" type="button" class="primary" ${params.writeEnabled ? "" : "disabled"}>${afterQuickSave ? "追記する" : "Cosense に保存"}</button>
        ${afterQuickSave ? `<button id="closeDetailBtn" type="button">閉じる</button>` : ""}
        <span id="busyLabel" class="muted"></span>
      </div>
    </div>

    <div class="card ${afterQuickSave ? "hidden" : ""}">
      <details>
        <summary>PC ブラウザ（Edge / Chrome / Safari）＆ iPhone ショートカットの設定</summary>
        <div style="margin-top:12px;">
          <h3 style="font-size:0.95rem;margin:0 0 6px;">1. PC ブラウザ共通ブックマークレット（Edge / Chrome / Safari）</h3>
          <p class="muted" style="margin:0 0 8px;">下のボタンをブックマークバーへドラッグするだけ（クリックすると小窓で即保存し、約 5 秒で自動で閉じます。タップすればメモや詳細を追記できます）。</p>
          <div class="row" style="margin-bottom:8px;">
            <a id="bookmarkletQuickClose" class="btn primary" href="#">Cosense にクリップ</a>
            <button id="copyQuickCloseBtn" type="button" class="small">コードをコピー</button>
          </div>

          <h3 style="font-size:0.95rem;margin:16px 0 6px;">2. iPhone ショートカット（パターン A: 確認なし即保存）</h3>
          <p class="muted" style="margin:0 0 6px;">共有シートからワンタップで保存する構成です（ショートカットアプリで「共有シートに表示」を ON、「URL・テキスト」を受け取る設定にします）。</p>
          <pre id="iosDirectRecipe" class="code"></pre>
          <button id="copyDirectUrlBtn" type="button" class="small">API URL をコピー</button>

          <h3 style="font-size:0.95rem;margin:16px 0 6px;">3. iPhone ショートカット（パターン B: Safari でプレビュー確認して保存）</h3>
          <p class="muted" style="margin:0 0 6px;">自動リンクやメモを確認・編集してから保存する構成です（初回のみ Safari でログインが必要です）。</p>
          <pre id="iosPreviewRecipe" class="code"></pre>
          <button id="copyPreviewUrlBtn" type="button" class="small">ベース URL をコピー</button>
        </div>
      </details>
    </div>
  </div>

  <script>
    (function () {
      var initial = ${safeInlineJson(initialState)};
      var csrfHeaders = {
        "Content-Type": "application/json",
        ${JSON.stringify(CLIPPER_CSRF_HEADER)}: ${JSON.stringify(CLIPPER_CSRF_VALUE)}
      };

      var els = {
        url: document.getElementById("urlInput"),
        title: document.getElementById("titleInput"),
        note: document.getElementById("noteInput"),
        excerpt: document.getElementById("excerptInput"),
        tags: document.getElementById("tagsInput"),
        mode: document.getElementById("modeSelect"),
        targetTitleField: document.getElementById("targetTitleField"),
        targetTitle: document.getElementById("targetTitleInput"),
        autoLink: document.getElementById("autoLinkToggle"),
        summarize: document.getElementById("summarizeToggle"),
        supplement: document.getElementById("supplementToggle"),
        bodyPreview: document.getElementById("bodyPreview"),
        metaBadges: document.getElementById("metaBadges"),
        existingBanner: document.getElementById("existingBanner"),
        dlpBanner: document.getElementById("dlpBanner"),
        warningsBanner: document.getElementById("warningsBanner"),
        inlineLinksSection: document.getElementById("inlineLinksSection"),
        inlineLinksChips: document.getElementById("inlineLinksChips"),
        relatedSection: document.getElementById("relatedSection"),
        relatedChips: document.getElementById("relatedChips"),
        statusBanner: document.getElementById("statusBanner"),
        resultCard: document.getElementById("resultCard"),
        fetchBtn: document.getElementById("fetchBtn"),
        refreshPreviewBtn: document.getElementById("refreshPreviewBtn"),
        saveBtn: document.getElementById("saveBtn"),
        busyLabel: document.getElementById("busyLabel"),
        logoutBtn: document.getElementById("logoutBtn"),
        closeDetailBtn: document.getElementById("closeDetailBtn"),
        bookmarkletQuickClose: document.getElementById("bookmarkletQuickClose"),
        copyQuickCloseBtn: document.getElementById("copyQuickCloseBtn"),
        iosDirectRecipe: document.getElementById("iosDirectRecipe"),
        copyDirectUrlBtn: document.getElementById("copyDirectUrlBtn"),
        iosPreviewRecipe: document.getElementById("iosPreviewRecipe"),
        copyPreviewUrlBtn: document.getElementById("copyPreviewUrlBtn")
      };

      var state = {
        disabledInlineLinks: new Set(),
        selectedRelatedPages: null,
        lastPreview: null,
        bodyDirty: false
      };

      function showBanner(type, text) {
        els.statusBanner.className = "banner " + type;
        els.statusBanner.textContent = text;
        els.statusBanner.classList.remove("hidden");
      }

      function clearBanner() {
        els.statusBanner.classList.add("hidden");
      }

      function setBusy(label) {
        var busy = Boolean(label);
        els.busyLabel.textContent = label || "";
        els.fetchBtn.disabled = busy;
        els.refreshPreviewBtn.disabled = busy;
        els.saveBtn.disabled = busy || !initial.writeEnabled;
      }

      function setupInstructions() {
        var origin = window.location.origin;
        function buildBookmarklet(autoMode, popup) {
          var suffix = autoMode ? "&auto=" + autoMode : "";
          var openExpr = popup
            ? "window.open(u,'cosense_clip','width=420,height=230');"
            : "window.open(u,'_blank');";
          return (
            "javascript:(()=>{" +
            "var s=(window.getSelection?String(window.getSelection()):'').trim();" +
            "var h=location.hostname;" +
            "if(!s&&(h==='x.com'||h.endsWith('.x.com')||h==='twitter.com'||h.endsWith('.twitter.com'))){" +
            "var el=document.querySelector('article [data-testid=tweetText]');" +
            "if(el)s=(el.innerText||'').trim();" +
            "}" +
            "var u=" + JSON.stringify(origin + "/clip?url=") + "+encodeURIComponent(location.href)" +
            "+'&title='+encodeURIComponent(document.title)" +
            "+(s?'&selection='+encodeURIComponent(s.slice(0,1500)):'')" +
            (suffix ? "+" + JSON.stringify(suffix) : "") + ";" +
            openExpr +
            "})();"
          );
        }

        function bindBookmarklet(linkEl, copyBtn, code) {
          if (!linkEl || !copyBtn) return;
          linkEl.href = code;
          copyBtn.addEventListener("click", function () {
            navigator.clipboard.writeText(code).then(function () {
              copyBtn.textContent = "コピーしました";
              setTimeout(function () { copyBtn.textContent = "コードをコピー"; }, 1800);
            });
          });
        }

        bindBookmarklet(els.bookmarkletQuickClose, els.copyQuickCloseBtn, buildBookmarklet("close", true));

        var saveApiUrl = origin + "/clip/api/save";
        els.iosDirectRecipe.textContent = [
          "※ 先に iPhone の Safari でこのページへ 1 回ログインしておくと詳細追記もスムーズです。",
          "1. 共有シートに表示を ON にし、「入力からURLを取得」を追加",
          "2. 「URLの内容を取得」を追加",
          "   URL: " + saveApiUrl,
          "   方法: POST",
          "   ヘッダ > 新規ヘッダを追加:",
          "     キー: Authorization",
          "     テキスト: Bearer <あなたのCLIPPER_TOKEN>（※先頭に Bearer + 半角スペース必須）",
          "   本文を要求: JSON > 新規フィールドを追加 > テキスト:",
          "     キー: url / テキスト: 変数「URL」（手順1の結果）",
          "3. 「メニューから選択」で 3 項目を作成: 完了 / 詳細・メモを追加 / Cosense で開く",
          "   ※ 追加したブロックは長押しドラッグで各項目の間へ移動します",
          "   ・「完了」の下: 空のまま",
          '   ・「詳細・メモを追加」の下: 「辞書の値を取得」(キー: detailUrl ※Uは大文字) → 「URLを開く」',
          '   ・「Cosense で開く」の下: 「辞書の値を取得」(キー: url) → 「URLを開く」'
        ].join("\\n");
        els.copyDirectUrlBtn.addEventListener("click", function () {
          navigator.clipboard.writeText(saveApiUrl);
        });

        var previewBaseUrl = origin + "/clip?url=";
        els.iosPreviewRecipe.textContent = [
          "1. 共有シートに表示を ON にし、「入力からURLを取得」を追加",
          "2. 「URLをエンコード」を追加（グレーの「テキスト」をタップして変数「URL」に繋ぐ）",
          "3. 「テキスト」を追加し、1 行で以下を結合（改行・スペースなし）:",
          "   " + previewBaseUrl + "<URLエンコード済みのテキスト>",
          "4. 「URLを開く」を追加（グレーの「URL」をタップして変数「テキスト」に繋ぐ）"
        ].join("\\n");
        els.copyPreviewUrlBtn.addEventListener("click", function () {
          navigator.clipboard.writeText(previewBaseUrl);
        });
      }

      function renderChips(preview) {
        // Inline auto-link chips
        els.inlineLinksChips.innerHTML = "";
        if (preview.inlineLinkCandidates && preview.inlineLinkCandidates.length > 0) {
          els.inlineLinksSection.classList.remove("hidden");
          preview.inlineLinkCandidates.forEach(function (title) {
            var active = preview.autoLinkEnabled && !state.disabledInlineLinks.has(title);
            var chip = document.createElement("button");
            chip.type = "button";
            chip.className = "chip" + (active ? " active" : "");
            chip.textContent = (active ? "✓ " : "+ ") + "[" + title + "]";
            chip.addEventListener("click", function () {
              if (state.disabledInlineLinks.has(title)) {
                state.disabledInlineLinks.delete(title);
                els.autoLink.checked = true;
              } else {
                state.disabledInlineLinks.add(title);
              }
              runPreview(false);
            });
            els.inlineLinksChips.appendChild(chip);
          });
        } else {
          els.inlineLinksSection.classList.add("hidden");
        }

        // Related pages chips (only shown when Vectorize found high-confidence matches)
        els.relatedChips.innerHTML = "";
        if (preview.relatedCandidates && preview.relatedCandidates.length > 0) {
          els.relatedSection.classList.remove("hidden");
          var selectedSet = new Set(preview.selectedRelatedPages || []);
          preview.relatedCandidates.forEach(function (cand) {
            var active = selectedSet.has(cand.title);
            var chip = document.createElement("button");
            chip.type = "button";
            chip.className = "chip" + (active ? " active" : "");
            chip.textContent = (active ? "✓ " : "+ ") + cand.title + " (" + Math.round(cand.score * 100) + "%)";
            chip.addEventListener("click", function () {
              if (selectedSet.has(cand.title)) {
                selectedSet.delete(cand.title);
              } else {
                selectedSet.add(cand.title);
              }
              state.selectedRelatedPages = Array.from(selectedSet);
              runPreview(false);
            });
            els.relatedChips.appendChild(chip);
          });
        } else {
          els.relatedSection.classList.add("hidden");
        }
      }

      async function runPreview(fetchMetadata) {
        var urlVal = els.url.value.trim();
        if (!urlVal) {
          showBanner("err", "URL を入力してください");
          return;
        }
        clearBanner();
        els.resultCard.classList.add("hidden");
        setBusy(fetchMetadata ? "ページ情報を取得中..." : "プレビューを更新中...");

        try {
          var payload = {
            url: urlVal,
            title: fetchMetadata ? (els.title.value.trim() || undefined) : (els.title.value.trim() || undefined),
            selection: els.excerpt.value.trim() || undefined,
            note: els.note.value.trim() || undefined,
            tags: els.tags.value.trim() || undefined,
            fetchMetadata: fetchMetadata,
            summarize: els.summarize.checked,
            autoLink: els.autoLink.checked,
            disabledInlineLinks: Array.from(state.disabledInlineLinks),
            includeRelated: true,
            mode: els.mode.value,
            targetTitle: els.mode.value === "append" ? (els.targetTitle.value.trim() || undefined) : undefined,
            supplementOnly: Boolean(els.supplement && els.supplement.checked)
          };
          if (state.selectedRelatedPages !== null) {
            payload.selectedRelatedPages = state.selectedRelatedPages;
          }

          var res = await fetch("/clip/api/preview", {
            method: "POST",
            headers: csrfHeaders,
            body: JSON.stringify(payload)
          });
          var data = await res.json().catch(function () { return {}; });
          if (res.status === 401) {
            window.location.reload();
            return;
          }
          if (!res.ok) {
            showBanner("err", data.message || "プレビュー生成に失敗しました (" + res.status + ")");
            return;
          }

          state.lastPreview = data;
          state.selectedRelatedPages = data.selectedRelatedPages || [];
          state.bodyDirty = false;

          if (!els.title.value.trim() || fetchMetadata) {
            els.title.value = data.title || "";
          }
          if (!els.excerpt.value.trim() && data.excerpt) {
            els.excerpt.value = data.excerpt;
          }
          els.bodyPreview.value = data.body || "";

          // Badges & existing page notice (hidden in clean post-quick-save mode)
          if (!initial.afterQuickSave) {
            els.metaBadges.innerHTML = "";
            var kindLabel = data.siteKind === "youtube" ? "YouTube" : data.siteKind === "x" ? "X" : "Web";
            var b1 = document.createElement("span");
            b1.className = "badge";
            b1.textContent = kindLabel + (data.siteName && data.siteName !== kindLabel ? " / " + data.siteName : "");
            els.metaBadges.appendChild(b1);
            els.metaBadges.classList.remove("hidden");

            if (data.plannedAction === "append_existing") {
              els.existingBanner.textContent = "同名の既存ページ「" + data.targetTitle + "」が見つかりました。保存時はページ末尾に区切り線（---）を付けて追記します。";
              els.existingBanner.classList.remove("hidden");
            } else if (data.plannedAction === "append_target") {
              els.existingBanner.textContent = "既存ページ「" + data.targetTitle + "」の末尾に区切り線（---）付きで追記します。";
              els.existingBanner.classList.remove("hidden");
            } else {
              els.existingBanner.classList.add("hidden");
            }
          } else {
            els.metaBadges.classList.add("hidden");
            els.existingBanner.classList.add("hidden");
          }

          // DLP warning
          if (data.dlpWarning) {
            els.dlpBanner.textContent = "公開プロジェクト DLP 警告 (" + data.dlpWarning.rule + "): " + data.dlpWarning.reason + "。保存前にプレビューから該当箇所を削除してください。";
            els.dlpBanner.classList.remove("hidden");
          } else {
            els.dlpBanner.classList.add("hidden");
          }

          // Soft warnings
          if (data.warnings && data.warnings.length > 0) {
            els.warningsBanner.textContent = data.warnings.join(" / ");
            els.warningsBanner.classList.remove("hidden");
          } else {
            els.warningsBanner.classList.add("hidden");
          }

          renderChips(data);
        } catch (err) {
          showBanner("err", "通信エラーが発生しました");
        } finally {
          setBusy("");
        }
      }

      async function runSave() {
        var titleVal = els.title.value.trim();
        var bodyVal = els.bodyPreview.value.trim();
        var urlVal = els.url.value.trim();
        if (!urlVal) {
          showBanner("err", "URL を入力してください");
          return;
        }
        if (!bodyVal) {
          var isSupplement = Boolean(els.supplement && els.supplement.checked);
          await runPreview(!isSupplement);
          bodyVal = els.bodyPreview.value.trim();
          titleVal = els.title.value.trim();
          if (!bodyVal) {
            if (isSupplement) {
              showBanner("warn", "追記するメモ・AI 要約・関連ページ・タグのいずれかを入力してください");
            }
            return;
          }
        }

        clearBanner();
        setBusy("Cosense に保存中...");

        try {
          var payload = {
            url: urlVal,
            title: titleVal,
            body: bodyVal,
            mode: els.mode.value,
            targetTitle: els.mode.value === "append" ? (els.targetTitle.value.trim() || undefined) : undefined,
            supplementOnly: Boolean(els.supplement && els.supplement.checked)
          };
          var res = await fetch("/clip/api/save", {
            method: "POST",
            headers: csrfHeaders,
            body: JSON.stringify(payload)
          });
          var data = await res.json().catch(function () { return {}; });
          if (res.status === 401) {
            window.location.reload();
            return;
          }
          if (!res.ok) {
            showBanner("err", data.message || "保存に失敗しました (" + res.status + ")");
            return;
          }

          var isSuppSave = Boolean(els.supplement && els.supplement.checked);
          var actionMsg =
            data.status === "already_present"
              ? "すでに同じ内容が末尾に存在していたためスキップしました"
              : data.status === "deduped"
                ? "直前の保存結果（重複防止）を返しました"
                : data.action === "created"
                  ? "新規ページを作成しました"
                  : isSuppSave
                    ? "追記しました"
                    : "既存ページの下に区切り線付きで追記しました";

          els.resultCard.innerHTML = "";
          var msgDiv = document.createElement("div");
          msgDiv.className = "banner ok";
          msgDiv.style.marginBottom = "10px";
          msgDiv.textContent = actionMsg + ": " + data.title;
          els.resultCard.appendChild(msgDiv);

          var btnRow = document.createElement("div");
          btnRow.className = "row";
          var openLink = document.createElement("a");
          openLink.className = "btn primary";
          openLink.href = data.url;
          openLink.target = "_blank";
          openLink.rel = "noopener noreferrer";
          openLink.textContent = "Cosense で開く";
          btnRow.appendChild(openLink);

          var copyBtn = document.createElement("button");
          copyBtn.type = "button";
          copyBtn.textContent = "URL をコピー";
          copyBtn.addEventListener("click", function () {
            navigator.clipboard.writeText(data.url).then(function () {
              copyBtn.textContent = "コピーしました";
            });
          });
          btnRow.appendChild(copyBtn);
          els.resultCard.appendChild(btnRow);
          els.resultCard.classList.remove("hidden");
        } catch (err) {
          showBanner("err", "保存時に通信エラーが発生しました");
        } finally {
          setBusy("");
        }
      }

      els.mode.addEventListener("change", function () {
        var isAppend = els.mode.value === "append";
        els.targetTitleField.classList.toggle("hidden", !isAppend);
      });
      els.bodyPreview.addEventListener("input", function () {
        state.bodyDirty = true;
      });
      els.fetchBtn.addEventListener("click", function () {
        state.disabledInlineLinks.clear();
        state.selectedRelatedPages = null;
        if (state.lastPreview && state.lastPreview.url !== els.url.value.trim()) {
          els.title.value = "";
          els.excerpt.value = "";
        }
        runPreview(true);
      });
      els.refreshPreviewBtn.addEventListener("click", function () {
        runPreview(false);
      });
      els.autoLink.addEventListener("change", function () {
        if (els.url.value.trim()) runPreview(false);
      });
      els.summarize.addEventListener("change", function () {
        if (els.url.value.trim()) runPreview(false);
      });
      if (els.supplement) {
        els.supplement.addEventListener("change", function () {
          if (els.url.value.trim()) runPreview(false);
        });
      }
      var debounceTimer = null;
      function schedulePreviewRefresh() {
        if (state.bodyDirty || !els.url.value.trim()) return;
        if (debounceTimer) clearTimeout(debounceTimer);
        debounceTimer = setTimeout(function () {
          if (!state.bodyDirty && els.url.value.trim()) {
            runPreview(false);
          }
        }, 550);
      }
      els.note.addEventListener("input", schedulePreviewRefresh);
      els.tags.addEventListener("input", schedulePreviewRefresh);
      els.saveBtn.addEventListener("click", runSave);
      if (els.closeDetailBtn) {
        els.closeDetailBtn.addEventListener("click", function () { window.close(); });
      }
      els.logoutBtn.addEventListener("click", async function () {
        await fetch("/clip/api/logout", { method: "POST", headers: csrfHeaders }).catch(function () {});
        window.location.reload();
      });

      setupInstructions();

      // Expand small quick-save popup automatically and focus memo box if opened via "詳細・メモを追加"
      if (initial.afterQuickSave) {
        try {
          if (window.outerWidth < 560 || window.outerHeight < 560) {
            window.resizeTo(640, 680);
          }
        } catch (e) {}
        els.note.focus();
      }

      // Auto-fetch preview when opened from bookmarklet or iOS Shortcut with ?url=...
      if (initial.url) {
        runPreview(!initial.afterQuickSave);
      }
    })();
  </script>
</body>
</html>`;
}
