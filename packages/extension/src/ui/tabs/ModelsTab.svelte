<script lang="ts">
  import { normalizeBaseUrl, normalizeOrigin, type ProviderConfig } from "@plain-translate/shared";
  import Check from "gravity-icons-svelte/icons/check";
  import ChevronDown from "gravity-icons-svelte/icons/chevron-down";
  import ChevronUp from "gravity-icons-svelte/icons/chevron-up";
  import Eye from "gravity-icons-svelte/icons/eye";
  import EyeSlash from "gravity-icons-svelte/icons/eye-slash";
  import Pencil from "gravity-icons-svelte/icons/pencil";
  import Plus from "gravity-icons-svelte/icons/plus";
  import TrashBin from "gravity-icons-svelte/icons/trash-bin";
  import { browser } from "wxt/browser";
  import type { ModelDraft, ModelDraftFields } from "../../core/ui/draft-machine.js";
  import { requestOriginPermission } from "../../core/ui/permissions.js";
  import { sendBg, store } from "../lib/store.svelte.js";

  interface DraftProvider extends ModelDraftFields {
    mode: "create" | "edit";
    id: string;
    baseline: ModelDraftFields;
  }

  function restoreInitialEditing(): { draft: DraftProvider | null; advanced: boolean } {
    const d = store.drafts.models;
    if (!d) return { draft: null, advanced: false };
    return {
      draft: {
        mode: d.mode,
        id: d.id,
        name: d.name,
        baseUrl: d.baseUrl,
        apiKey: d.apiKey,
        model: d.model,
        temperature: d.temperature,
        maxConcurrency: d.maxConcurrency,
        maxBatchChars: d.maxBatchChars,
        baseline: { ...d.baseline },
      },
      advanced: d.showAdvanced,
    };
  }

  const initial = restoreInitialEditing();

  let editing = $state<DraftProvider | null>(initial.draft);
  let showKey = $state(false);
  let showAdvanced = $state(initial.advanced);
  let confirmDeleteId = $state<string | null>(null);
  let testingId = $state<string | null>(null);
  let testFeedback = $state<{ tone: "ok" | "err" | "info"; text: string } | null>(null);
  let formError = $state<string | null>(null);

  function toSessionDraft(d: DraftProvider): Omit<ModelDraft, "updatedAt"> {
    return {
      mode: d.mode,
      id: d.id,
      name: d.name,
      baseUrl: d.baseUrl,
      apiKey: d.apiKey,
      model: d.model,
      temperature: d.temperature,
      maxConcurrency: d.maxConcurrency,
      maxBatchChars: d.maxBatchChars,
      showAdvanced,
      baseline: { ...d.baseline },
    };
  }

  function syncDraft(immediate = false) {
    if (!editing) {
      store.setModelDraft(null, immediate);
      return;
    }
    store.setModelDraft(toSessionDraft(editing), immediate);
  }

  function openNew() {
    formError = null;
    testFeedback = null;
    showKey = false;
    showAdvanced = false;
    const baseline: ModelDraftFields = {
      name: "",
      baseUrl: "https://api.openai.com/v1",
      apiKey: "",
      model: "gpt-4o-mini",
      temperature: "0.2",
      maxConcurrency: "3",
      maxBatchChars: "2000",
    };
    editing = {
      mode: "create",
      id: `p_${crypto.randomUUID().slice(0, 8)}`,
      ...baseline,
      baseline: { ...baseline },
    };
    store.setModelDraft(null, true);
  }

  function openEdit(p: ProviderConfig) {
    formError = null;
    testFeedback = null;
    showKey = false;
    showAdvanced = false;
    const baseline: ModelDraftFields = {
      name: p.name,
      baseUrl: p.baseUrl,
      apiKey: p.apiKey,
      model: p.model,
      temperature: p.temperature !== undefined ? String(p.temperature) : "0.2",
      maxConcurrency: String(p.maxConcurrency),
      maxBatchChars: String(p.maxBatchChars),
    };
    editing = {
      mode: "edit",
      id: p.id,
      ...baseline,
      baseline: { ...baseline },
    };
    store.setModelDraft(null, true);
  }

  function cancelEdit() {
    editing = null;
    formError = null;
    testFeedback = null;
    store.setModelDraft(null, true);
  }

  function buildProviderFromDraft(d: DraftProvider): ProviderConfig | null {
    const name = d.name.trim();
    const baseUrl = normalizeBaseUrl(d.baseUrl);
    const model = d.model.trim();
    const origin = normalizeOrigin(baseUrl);
    if (!name || !origin || !model) {
      formError = "请填写名称、有效的 http(s) Base URL 以及 Model ID。";
      return null;
    }

    const tempStr = d.temperature.trim();
    const temp = tempStr !== "" ? Number(tempStr) : Number.NaN;
    const concurrency = Math.min(10, Math.max(1, Math.round(Number(d.maxConcurrency) || 3)));
    const batchChars = Math.min(12000, Math.max(300, Math.round(Number(d.maxBatchChars) || 2000)));
    const existingCustomHeaders =
      d.mode === "edit"
        ? store.config.providers.find((p) => p.id === d.id)?.customHeaders
        : undefined;

    return {
      id: d.id,
      name,
      baseUrl,
      apiKey: d.apiKey.trim(),
      model,
      ...(Number.isFinite(temp) && temp >= 0 && temp <= 2 ? { temperature: temp } : {}),
      maxConcurrency: concurrency,
      maxBatchChars: batchChars,
      ...(existingCustomHeaders ? { customHeaders: existingCustomHeaders } : {}),
    };
  }

  async function requestEndpointPermission(baseUrl: string): Promise<boolean> {
    return requestOriginPermission(baseUrl, browser.permissions);
  }

  async function handleSave() {
    if (!editing) return;
    formError = null;
    const built = buildProviderFromDraft(editing);
    if (!built) return;

    // Start permission request synchronously in click handler (user gesture),
    // then persist provider & clear draft BEFORE awaiting permission prompt in case popup closes.
    const permPromise = requestEndpointPermission(built.baseUrl);
    await store.upsertProvider(built);
    store.setModelDraft(null, true);
    editing = null;
    const granted = await permPromise;
    if (!granted && !store.shortcut.isSafari) {
      testFeedback = {
        tone: "err",
        text: "配置已保存，但未授予该接口域名的访问权限，点击「测试」或「翻译」时可重新授权。",
      };
    }
  }

  async function handleTest(provider: ProviderConfig) {
    testingId = provider.id;
    testFeedback = { tone: "info", text: "正在测试连接…" };
    syncDraft(true);
    try {
      const permPromise = requestEndpointPermission(provider.baseUrl);
      await store.flushDrafts();
      const granted = await permPromise;
      if (!granted && !store.shortcut.isSafari) {
        testFeedback = { tone: "err", text: "未授予该模型接口域名的网络访问权限，请允许后重试。" };
        return;
      }
      const res = await sendBg<
        { ok: true; latencyMs: number; model: string } | { ok: false; error: string }
      >(
        {
          type: "TEST_PROVIDER",
          provider,
        },
        { timeoutMs: 25_000 },
      );
      if (!res.ok) {
        testFeedback = { tone: "err", text: res.error };
      } else if (res.data.ok) {
        testFeedback = { tone: "ok", text: `连接正常 · ${res.data.latencyMs}ms (${res.data.model})` };
      } else {
        testFeedback = { tone: "err", text: res.data.error };
      }
    } catch (err) {
      testFeedback = { tone: "err", text: err instanceof Error ? err.message : String(err) };
    } finally {
      testingId = null;
    }
  }
