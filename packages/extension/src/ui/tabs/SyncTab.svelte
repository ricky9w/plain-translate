<script lang="ts">
  import { normalizeSyncOrigin, type TouchGestureMode } from "@plain-translate/shared";
  import ArrowUpRightFromSquare from "gravity-icons-svelte/icons/arrow-up-right-from-square";
  import CloudCheck from "gravity-icons-svelte/icons/cloud-check";
  import { browser } from "wxt/browser";
  import { isSameOriginVerifyUrl } from "../../core/sync/client.js";
  import type { PairPollResult } from "../../core/sync/pair-flow.js";
  import type { SyncConnectDraftFields } from "../../core/ui/draft-machine.js";
  import { requestOriginPermission } from "../../core/ui/permissions.js";
  import { touchGestureLabel } from "../../core/touch/gesture.js";
  import type { ThemeMode } from "../../shared/storage.js";
  import Segmented from "../components/Segmented.svelte";
  import { sendBg, store } from "../lib/store.svelte.js";
  import { theme } from "../lib/theme.svelte.js";

  const syncBaseline = $derived<SyncConnectDraftFields>({
    workerUrl: store.syncMeta.workerUrl,
    deviceName: store.syncMeta.deviceName,
  });

  let prevBaselineUrl = store.syncMeta.workerUrl;
  let prevBaselineDevice = store.syncMeta.deviceName;
  let workerUrlInput = $state(store.drafts.sync?.workerUrl ?? store.syncMeta.workerUrl);
  let deviceNameInput = $state(store.drafts.sync?.deviceName ?? store.syncMeta.deviceName);
  let busy = $state(false);
  let confirmDisconnect = $state(false);
  let conflictState = $state<{ remoteRev: number } | null>(null);
  let feedback = $state<{ tone: "ok" | "err" | "info"; text: string } | null>(null);

  const isConnected = $derived(Boolean(store.syncMeta.workerUrl && store.syncMeta.deviceToken));

  $effect(() => {
    const nextUrl = syncBaseline.workerUrl;
    const nextDevice = syncBaseline.deviceName;
    if (nextUrl === prevBaselineUrl && nextDevice === prevBaselineDevice) return;
    prevBaselineUrl = nextUrl;
    prevBaselineDevice = nextDevice;
    if (!store.drafts.sync) {
      workerUrlInput = nextUrl;
      deviceNameInput = nextDevice;
    }
  });

  const themeOptions = $derived([
    { value: "system" as ThemeMode, label: `自动 (${theme.systemDark ? "深色" : "浅色"})` },
    { value: "light" as ThemeMode, label: "浅色" },
    { value: "dark" as ThemeMode, label: "深色" },
  ]);

  const touchGestureOptions: Array<{ value: TouchGestureMode; label: string }> = [
    { value: "off", label: "关闭" },
    { value: "three-finger", label: "三指轻点" },
    { value: "four-finger", label: "四指轻点" },
  ];

  const touchGestureDesc = $derived.by(() => {
    if (store.touchGestureMode === "off") {
      return "默认零注入。开启后可轻点网页切换翻译与恢复原文。";
    }
    const label = touchGestureLabel(store.touchGestureMode);
    if (store.touchPermissionState === "all") {
      return `在网页上${label}切换翻译（所有网站已授权）。`;
    }
    if (store.touchPermissionState === "partial") {
      return store.shortcut.isSafari
        ? `在网页上${label}切换翻译；当前仅对部分已授权网站生效，如需全站生效请在 Safari 扩展设置中允许「所有网站」。`
        : `在网页上${label}切换翻译；当前仅对部分已授权网站生效，如需全站生效请在浏览器扩展设置中允许访问所有网站。`;
    }
    if (store.touchPermissionState === "none") {
      return `在网页上${label}切换翻译。`;
    }
    return store.shortcut.isSafari
      ? `在网页上${label}切换翻译；需在 Safari 扩展设置中允许访问网站。`
      : `在网页上${label}切换翻译；需在浏览器扩展设置中允许访问网站。`;
  });

  const touchPermissionMissing = $derived(
    store.touchGestureMode !== "off" && store.touchPermissionState === "none",
  );

  function syncInputDraft(immediate = false) {
    if (isConnected || store.pendingPair) {
      store.setSyncDraft(null, immediate);
      return;
    }
    store.setSyncDraft(
      {
        workerUrl: workerUrlInput,
        deviceName: deviceNameInput,
        baseline: { ...syncBaseline },
      },
      immediate,
    );
  }

  function formatTime(ms: number | null): string {
    if (!ms) return "从未同步";
    const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
    if (diffSec < 60) return "刚刚";
    if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前`;
    if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} 小时前`;
    return new Date(ms).toLocaleDateString();
  }

  $effect(() => {
    if (!store.pendingPair) return;
    // Wake background poller and check immediately when popup opens
    void pollOnce(true);
  });

  async function requestWorkerPermission(url: string): Promise<boolean> {
    return requestOriginPermission(url, browser.permissions);
  }

  async function handleStartPair() {
    if (busy) return;
    const origin = normalizeSyncOrigin(workerUrlInput);
    if (!origin) {
      feedback = {
        tone: "err",
        text: "请输入有效的 HTTPS Worker 地址，例如 https://sync.example.com（本机调试允许 http://localhost）",
      };
      return;
    }

    busy = true;
    feedback = null;
    conflictState = null;
    syncInputDraft(true);

    try {
      const permPromise = requestWorkerPermission(origin);
      await store.flushDrafts();
      const granted = await permPromise;
      if (!granted) {
        feedback = { tone: "err", text: "需要授予该 Worker 域名的访问权限才能连接同步服务。" };
        return;
      }
      const res = await sendBg<{
        pairId: string;
        userCode: string;
        verifyUrl: string;
        expiresAt: number;
      }>({
        type: "SYNC_START_PAIR",
        workerUrl: origin,
        deviceName: deviceNameInput.trim(),
      });
      if (!res.ok) {
        feedback = { tone: "err", text: res.error };
      } else {
        store.setSyncDraft(null, true);
        feedback = { tone: "info", text: "已打开配对页面，请在网页端完成验证并点击批准。" };
      }
    } catch (err) {
      feedback = { tone: "err", text: err instanceof Error ? err.message : String(err) };
    } finally {
      busy = false;
    }
  }

  async function pollOnce(silent = false) {
    try {
      const res = await sendBg<PairPollResult>({ type: "SYNC_POLL_PAIR" });
      if (!res.ok) {
        if (!silent) feedback = { tone: "err", text: res.error };
        return;
      }
      if (res.data.status === "approved") {
        store.setSyncDraft(null, true);
        const name = res.data.deviceName || "本机";
        const fp = res.data.firstPull;
        if (fp.status === "pulled") {
          feedback = { tone: "ok", text: `设备「${name}」配对成功，已自动拉取云端配置 (r${fp.revision})。` };
        } else if (fp.status === "skipped_local_non_empty") {
          feedback = {
            tone: "info",
            text: `设备「${name}」配对成功。云端已有配置 (r${fp.remoteRevision})，因本机已有配置未自动覆盖，请手动选择拉取或推送。`,
          };
        } else {
          feedback = { tone: "ok", text: `设备「${name}」配对成功。` };
        }
      } else if (res.data.status === "expired") {
        if (!silent) feedback = { tone: "err", text: "配对已过期，请重新发起。" };
      }
    } catch (err) {
      if (!silent) {
        feedback = { tone: "err", text: err instanceof Error ? err.message : String(err) };
      }
    }
  }

  async function handlePull(force = false) {
    if (busy) return;
    busy = true;
    feedback = null;
    conflictState = null;
    try {
      const res = await sendBg<{ revision: number; unchanged?: boolean }>({
        type: "SYNC_PULL",
        force,
      });
      if (res.ok) {
        feedback = {
          tone: "ok",
          text: res.data.unchanged
            ? `已是最新配置 (r${res.data.revision})`
            : `已拉取配置 (r${res.data.revision})`,
        };
      } else {
        feedback = { tone: "err", text: res.error };
      }
    } catch (err) {
      feedback = { tone: "err", text: err instanceof Error ? err.message : String(err) };
    } finally {
      busy = false;
    }
  }

  async function handlePush(force = false) {
    if (busy) return;
    busy = true;
    feedback = null;
    conflictState = null;
    try {
      const res = await sendBg<{ revision: number }>({
        type: "SYNC_PUSH",
        force,
      });
      if (res.ok) {
        feedback = { tone: "ok", text: `已加密推送至云端 (r${res.data.revision})` };
      } else if (res.code === "CONFLICT" && res.conflict) {
        conflictState = { remoteRev: res.conflict.revision };
        feedback = { tone: "err", text: res.error };
      } else {
        feedback = { tone: "err", text: res.error };
      }
    } catch (err) {
      feedback = { tone: "err", text: err instanceof Error ? err.message : String(err) };
    } finally {
      busy = false;
    }
  }

  async function handleDisconnect() {
    busy = true;
    confirmDisconnect = false;
    conflictState = null;
    try {
      await sendBg({ type: "SYNC_DISCONNECT" });
      feedback = { tone: "info", text: "已断开同步并撤销本机令牌。" };
    } finally {
      busy = false;
    }
  }
