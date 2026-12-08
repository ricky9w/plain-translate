<script lang="ts">
  import ArrowUpRightFromSquare from "gravity-icons-svelte/icons/arrow-up-right-from-square";
  import { onMount } from "svelte";
  import { browser } from "wxt/browser";
  import TabBar from "../../ui/components/TabBar.svelte";
  import { store, type TabId } from "../../ui/lib/store.svelte.js";
  import "../../ui/lib/theme.svelte.js";
  import ModelsTab from "../../ui/tabs/ModelsTab.svelte";
  import PromptsTab from "../../ui/tabs/PromptsTab.svelte";
  import SyncTab from "../../ui/tabs/SyncTab.svelte";
  import TranslateTab from "../../ui/tabs/TranslateTab.svelte";

  const params =
    typeof location !== "undefined" ? new URLSearchParams(location.search) : new URLSearchParams();
  const isFullPage = params.get("mode") === "full";
  const urlTab = params.get("tab");

  let activeTab = $state<TabId>("translate");

  onMount(() => {
    let disposed = false;

    const handleVisibility = () => {
      if (document.visibilityState === "hidden") {
        void store.flushDrafts();
      } else if (document.visibilityState === "visible") {
        void store.refreshShortcut();
        void store.refreshTouchPermission();
        void store.refreshActiveTabAndStatus();
      }
    };
    const handlePageHide = () => {
      void store.flushDrafts();
    };

    document.addEventListener("visibilitychange", handleVisibility);
    window.addEventListener("pagehide", handlePageHide);

    void store
      .init()
      .then(() => {
        if (!disposed && store.loaded) {
          activeTab = store.resolveOpeningTab(urlTab);
        }
      })
      .catch(() => {
        // Handled inside store.init() via store.initError
      });

    return () => {
      disposed = true;
      document.removeEventListener("visibilitychange", handleVisibility);
      window.removeEventListener("pagehide", handlePageHide);
      void store.flushDrafts();
    };
  });

  async function openFullPage() {
    await store.flushDrafts();
    const url = browser.runtime.getURL(`/popup.html?mode=full&tab=${encodeURIComponent(activeTab)}`);
    await browser.tabs.create({ url });
  }
</script>

<div class="shell" class:full={isFullPage}>
  <header class="topbar">
    <div class="brand">
      <h1 class="brand-title">Plain Translate</h1>
      <span class="meta">简译</span>
    </div>
    {#if !isFullPage}
      <button
        type="button"
        class="btn-icon btn-icon-sm"
        title="在完整标签页中打开"
        aria-label="在完整标签页中打开"
        onclick={openFullPage}
      >
        <ArrowUpRightFromSquare class="icon-sm" />
      </button>
    {/if}
  </header>

  <div class="nav-wrap">
    <TabBar
      active={activeTab}
      attention={store.tabAttention}
      onchange={(t) => (activeTab = t)}
    />
  </div>

  <main class="content">
    {#if store.initError && !store.loaded}
      <div class="surface init-error">
        <div class="danger-text">{store.initError}</div>
        <button
          type="button"
          class="btn btn-secondary btn-sm"
          onclick={() => {
            void store.init().then(() => {
              if (store.loaded) {
                activeTab = store.resolveOpeningTab(urlTab);
              }
            });
          }}
        >
          重试
        </button>
      </div>
    {:else if !store.loaded}
      <div class="loading-box meta">加载中…</div>
    {:else if activeTab === "translate"}
      <TranslateTab onSwitchTab={(t) => (activeTab = t)} />
    {:else if activeTab === "models"}
      <ModelsTab />
    {:else if activeTab === "prompts"}
      <PromptsTab />
    {:else}
      <SyncTab />
    {/if}
  </main>
</div>

<style>
  .shell {
    width: 390px;
    min-height: 460px;
    max-width: 100%;
    margin: 0 auto;
    display: flex;
    flex-direction: column;
    background: var(--bg);
    color: var(--fg);
  }

  .shell.full {
    width: 100%;
    max-width: 680px;
    min-height: 100dvh;
    padding-bottom: 32px;
  }

  @media (pointer: coarse) {
    .shell {
      width: 100%;
      min-width: 360px;
      min-height: 100dvh;
    }

    .shell.full {
      min-width: 0;
    }
  }

  .topbar {
    height: var(--top-h);
    padding: 0 14px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    border-bottom: 1px solid var(--border-subtle);
  }

  .brand {
    display: flex;
    align-items: baseline;
    gap: 8px;
  }

  .brand-title {
    font-size: var(--fs-title);
    font-weight: var(--fw-bold);
    letter-spacing: -0.01em;
  }

  .nav-wrap {
    padding: 10px 14px 4px;
  }

  .content {
    padding: 10px 14px 16px;
    flex: 1 1 auto;
  }

  .loading-box {
    padding: 24px 0;
    text-align: center;
  }

  .init-error {
    padding: 16px;
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 10px;
  }
</style>
