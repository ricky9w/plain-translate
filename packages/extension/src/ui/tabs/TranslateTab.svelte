<script lang="ts">
  import { TARGET_LANGUAGE_OPTIONS, type TranslationStyle } from "@plain-translate/shared";
  import ArrowRotateRight from "gravity-icons-svelte/icons/arrow-rotate-right";
  import Globe from "gravity-icons-svelte/icons/globe";
  import { browser } from "wxt/browser";
  import { touchGestureLabel } from "../../core/touch/gesture.js";
  import { requestOriginPermission } from "../../core/ui/permissions.js";
  import Segmented from "../components/Segmented.svelte";
  import { sendBg, store, type TabId } from "../lib/store.svelte.js";

  let { onSwitchTab }: { onSwitchTab: (tab: TabId) => void } = $props();

  let busy = $state(false);
  let errorMsg = $state<string | null>(null);
  let errorCode = $state<string | null>(null);

  const styleOptions: Array<{ value: TranslationStyle; label: string }> = [
    { value: "muted", label: "柔和" },
    { value: "border", label: "竖线" },
    { value: "dashed", label: "虚线" },
  ];

  const isActive = $derived(store.tabStatus.active);
  const progressText = $derived.by(() => {
    const s = store.tabStatus;
    if (!s.active) return "";
    if (s.total === 0) return "扫描段落中…";
    const errPart = s.failed > 0 ? ` · ${s.failed} 失败` : "";
    return `已译 ${s.done} / ${s.total} 段${errPart}`;
  });

  async function handleToggle() {
    if (busy || store.activeTabId === null) return;
    busy = true;
    errorMsg = null;
    errorCode = null;
    try {
      if (!isActive && store.activeProvider && !store.shortcut.isSafari) {
        const granted = await requestOriginPermission(
          store.activeProvider.baseUrl,
          browser.permissions,
        );
        if (!granted) {
          errorMsg = `未授予模型接口 (${store.activeProvider.name}) 的网络访问权限，请允许后重试。`;
          return;
        }
      }
      const res = await sendBg<typeof store.tabStatus>({
        type: "TOGGLE_TRANSLATE",
        tabId: store.activeTabId,
      });
      if (res.ok) {
        store.tabStatus = res.data;
      } else {
        errorMsg = res.error;
        errorCode = res.code ?? null;
      }
    } catch (err) {
      errorMsg = err instanceof Error ? err.message : String(err);
    } finally {
      busy = false;
    }
  }
</script>