</script>

<div class="stack">
  {#if store.pendingPair}
    <section class="surface card">
      <div class="group-head">
        <div class="row-label">等待批准配对</div>
        <span class="status-pill"><span class="spin" aria-hidden="true"></span><span>等待中</span></span>
      </div>
      <div class="code-display mono selectable">{store.pendingPair.userCode}</div>
      <div class="meta">请在已打开的批准页核对上方配对码并点击「批准此设备」。</div>
      <div class="btn-row">
        <button
          type="button"
          class="btn btn-secondary btn-sm"
          onclick={() => {
            const pending = store.pendingPair;
            if (pending && isSameOriginVerifyUrl(pending.verifyUrl, pending.workerUrl)) {
              void browser.tabs.create({ url: pending.verifyUrl });
            } else {
              feedback = { tone: "err", text: "配对跳转地址异常，请取消后重新发起配对。" };
            }
          }}
        >
          <ArrowUpRightFromSquare class="icon-sm" />
          <span>重新打开批准页</span>
        </button>
        <button type="button" class="btn btn-primary btn-sm" onclick={() => void pollOnce(false)}>
          检查状态
        </button>
        <button
          type="button"
          class="btn btn-ghost btn-sm"
          onclick={() => void sendBg({ type: "SYNC_CANCEL_PAIR" })}
        >
          取消
        </button>
      </div>
    </section>
  {:else if isConnected}
    <section class="surface card">
      <div class="group-head">
        <div class="title-line">
          <CloudCheck class="icon-sm" />
          <span class="row-label">已连接同步服务</span>
        </div>
        <span class="status-pill mono">r{store.syncMeta.revision}</span>
      </div>

      <div class="meta mono truncate">{store.syncMeta.workerUrl}</div>
      <div class="meta">
        设备：{store.syncMeta.deviceName || "当前浏览器"} · 上次同步：{formatTime(store.syncMeta.lastSyncAt)}
      </div>

      <div class="btn-row">
        <button type="button" class="btn btn-secondary btn-sm" disabled={busy} onclick={() => void handlePull(false)}>
          拉取远端
        </button>
        <button type="button" class="btn btn-primary btn-sm" disabled={busy} onclick={() => void handlePush(false)}>
          推送本地
        </button>
        <button
          type="button"
          class="btn btn-ghost btn-sm"
          onclick={() => void browser.tabs.create({ url: `${store.syncMeta.workerUrl}/admin` })}
        >
          设备管理
        </button>
      </div>

      {#if conflictState}
        <div class="conflict-box">
          <div class="danger-text">版本冲突：远端为 r{conflictState.remoteRev}。请选择覆盖方向：</div>
          <div class="btn-row">
            <button type="button" class="btn btn-secondary btn-sm" disabled={busy} onclick={() => void handlePull(true)}>
              拉取远端覆盖本地
            </button>
            <button type="button" class="btn btn-danger btn-sm" disabled={busy} onclick={() => void handlePush(true)}>
              强制推送本地
            </button>
          </div>
        </div>
      {/if}

      <div class="disconnect-row">
        {#if confirmDisconnect}
          <span class="danger-text">确认撤销本机同步令牌？</span>
          <div class="btn-row">
            <button type="button" class="btn btn-danger btn-sm" disabled={busy} onclick={handleDisconnect}>
              确认断开
            </button>
            <button type="button" class="btn btn-secondary btn-sm" onclick={() => (confirmDisconnect = false)}>
              取消
            </button>
          </div>
        {:else}
          <button type="button" class="btn btn-ghost btn-sm" onclick={() => (confirmDisconnect = true)}>
            断开此设备
          </button>
        {/if}
      </div>
    </section>
  {:else}
    <section class="surface card">
      <div>
        <h2 class="group-title">连接自部署 Cloudflare Sync</h2>
        <div class="meta">在服务端批准后签发独立设备令牌，配置与 API Key 将加密同步至你的 D1。</div>
      </div>

      <div class="field">
        <label class="field-label" for="sync-url">Worker 地址</label>
        <input
          id="sync-url"
          class="input mono"
          type="url"
          autocomplete="off"
          autocorrect="off"
          autocapitalize="none"
          spellcheck={false}
          placeholder="https://sync.yourdomain.com"
          bind:value={workerUrlInput}
          oninput={() => syncInputDraft(false)}
          onblur={() => syncInputDraft(true)}
        />
      </div>

      <div class="field">
        <label class="field-label" for="sync-dev">设备名称（可选）</label>
        <input
          id="sync-dev"
          class="input"
          placeholder="例如 MacBook Chrome / iPhone Safari"
          bind:value={deviceNameInput}
          oninput={() => syncInputDraft(false)}
          onblur={() => syncInputDraft(true)}
        />
      </div>

      <div class="btn-row">
        <button type="button" class="btn btn-primary btn-sm" disabled={busy} onclick={handleStartPair}>
          连接并配对
        </button>
      </div>
    </section>
  {/if}

  {#if feedback}
    <div
      class="banner"
      class:ok-text={feedback.tone === "ok"}
      class:danger-text={feedback.tone === "err"}
    >
      <span>{feedback.text}</span>
      <button type="button" class="btn btn-ghost btn-sm" onclick={() => (feedback = null)}>关闭</button>
    </div>
  {/if}

  <section class="group">
    <div class="group-head">
      <h2 class="group-title">本机设置</h2>
    </div>
    <div class="surface">
      <div class="setting-row">
        <div>
          <div class="row-label">界面主题</div>
          <div class="meta">仅对当前设备生效</div>
        </div>
        <Segmented
          label="界面主题"
          value={theme.mode}
          options={themeOptions}
          onchange={(m) => void theme.setMode(m)}
        />
      </div>
      {#if store.touchSupported}
        <div class="setting-row-stack">
          <div class="row-label">触控手势</div>
          <Segmented
            label="触控手势"
            value={store.touchGestureMode}
            options={touchGestureOptions}
            fullWidth
            onchange={(m) => void store.setTouchGestureMode(m)}
          />
          <div class="meta">{touchGestureDesc}</div>
          {#if touchPermissionMissing}
            <div class="danger-text">
              {#if store.shortcut.isSafari}
                已开启，但未获网站访问权限，新页面不会生效。请在「设置 &gt; App &gt; Safari 浏览器 &gt; 扩展 &gt; Plain Translate」中允许访问「所有网站」。
              {:else}
                已开启，但未获网站访问权限，新页面不会生效。
                <button
                  type="button"
                  class="btn btn-secondary btn-sm"
                  style="margin-left: 6px;"
                  onclick={() => void store.requestTouchWebsiteAccess()}
                >
                  重新授权
                </button>
              {/if}
            </div>
          {/if}
          {#if store.touchGestureError}
            <div class="danger-text">{store.touchGestureError}</div>
          {/if}
        </div>
      {/if}
      {#if store.shortcut.supported}
        <div class="setting-row">
          <div>
            <div class="row-label">翻译快捷键</div>
            <div class="meta">
              {#if store.shortcut.shortcutsUrl}
                切换翻译与恢复原文，由浏览器管理
              {:else}
                可在系统或浏览器快捷键设置中更改
              {/if}
            </div>
          </div>
          <div class="shortcut-ctl">
            {#if store.shortcut.display}
              <code>{store.shortcut.display}</code>
            {:else}
              <span class="meta">未设置</span>
            {/if}
            {#if store.shortcut.shortcutsUrl}
              <button
                type="button"
                class="btn btn-secondary btn-sm"
                onclick={() => void store.openShortcutsPage()}
              >
                {store.shortcut.display ? "修改" : "去设置"}
              </button>
            {/if}
          </div>
        </div>
      {/if}
    </div>
  </section>
</div>

<style>
  .stack {
    display: flex;
    flex-direction: column;
    gap: 14px;
  }

  .card {
    padding: 14px;
    display: flex;
    flex-direction: column;
    gap: 10px;
  }

  .title-line {
    display: flex;
    align-items: center;
    gap: 6px;
  }

  .code-display {
    font-size: 22px;
    font-weight: var(--fw-bold);
    letter-spacing: 0.12em;
    text-align: center;
    padding: 10px;
    border-radius: var(--r-lg);
    background: var(--code-bg);
  }

  .btn-row {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
  }

  .conflict-box {
    padding: 10px;
    border-radius: var(--r-lg);
    background: var(--fill);
    display: flex;
    flex-direction: column;
    gap: 8px;
  }

  .disconnect-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding-top: 6px;
    border-top: 1px solid var(--border-subtle);
  }

  .shortcut-ctl {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    flex: none;
  }

  .setting-row-stack {
    display: flex;
    flex-direction: column;
    align-items: stretch;
    gap: 8px;
    padding: 10px 12px;
    border-bottom: 1px solid var(--border-subtle);
  }

  .setting-row-stack:last-child {
    border-bottom: 0;
  }

  .truncate {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
</style>
