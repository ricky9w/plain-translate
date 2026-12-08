<script lang="ts">
  import Cloud from "gravity-icons-svelte/icons/cloud";
  import Cpu from "gravity-icons-svelte/icons/cpu";
  import FileText from "gravity-icons-svelte/icons/file-text";
  import Globe from "gravity-icons-svelte/icons/globe";
  import type { TabId } from "../lib/store.svelte.js";

  let {
    active,
    attention = {},
    onchange,
  }: {
    active: TabId;
    attention?: Partial<Record<TabId, boolean>>;
    onchange: (tab: TabId) => void;
  } = $props();

  const tabs: Array<{ id: TabId; label: string }> = [
    { id: "translate", label: "翻译" },
    { id: "models", label: "模型" },
    { id: "prompts", label: "提示词" },
    { id: "sync", label: "同步" },
  ];
</script>

<nav class="tabs" aria-label="功能导航">
  {#each tabs as tab (tab.id)}
    <button
      type="button"
      class="tab"
      class:is-on={active === tab.id}
      aria-current={active === tab.id ? "page" : undefined}
      onclick={() => onchange(tab.id)}
    >
      {#if tab.id === "translate"}
        <Globe class="icon-sm" />
      {:else if tab.id === "models"}
        <Cpu class="icon-sm" />
      {:else if tab.id === "prompts"}
        <FileText class="icon-sm" />
      {:else}
        <Cloud class="icon-sm" />
      {/if}
      <span>{tab.label}</span>
      {#if attention[tab.id]}
        <span class="dot" aria-label="有未保存或待处理内容"></span>
      {/if}
    </button>
  {/each}
</nav>

<style>
  .tabs {
    display: grid;
    grid-template-columns: repeat(4, minmax(0, 1fr));
    gap: 2px;
    padding: 3px;
    border-radius: var(--r-xl);
    background: var(--bg-panel);
    border: 1px solid var(--border);
  }

  .tab {
    height: var(--ctl);
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
    border-radius: var(--r-lg);
    font-size: var(--fs-meta);
    font-weight: var(--fw-medium);
    color: var(--fg-2);
    white-space: nowrap;
    transition: background-color var(--dur-fast) var(--ease), color var(--dur-fast) var(--ease);
  }

  .tab:hover {
    color: var(--fg);
  }

  .tab.is-on {
    background: var(--bg-elevated);
    color: var(--fg);
    box-shadow: var(--shadow-1);
  }
</style>
