import type { DeviceSummary } from "@plain-translate/shared";

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function layout(title: string, body: string): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta name="color-scheme" content="light dark" />
  <title>${escapeHtml(title)} · Plain Translate</title>
  <style>
    :root {
      color-scheme: light dark;
      --bg: #fcfcfc;
      --surface: #ffffff;
      --fg: #0d0d0d;
      --fg-2: #575757;
      --border: rgba(13, 13, 13, 0.12);
      --border-strong: rgba(13, 13, 13, 0.24);
      --solid: #0d0d0d;
      --solid-fg: #ffffff;
      --fill: rgba(13, 13, 13, 0.05);
      --danger: #ba2623;
      --ok: #1a9a5c;
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --bg: #121212;
        --surface: #1e1e1e;
        --fg: #f3f3f3;
        --fg-2: #a8a8a8;
        --border: rgba(255, 255, 255, 0.12);
        --border-strong: rgba(255, 255, 255, 0.24);
        --solid: #ffffff;
        --solid-fg: #0d0d0d;
        --fill: rgba(255, 255, 255, 0.07);
        --danger: #ff8583;
        --ok: #40c977;
      }
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      min-height: 100dvh;
      font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", system-ui, sans-serif;
      background: var(--bg);
      color: var(--fg);
      display: flex;
      justify-content: center;
      padding: 32px 16px;
      font-size: 14px;
      line-height: 1.5;
    }
    .wrap { width: 100%; max-width: 520px; display: flex; flex-direction: column; gap: 16px; }
    .head { display: flex; justify-content: space-between; align-items: baseline; gap: 12px; }
    h1 { margin: 0; font-size: 18px; font-weight: 600; }
    .meta { color: var(--fg-2); font-size: 12px; }
    .card { background: var(--surface); border: 1px solid var(--border); border-radius: 12px; padding: 16px; display: flex; flex-direction: column; gap: 14px; }
    .field { display: flex; flex-direction: column; gap: 6px; }
    label { font-size: 12px; font-weight: 500; color: var(--fg-2); }
    input {
      height: 38px;
      padding: 0 12px;
      border-radius: 8px;
      border: 1px solid var(--border-strong);
      background: var(--bg);
      color: var(--fg);
      font-size: 15px;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    }
    .btn {
      height: 36px;
      padding: 0 16px;
      border-radius: 999px;
      border: 1px solid transparent;
      background: var(--solid);
      color: var(--solid-fg);
      font-size: 13px;
      font-weight: 500;
      cursor: pointer;
    }
    .btn-ghost {
      background: transparent;
      color: var(--danger);
      border-color: var(--border);
      height: 30px;
      padding: 0 12px;
      font-size: 12px;
    }
    .banner { padding: 10px 12px; border-radius: 8px; background: var(--fill); font-size: 13px; }
    .err { color: var(--danger); }
    .ok { color: var(--ok); }
    .row { display: flex; justify-content: space-between; align-items: center; gap: 12px; padding: 10px 0; border-bottom: 1px solid var(--border); }
    .row:last-child { border-bottom: 0; padding-bottom: 0; }
    .row:first-child { padding-top: 0; }
    a { color: var(--fg-2); text-decoration: none; font-size: 12px; }
    a:hover { color: var(--fg); }
  </style>
</head>
<body>
  <main class="wrap">
    ${body}
  </main>
</body>
</html>`;
}

export function renderPairPage(options: {
  authMode: "access" | "passphrase";
  email?: string;
  code: string;
  deviceName?: string;
  error?: string;
  approvedDevice?: string;
}): string {
  const header = `
    <div class="head">
      <div>
        <h1>设备配对 · Plain Translate</h1>
        <div class="meta">${
          options.authMode === "access"
            ? `Cloudflare Access${options.email ? ` (${escapeHtml(options.email)})` : ""}`
            : "管理口令模式"
        }</div>
      </div>
      <a href="/admin">设备管理</a>
    </div>
  `;

  if (options.approvedDevice) {
    return layout(
      "配对成功",
      `${header}
      <section class="card">
        <div class="banner ok">已批准设备「${escapeHtml(options.approvedDevice)}」。请返回扩展页面，设备将在数秒内完成连接。</div>
      </section>`,
    );
  }

  const deviceNotice = options.deviceName
    ? `<div class="banner">待批准设备：<strong>${escapeHtml(options.deviceName)}</strong></div>`
    : `<div class="meta">请输入扩展内显示的 6 位配对码以签发设备同步令牌。</div>`;

  const errorBlock = options.error ? `<div class="banner err">${escapeHtml(options.error)}</div>` : "";

  const passphraseField =
    options.authMode === "passphrase"
      ? `<div class="field">
          <label for="passphrase">管理口令</label>
          <input id="passphrase" name="passphrase" type="password" required autocomplete="current-password" />
        </div>`
      : "";

  return layout(
    "设备配对",
    `${header}
    <section class="card">
      ${deviceNotice}
      ${errorBlock}
      <form method="post" action="/pair" style="display:flex;flex-direction:column;gap:14px;">
        <div class="field">
          <label for="code">配对码</label>
          <input id="code" name="code" type="text" value="${escapeHtml(options.code)}" placeholder="ABC-DEF" required autocomplete="off" />
        </div>
        ${passphraseField}
        <button class="btn" type="submit">批准此设备</button>
      </form>
    </section>`,
  );
}

export function renderAdminUnlockPage(error?: string): string {
  return layout(
    "管理解锁",
    `<div class="head">
      <h1>设备管理 · Plain Translate</h1>
      <a href="/pair">设备配对</a>
    </div>
    <section class="card">
      ${error ? `<div class="banner err">${escapeHtml(error)}</div>` : ""}
      <form method="post" action="/admin/unlock" style="display:flex;flex-direction:column;gap:14px;">
        <div class="field">
          <label for="passphrase">输入管理口令</label>
          <input id="passphrase" name="passphrase" type="password" required autocomplete="current-password" />
        </div>
        <button class="btn" type="submit">进入管理页</button>
      </form>
    </section>`,
  );
}

export function renderAdminPage(options: {
  authMode: "access" | "passphrase";
  email?: string;
  revision: number;
  updatedAt: number | null;
  devices: DeviceSummary[];
}): string {
  const rows =
    options.devices.length === 0
      ? `<div class="meta">暂无已配对设备。</div>`
      : options.devices
          .map((d) => {
            const revoked = d.revokedAt !== null;
            const lastSeen = new Date(d.lastSeenAt).toISOString().replace("T", " ").slice(0, 19);
            return `<div class="row">
              <div>
                <div style="font-weight:500">${escapeHtml(d.name)} ${revoked ? `<span class="meta">(已撤销)</span>` : ""}</div>
                <div class="meta">最近活跃: ${escapeHtml(lastSeen)} UTC</div>
              </div>
              ${
                revoked
                  ? ""
                  : `<form method="post" action="/admin/revoke" style="margin:0">
                      <input type="hidden" name="deviceId" value="${escapeHtml(d.id)}" />
                      <button class="btn btn-ghost" type="submit">撤销</button>
                    </form>`
              }
            </div>`;
          })
          .join("");

  return layout(
    "设备管理",
    `<div class="head">
      <div>
        <h1>设备管理 · Plain Translate</h1>
        <div class="meta">配置版本 r${options.revision}${options.email ? ` · ${escapeHtml(options.email)}` : ""}</div>
      </div>
      <a href="/pair">配对新设备</a>
    </div>
    <section class="card">${rows}</section>`,
  );
}