</script>

<div class="stack">
  {#if editing}
    <section class="surface form-card">
      <div class="group-head">
        <h2 class="group-title">配置模型接口</h2>
        <button type="button" class="btn btn-ghost btn-sm" onclick={cancelEdit}>取消</button>
      </div>

      <div class="field">
        <label class="field-label" for="m-name">显示名称</label>
        <input
          id="m-name"
          class="input"
          placeholder="例如 DeepSeek / 本地 Ollama"
          bind:value={editing.name}
          oninput={() => syncDraft(false)}
          onblur={() => syncDraft(true)}
        />
      </div>

      <div class="field">
        <label class="field-label" for="m-url">Endpoint Base URL</label>
        <input
          id="m-url"
          class="input mono"
          type="url"
          autocomplete="off"
          autocorrect="off"
          autocapitalize="none"
          spellcheck={false}
          placeholder="https://api.openai.com/v1"
          bind:value={editing.baseUrl}
          oninput={() => syncDraft(false)}
          onblur={() => syncDraft(true)}
        />
      </div>

      <div class="field">
        <label class="field-label" for="m-key">API Key</label>
        <div class="input-row">
          <input
            id="m-key"
            class="input mono"
            type={showKey ? "text" : "password"}
            autocomplete="new-password"
            autocorrect="off"
            autocapitalize="none"
            spellcheck={false}
            data-1p-ignore="true"
            placeholder="sk-...（本地模型可留空）"
            bind:value={editing.apiKey}
            oninput={() => syncDraft(false)}
            onblur={() => syncDraft(true)}
          />
          <button
            type="button"
            class="btn-icon"
            aria-label={showKey ? "隐藏 API Key" : "显示 API Key"}
            onclick={() => (showKey = !showKey)}
          >
            {#if showKey}
              <EyeSlash class="icon-sm" />
            {:else}
              <Eye class="icon-sm" />
            {/if}
          </button>
        </div>
      </div>

      <div class="field">
        <label class="field-label" for="m-model">Model ID</label>
        <input
          id="m-model"
          class="input mono"
          autocomplete="off"
          autocorrect="off"
          autocapitalize="none"
          spellcheck={false}
          placeholder="gpt-4o-mini"
          bind:value={editing.model}
          oninput={() => syncDraft(false)}
          onblur={() => syncDraft(true)}
        />
      </div>

      <button
        type="button"
        class="adv-toggle meta"
        onclick={() => {
          showAdvanced = !showAdvanced;
          syncDraft(true);
        }}
      >
        <span>高级参数（并发、Batch、Temperature）</span>
        {#if showAdvanced}
          <ChevronUp class="icon-sm" />
        {:else}
          <ChevronDown class="icon-sm" />
        {/if}
      </button>

      {#if showAdvanced}
        <div class="adv-grid">
          <div class="field">
            <label class="field-label" for="m-temp">Temperature</label>
            <input
              id="m-temp"
              class="input mono"
              type="number"
              step="0.05"
              min="0"
              max="2"
              bind:value={editing.temperature}
              oninput={() => syncDraft(false)}
              onblur={() => syncDraft(true)}
            />
          </div>
          <div class="field">
            <label class="field-label" for="m-conc">并发数</label>
            <input
              id="m-conc"
              class="input mono"
              type="number"
              min="1"
              max="10"
              bind:value={editing.maxConcurrency}
              oninput={() => syncDraft(false)}
              onblur={() => syncDraft(true)}
            />
          </div>
          <div class="field">
            <label class="field-label" for="m-chars">Batch 字符上限</label>
            <input
              id="m-chars"
              class="input mono"
              type="number"
              min="300"
              max="12000"
              step="100"
              bind:value={editing.maxBatchChars}
              oninput={() => syncDraft(false)}
              onblur={() => syncDraft(true)}
            />
          </div>
        </div>
      {/if}

      {#if formError}
        <div class="danger-text">{formError}</div>
      {/if}
      {#if testFeedback}
        <div
          class="meta"
          class:ok-text={testFeedback.tone === "ok"}
          class:danger-text={testFeedback.tone === "err"}
        >
          {testFeedback.text}
        </div>
      {/if}

      <div class="form-actions">
        <button
          type="button"
          class="btn btn-secondary btn-sm"
          disabled={testingId === editing.id}
          onclick={() => {
            formError = null;
            const built = editing ? buildProviderFromDraft(editing) : null;
            if (built) void handleTest(built);
          }}
        >
          测试连接
        </button>
        <button type="button" class="btn btn-primary btn-sm" onclick={handleSave}>保存</button>
      </div>
    </section>
  {:else}
    <div class="group">
      <div class="group-head">
        <div>
          <h2 class="group-title">OpenAI Compatible 接口</h2>
          <div class="meta">凭据仅本地保存，连接同步后加密存至你的 Cloudflare D1。</div>
        </div>
        <button type="button" class="btn btn-primary btn-sm" onclick={openNew}>
          <Plus class="icon-sm" />
          <span>添加</span>
        </button>
      </div>

      {#if testFeedback}
        <div
          class="banner"
          class:ok-text={testFeedback.tone === "ok"}
          class:danger-text={testFeedback.tone === "err"}
        >
          <span>{testFeedback.text}</span>
          <button type="button" class="btn btn-ghost btn-sm" onclick={() => (testFeedback = null)}>关闭</button>
        </div>
      {/if}

      <div class="surface">
        {#if store.config.providers.length === 0}
          <div class="empty-row meta">尚未添加模型配置。</div>
        {:else}
          {#each store.config.providers as p (p.id)}
            {@const isCurrent = store.activeProvider?.id === p.id}
            <div class="item-row">
              <button
                type="button"
                class="item-main"
                onclick={() => void store.setActiveProvider(p.id)}
              >
                <div class="item-title">
                  <span class="row-label">{p.name}</span>
                  {#if isCurrent}
                    <span class="status-pill"><Check class="icon-sm" />默认</span>
                  {/if}
                </div>
                <div class="meta mono truncate">{p.model} · {p.baseUrl}</div>
              </button>

              <div class="item-actions">
                {#if confirmDeleteId === p.id}
                  <button
                    type="button"
                    class="btn btn-danger btn-sm"
                    onclick={async () => {
                      confirmDeleteId = null;
                      await store.deleteProvider(p.id);
                    }}
                  >
                    确认删除
                  </button>
                  <button
                    type="button"
                    class="btn btn-secondary btn-sm"
                    onclick={() => (confirmDeleteId = null)}
                  >
                    取消
                  </button>
                {:else}
                  <button
                    type="button"
                    class="btn btn-secondary btn-sm"
                    disabled={testingId === p.id}
                    onclick={() => void handleTest(p)}
                  >
                    测试
                  </button>
                  <button
                    type="button"
                    class="btn-icon btn-icon-sm"
                    aria-label={`编辑 ${p.name}`}
                    onclick={() => openEdit(p)}
                  >
                    <Pencil class="icon-sm" />
                  </button>
                  <button
                    type="button"
                    class="btn-icon btn-icon-sm"
                    aria-label={`删除 ${p.name}`}
                    onclick={() => (confirmDeleteId = p.id)}
                  >
                    <TrashBin class="icon-sm" />
                  </button>
                {/if}
              </div>
            </div>
          {/each}
        {/if}
      </div>
    </div>
  {/if}
</div>

<style>
  .stack {
    display: flex;
    flex-direction: column;
    gap: 12px;
  }

  .form-card {
    padding: 14px;
    display: flex;
    flex-direction: column;
    gap: 10px;
  }

  .input-row {
    display: flex;
    align-items: center;
    gap: 6px;
  }

  .adv-toggle {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 4px 0;
  }

  .adv-grid {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 8px;
  }

  .form-actions {
    display: flex;
    justify-content: flex-end;
    gap: 8px;
    padding-top: 4px;
  }

  .item-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    padding: 10px 12px;
    border-bottom: 1px solid var(--border-subtle);
  }

  .item-row:last-child {
    border-bottom: 0;
  }

  .item-main {
    flex: 1 1 auto;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 2px;
  }

  .item-title {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
  }

  .truncate {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .item-actions {
    display: flex;
    align-items: center;
    gap: 4px;
    flex: none;
  }

  .empty-row {
    padding: 18px 12px;
    text-align: center;
  }
</style>