<div class="stack">
  <section class="surface action-card">
    <div class="action-head">
      <div>
        <div class="row-label">{isActive ? "双语对照已开启" : "双语对照未开启"}</div>
        <div class="meta">
          {#if isActive}
            {progressText}
          {:else if store.activeProvider}
            将使用 {store.activeProvider.name} · {store.activeProvider.model}
          {:else}
            尚未配置模型，请先添加 OpenAI Compatible 接口
          {/if}
        </div>
      </div>
      {#if isActive}
        <span class="status-pill">
          <span class="spin" aria-hidden="true"></span>
          <span>运行中</span>
        </span>
      {/if}
    </div>

    <button
      type="button"
      class="btn btn-lg"
      class:btn-primary={!isActive}
      class:btn-secondary={isActive}
      disabled={busy || store.activeTabId === null}
      onclick={handleToggle}
    >
      {#if busy}
        <span class="spin" aria-hidden="true"></span>
      {:else if isActive}
        <ArrowRotateRight class="icon-sm" />
      {:else}
        <Globe class="icon-sm" />
      {/if}
      <span>{isActive ? "恢复原文" : "翻译当前页"}</span>
    </button>

    {#if errorMsg}
      <div class="banner">
        <span class="danger-text">{errorMsg}</span>
        {#if errorCode === "NO_PROVIDER"}
          <button
            type="button"
            class="btn btn-secondary btn-sm"
            onclick={() => onSwitchTab("models")}
          >
            去配置
          </button>
        {/if}
      </div>
    {/if}
  </section>

  <section class="surface">
    <div class="setting-row">
      <label class="field-label" for="pt-target-lang">目标语言</label>
      <select
        id="pt-target-lang"
        name="targetLang"
        class="select compact-select"
        value={store.config.targetLang}
        onchange={(e) => void store.setTargetLang(e.currentTarget.value)}
      >
        {#each TARGET_LANGUAGE_OPTIONS as opt (opt.value)}
          <option value={opt.value}>{opt.label}</option>
        {/each}
      </select>
    </div>

    <div class="setting-row">
      <label class="field-label" for="pt-active-provider">当前模型</label>
      <select
        id="pt-active-provider"
        name="activeProvider"
        class="select compact-select"
        value={store.activeProvider?.id ?? ""}
        disabled={store.config.providers.length === 0}
        onchange={(e) => void store.setActiveProvider(e.currentTarget.value)}
      >
        {#if store.config.providers.length === 0}
          <option value="">未配置</option>
        {:else}
          {#each store.config.providers as p (p.id)}
            <option value={p.id}>{p.name} ({p.model})</option>
          {/each}
        {/if}
      </select>
    </div>

    <div class="setting-row">
      <label class="field-label" for="pt-active-prompt">提示词</label>
      <select
        id="pt-active-prompt"
        name="activePrompt"
        class="select compact-select"
        value={store.activePrompt.id}
        onchange={(e) => void store.setActivePrompt(e.currentTarget.value)}
      >
        {#each store.allPrompts as pr (pr.id)}
          <option value={pr.id}>{pr.name}</option>
        {/each}
      </select>
    </div>

    <div class="setting-row">
      <span class="field-label">译文样式</span>
      <Segmented
        label="译文样式"
        value={store.config.translationStyle}
        options={styleOptions}
        onchange={(s) => void store.setTranslationStyle(s)}
      />
    </div>
  </section>

  <div class="hint meta">
    {#if store.touchSupported && store.touchGestureMode !== "off"}
      <span>
        触控手势：<button
          type="button"
          class="shortcut-link"
          title="修改触控手势"
          onclick={() => onSwitchTab("sync")}
        ><code>{touchGestureLabel(store.touchGestureMode)}</code></button>{#if store.touchPermissionState === "none"}
          · <button
            type="button"
            class="shortcut-link danger-text"
            onclick={() => onSwitchTab("sync")}
          >未获网站权限（去查看）</button>{:else if store.touchPermissionState === "partial"}
          · <button
            type="button"
            class="shortcut-link"
            onclick={() => onSwitchTab("sync")}
          >仅部分网站已授权</button>{:else} · 翻译脚本按需加载{/if}
      </span>
    {:else}
      <span>默认零注入，仅在触发时加载当前页脚本。</span>
      {#if store.touchSupported}
        <span>
          触控手势：<button
            type="button"
            class="shortcut-link"
            onclick={() => onSwitchTab("sync")}
          >未开启（去设置）</button>
        </span>
      {/if}
    {/if}
    {#if store.shortcut.supported}
      <span>
        快捷键：{#if store.shortcut.display}{#if store.shortcut.shortcutsUrl}<button
              type="button"
              class="shortcut-link"
              title="修改快捷键"
              onclick={() => void store.openShortcutsPage()}
            ><code>{store.shortcut.display}</code></button>{:else}<code>{store.shortcut.display}</code>{/if}{:else if store.shortcut.shortcutsUrl}<button
            type="button"
            class="shortcut-link"
            onclick={() => void store.openShortcutsPage()}
          >未设置（点击设置）</button>{:else}未设置{/if}
      </span>
    {/if}
  </div>
</div>

<style>
  .stack {
    display: flex;
    flex-direction: column;
    gap: 12px;
  }

  .action-card {
    padding: 14px;
    display: flex;
    flex-direction: column;
    gap: 12px;
  }

  .action-head {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 10px;
  }

  .compact-select {
    width: min(216px, 62%);
    min-width: 150px;
  }

  .hint {
    text-align: center;
    padding: 2px 4px;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 3px;
  }

  .hint code {
    white-space: nowrap;
  }

  .shortcut-link {
    display: inline-flex;
    align-items: center;
    color: var(--fg);
    border-radius: var(--r-sm);
    transition: opacity var(--dur-fast) var(--ease);
  }

  .shortcut-link:hover {
    opacity: 0.72;
  }
</style>
