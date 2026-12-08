<script lang="ts">
  import type { PromptItem, PromptSourceConfig } from "@plain-translate/shared";
  import ArrowRotateRight from "gravity-icons-svelte/icons/arrow-rotate-right";
  import Check from "gravity-icons-svelte/icons/check";
  import Code from "gravity-icons-svelte/icons/code";
  import Copy from "gravity-icons-svelte/icons/copy";
  import Pencil from "gravity-icons-svelte/icons/pencil";
  import Plus from "gravity-icons-svelte/icons/plus";
  import TrashBin from "gravity-icons-svelte/icons/trash-bin";
  import { parseGlossaryBody } from "../../core/prompts/glossary.js";
  import type {
    LocalPromptDraftFields,
    PromptSourceDraftFields,
  } from "../../core/ui/draft-machine.js";
  import { sendBg, store } from "../lib/store.svelte.js";

  interface DraftSource extends PromptSourceDraftFields {
    mode: "create" | "edit";
    id: string;
    baseline: PromptSourceDraftFields;
  }

  interface DraftPrompt extends LocalPromptDraftFields {
    mode: "create" | "edit";
    id: string;
    baseline: LocalPromptDraftFields;
  }

  function restoreInitialDrafts(): {
    source: DraftSource | null;
    prompt: DraftPrompt | null;
  } {
    const d = store.drafts.prompts;
    if (!d) return { source: null, prompt: null };
    if (d.kind === "source") {
      return {
        source: {
          mode: d.mode,
          id: d.id,
          name: d.name,
          owner: d.owner,
          repo: d.repo,
          branch: d.branch,
          pathPrefix: d.pathPrefix,
          token: d.token,
          baseline: { ...d.baseline },
        },
        prompt: null,
      };
    }
    return {
      source: null,
      prompt: {
        mode: d.mode,
        id: d.id,
        name: d.name,
        description: d.description,
        body: d.body,
        baseline: { ...d.baseline },
      },
    };
  }

  const initial = restoreInitialDrafts();

  let editingSource = $state<DraftSource | null>(initial.source);
  let editingPrompt = $state<DraftPrompt | null>(initial.prompt);
  let editingGlossary = $state(false);
  let glossaryDraftText = $state("");
  let glossaryExpanded = $state(false);
  let inspectingPrompt = $state<PromptItem | null>(null);
  let previewPayload = $state<string | null>(null);
  let confirmDeleteSourceId = $state<string | null>(null);
  let confirmDeletePromptId = $state<string | null>(null);
  let syncingPrompts = $state(false);
  let feedback = $state<{ tone: "ok" | "err"; text: string } | null>(null);

  const glossaryDraftEntryCount = $derived(parseGlossaryBody(glossaryDraftText).length);

  function syncSourceDraft(immediate = false) {
    if (!editingSource) {
      store.setPromptsDraft(null, immediate);
      return;
    }
    store.setPromptsDraft(
      {
        kind: "source",
        mode: editingSource.mode,
        id: editingSource.id,
        name: editingSource.name,
        owner: editingSource.owner,
        repo: editingSource.repo,
        branch: editingSource.branch,
        pathPrefix: editingSource.pathPrefix,
        token: editingSource.token,
        baseline: { ...editingSource.baseline },
      },
      immediate,
    );
  }

  function syncPromptDraft(immediate = false) {
    if (!editingPrompt) {
      store.setPromptsDraft(null, immediate);
      return;
    }
    store.setPromptsDraft(
      {
        kind: "localPrompt",
        mode: editingPrompt.mode,
        id: editingPrompt.id,
        name: editingPrompt.name,
        description: editingPrompt.description,
        body: editingPrompt.body,
        baseline: { ...editingPrompt.baseline },
      },
      immediate,
    );
  }

  function originBadge(origin: PromptItem["origin"]): string {
    if (origin === "builtin") return "内置";
    if (origin === "remote") return "GitHub";
    return "本地";
  }

  function openNewSource() {
    feedback = null;
    const baseline: PromptSourceDraftFields = {
      name: "",
      owner: "",
      repo: "",
      branch: "main",
      pathPrefix: "prompts",
      token: "",
    };
    editingSource = {
      mode: "create",
      id: `gh_${crypto.randomUUID().slice(0, 8)}`,
      ...baseline,
      baseline: { ...baseline },
    };
    store.setPromptsDraft(null, true);
  }

  function openEditSource(src: PromptSourceConfig) {
    feedback = null;
    const baseline: PromptSourceDraftFields = {
      name: src.name,
      owner: src.owner,
      repo: src.repo,
      branch: src.branch,
      pathPrefix: src.pathPrefix,
      token: src.token ?? "",
    };
    editingSource = {
      mode: "edit",
      id: src.id,
      ...baseline,
      baseline: { ...baseline },
    };
    store.setPromptsDraft(null, true);
  }

  function cancelSource() {
    editingSource = null;
    feedback = null;
    store.setPromptsDraft(null, true);
  }

  async function saveSource() {
    if (!editingSource) return;
    const owner = editingSource.owner.trim();
    const repo = editingSource.repo.trim();
    if (!owner || !repo) {
      feedback = { tone: "err", text: "请填写 GitHub Owner 与 Repo 名称。" };
      return;
    }
    const clean: PromptSourceConfig = {
      id: editingSource.id,
      name: editingSource.name.trim() || `${owner}/${repo}`,
      owner,
      repo,
      branch: editingSource.branch.trim() || "main",
      pathPrefix: editingSource.pathPrefix.trim().replace(/^\/+|\/+$/g, ""),
      ...(editingSource.token.trim() ? { token: editingSource.token.trim() } : {}),
    };
    await store.upsertPromptSource(clean);
    store.setPromptsDraft(null, true);
    editingSource = null;
    await pullPrompts();
  }

  async function pullPrompts() {
    syncingPrompts = true;
    feedback = null;
    try {
      const res = await sendBg<{ count: number; hasGlossary?: boolean; fetchedAt: number }>({
        type: "FETCH_PROMPTS",
      });
      if (res.ok) {
        const glossaryNote = res.data.hasGlossary ? " · 含术语表" : "";
        feedback = {
          tone: "ok",
          text: `已从 GitHub 只读拉取 ${res.data.count} 条提示词${glossaryNote}`,
        };
      } else {
        feedback = { tone: "err", text: res.error };
      }
    } catch (err) {
      feedback = { tone: "err", text: err instanceof Error ? err.message : String(err) };
    } finally {
      syncingPrompts = false;
    }
  }

  function startEditGlossary() {
    feedback = null;
    glossaryDraftText = store.activeGlossary.raw;
    editingGlossary = true;
    glossaryExpanded = true;
  }

  function cancelEditGlossary() {
    editingGlossary = false;
  }

  async function saveLocalGlossary() {
    await store.setLocalGlossary(glossaryDraftText);
    editingGlossary = false;
    feedback = { tone: "ok", text: "术语表本地覆盖已保存，可随时复制到 prompts/glossary.md" };
  }

  async function resetGlossaryToRepo() {
    await store.resetGlossaryToRepo();
    editingGlossary = false;
    feedback = { tone: "ok", text: "已恢复使用仓库版本术语表" };
  }

  function cloneToLocal(p: PromptItem) {
    inspectingPrompt = null;
    previewPayload = null;
    editingPrompt = {
      mode: "create",
      id: `local_${crypto.randomUUID().slice(0, 8)}`,
      name: `${p.name} (本地副本)`,
      description: p.description ?? "",
      body: p.body,
      baseline: {
        name: "",
        description: "",
        body: "",
      },
    };
    // Clone creates meaningful unsaved content right away; persist draft immediately
    syncPromptDraft(true);
  }

  function editLocalPrompt(p: PromptItem) {
    inspectingPrompt = null;
    previewPayload = null;
    const baseline: LocalPromptDraftFields = {
      name: p.name,
      description: p.description ?? "",
      body: p.body,
    };
    editingPrompt = {
      mode: "edit",
      id: p.id,
      ...baseline,
      baseline: { ...baseline },
    };
    store.setPromptsDraft(null, true);
  }

  function cancelLocalPrompt() {
    editingPrompt = null;
    feedback = null;
    store.setPromptsDraft(null, true);
  }

  async function saveLocalPrompt() {
    if (!editingPrompt) return;
    const name = editingPrompt.name.trim();
    const body = editingPrompt.body.trim();
    if (!name || !body) {
      feedback = { tone: "err", text: "提示词名称和正文不能为空。" };
      return;
    }
    const item: PromptItem = {
      id: editingPrompt.id,
      sourceId: null,
      name,
      ...(editingPrompt.description.trim() ? { description: editingPrompt.description.trim() } : {}),
      body,
      origin: "local",
      updatedAt: Date.now(),
    };
    await store.upsertLocalPrompt(item);
    await store.setActivePrompt(item.id);
    store.setPromptsDraft(null, true);
    editingPrompt = null;
  }

  async function inspectPrompt(p: PromptItem) {
    if (inspectingPrompt?.id === p.id) {
      inspectingPrompt = null;
      previewPayload = null;
      return;
    }
    inspectingPrompt = p;
    previewPayload = null;
  }

  async function loadPreviewPayload(promptId: string) {
    const res = await sendBg<{ messages: unknown[] }>({
      type: "PREVIEW_PROMPT_REQUEST",
      promptId,
    });
    if (inspectingPrompt?.id !== promptId) return;
    if (res.ok) {
      previewPayload = JSON.stringify(res.data.messages, null, 2);
    } else {
      feedback = { tone: "err", text: res.error };
    }
  }
</script>

<div class="stack">
  {#if editingSource}
    <section class="surface form-card">
      <div class="group-head">
        <h2 class="group-title">绑定 GitHub 提示词仓库（只读）</h2>
        <button type="button" class="btn btn-ghost btn-sm" onclick={cancelSource}>取消</button>
      </div>
      <div class="meta">插件仅从仓库读取 <code>*.md</code> 提示词，绝不写回或提交。</div>

      <div class="grid-2">
        <div class="field">
          <label class="field-label" for="gh-owner">Owner</label>
          <input
            id="gh-owner"
            class="input mono"
            autocomplete="off"
            autocorrect="off"
            autocapitalize="none"
            spellcheck={false}
            placeholder="your-name"
            bind:value={editingSource.owner}
            oninput={() => syncSourceDraft(false)}
            onblur={() => syncSourceDraft(true)}
          />
        </div>
        <div class="field">
          <label class="field-label" for="gh-repo">Repository</label>
          <input
            id="gh-repo"
            class="input mono"
            autocomplete="off"
            autocorrect="off"
            autocapitalize="none"
            spellcheck={false}
            placeholder="plain-translate-prompts"
            bind:value={editingSource.repo}
            oninput={() => syncSourceDraft(false)}
            onblur={() => syncSourceDraft(true)}
          />
        </div>
      </div>

      <div class="grid-2">
        <div class="field">
          <label class="field-label" for="gh-branch">分支</label>
          <input
            id="gh-branch"
            class="input mono"
            autocomplete="off"
            autocorrect="off"
            autocapitalize="none"
            spellcheck={false}
            placeholder="main"
            bind:value={editingSource.branch}
            oninput={() => syncSourceDraft(false)}
            onblur={() => syncSourceDraft(true)}
          />
        </div>
        <div class="field">
          <label class="field-label" for="gh-path">目录</label>
          <input
            id="gh-path"
            class="input mono"
            autocomplete="off"
            autocorrect="off"
            autocapitalize="none"
            spellcheck={false}
            placeholder="留空读取根目录"
            bind:value={editingSource.pathPrefix}
            oninput={() => syncSourceDraft(false)}
            onblur={() => syncSourceDraft(true)}
          />
        </div>
      </div>

      <div class="field">
        <label class="field-label" for="gh-token">只读 Token（可选，仅私有仓库需要）</label>
        <input
          id="gh-token"
          class="input mono"
          type="password"
          autocomplete="new-password"
          autocorrect="off"
          autocapitalize="none"
          spellcheck={false}
          data-1p-ignore="true"
          placeholder="github_pat_..."
          bind:value={editingSource.token}
          oninput={() => syncSourceDraft(false)}
          onblur={() => syncSourceDraft(true)}
        />
      </div>

      {#if feedback}
        <div class="danger-text">{feedback.text}</div>
      {/if}

      <div class="form-actions">
        <button type="button" class="btn btn-primary btn-sm" onclick={saveSource}>保存并拉取</button>
      </div>
    </section>
  {:else if editingPrompt}
    <section class="surface form-card">
      <div class="group-head">
        <h2 class="group-title">编辑本地提示词</h2>
        <button type="button" class="btn btn-ghost btn-sm" onclick={cancelLocalPrompt}>取消</button>
      </div>
      <div class="field">
        <label class="field-label" for="lp-name">名称</label>
        <input
          id="lp-name"
          class="input"
          bind:value={editingPrompt.name}
          oninput={() => syncPromptDraft(false)}
          onblur={() => syncPromptDraft(true)}
        />
      </div>
      <div class="field">
        <label class="field-label" for="lp-desc">说明（可选）</label>
        <input
          id="lp-desc"
          class="input"
          bind:value={editingPrompt.description}
          oninput={() => syncPromptDraft(false)}
          onblur={() => syncPromptDraft(true)}
        />
      </div>
      <div class="field">
        <label class="field-label" for="lp-body">System Prompt（支持 <code>{"{{target_lang}}"}</code>）</label>
        <textarea
          id="lp-body"
          class="textarea mono"
          rows="7"
          bind:value={editingPrompt.body}
          oninput={() => syncPromptDraft(false)}
          onblur={() => syncPromptDraft(true)}
        ></textarea>
      </div>

      {#if feedback}
        <div class="danger-text">{feedback.text}</div>
      {/if}

      <div class="form-actions">
        <button type="button" class="btn btn-primary btn-sm" onclick={saveLocalPrompt}>保存并设为默认</button>
      </div>
    </section>
  {:else}
    <!-- GitHub Prompt Repos (Read-only) -->
    <section class="group">
      <div class="group-head">
        <div>
          <h2 class="group-title">GitHub 提示词源</h2>
          <div class="meta">只读托管 <code>prompts/*.md</code>，版本管理留给 Git。</div>
        </div>
        <div class="head-btns">
          <button
            type="button"
            class="btn btn-secondary btn-sm"
            disabled={syncingPrompts || store.config.promptSources.length === 0}
            onclick={pullPrompts}
          >
            <ArrowRotateRight class="icon-sm" />
            <span>{syncingPrompts ? "拉取中" : "拉取"}</span>
          </button>
          <button type="button" class="btn btn-primary btn-sm" onclick={openNewSource}>
            <Plus class="icon-sm" />
            <span>添加</span>
          </button>
        </div>
      </div>

      {#if feedback}
        <div class="banner" class:ok-text={feedback.tone === "ok"} class:danger-text={feedback.tone === "err"}>
          <span>{feedback.text}</span>
          <button type="button" class="btn btn-ghost btn-sm" onclick={() => (feedback = null)}>关闭</button>
        </div>
      {/if}

      <div class="surface">
        {#if store.config.promptSources.length === 0}
          <div class="empty-row meta">暂未绑定 GitHub 仓库，当前使用内置透明预设。</div>
        {:else}
          {#each store.config.promptSources as src (src.id)}
            <div class="item-row">
              <div class="item-main">
                <div class="row-label">{src.owner}/{src.repo}</div>
                <div class="meta mono">{src.branch} · /{src.pathPrefix}{src.token ? " · PAT" : ""}</div>
              </div>
              <div class="item-actions">
                {#if confirmDeleteSourceId === src.id}
                  <button
                    type="button"
                    class="btn btn-danger btn-sm"
                    onclick={async () => {
                      confirmDeleteSourceId = null;
                      await store.deletePromptSource(src.id);
                    }}
                  >
                    确认
                  </button>
                  <button
                    type="button"
                    class="btn btn-secondary btn-sm"
                    onclick={() => (confirmDeleteSourceId = null)}
                  >
                    取消
                  </button>
                {:else}
                  <button type="button" class="btn-icon btn-icon-sm" aria-label="编辑仓库" onclick={() => openEditSource(src)}>
                    <Pencil class="icon-sm" />
                  </button>
                  <button type="button" class="btn-icon btn-icon-sm" aria-label="移除仓库" onclick={() => (confirmDeleteSourceId = src.id)}>
                    <TrashBin class="icon-sm" />
                  </button>
                {/if}
              </div>
            </div>
          {/each}
        {/if}
      </div>
    </section>

    <!-- Prompt List -->
    <section class="group">
      <div class="group-head">
        <h2 class="group-title">提示词列表（{store.allPrompts.length}）</h2>
      </div>

      <div class="surface">
        {#each store.allPrompts as p (p.id)}
          {@const isActive = store.activePrompt.id === p.id}
          <div class="prompt-wrap">
            <div class="item-row">
              <button type="button" class="item-main" onclick={() => void store.setActivePrompt(p.id)}>
                <div class="item-title">
                  <span class="row-label">{p.name}</span>
                  <span class="status-pill">{originBadge(p.origin)}</span>
                  {#if isActive}
                    <span class="status-pill"><Check class="icon-sm" />使用中</span>
                  {/if}
                </div>
                {#if p.description}
                  <div class="meta">{p.description}</div>
                {/if}
              </button>

              <div class="item-actions">
                <button
                  type="button"
                  class="btn-icon btn-icon-sm"
                  title="查看提示词与请求体"
                  aria-label={`查看 ${p.name}`}
                  onclick={() => void inspectPrompt(p)}
                >
                  <Code class="icon-sm" />
                </button>
                <button
                  type="button"
                  class="btn-icon btn-icon-sm"
                  title="复制为本地可编辑版本"
                  aria-label={`复制 ${p.name}`}
                  onclick={() => cloneToLocal(p)}
                >
                  <Copy class="icon-sm" />
                </button>
                {#if p.origin === "local"}
                  <button
                    type="button"
                    class="btn-icon btn-icon-sm"
                    aria-label={`编辑 ${p.name}`}
                    onclick={() => editLocalPrompt(p)}
                  >
                    <Pencil class="icon-sm" />
                  </button>
                  {#if confirmDeletePromptId === p.id}
                    <button
                      type="button"
                      class="btn btn-danger btn-sm"
                      onclick={async () => {
                        confirmDeletePromptId = null;
                        await store.deleteLocalPrompt(p.id);
                      }}
                    >
                      删
                    </button>
                    <button
                      type="button"
                      class="btn btn-secondary btn-sm"
                      onclick={() => (confirmDeletePromptId = null)}
                    >
                      取消
                    </button>
                  {:else}
                    <button
                      type="button"
                      class="btn-icon btn-icon-sm"
                      aria-label={`删除 ${p.name}`}
                      onclick={() => (confirmDeletePromptId = p.id)}
                    >
                      <TrashBin class="icon-sm" />
                    </button>
                  {/if}
                {/if}
              </div>
            </div>

            {#if inspectingPrompt?.id === p.id}
              <div class="inspect-box">
                <div class="meta">Prompt 原文：</div>
                <pre class="code-box mono selectable">{p.body}</pre>
                <div class="inspect-actions">
                  <button type="button" class="btn btn-secondary btn-sm" onclick={() => void loadPreviewPayload(p.id)}>
                    预览发送给模型的完整 Messages
                  </button>
                </div>
                {#if previewPayload}
                  <pre class="code-box mono selectable">{previewPayload}</pre>
                {/if}
              </div>
            {/if}
          </div>
        {/each}
      </div>
    </section>

    <!-- Single-slot Glossary -->
    <section class="group">
      <div class="group-head">
        <div>
          <div class="item-title">
            <h2 class="group-title">术语表（{store.activeGlossaryEntryCount}）</h2>
            <span class="status-pill">{originBadge(store.activeGlossary.origin)}</span>
          </div>
          <div class="meta">
            按当前网页正文词法命中自动注入，与 <code>prompts/glossary.md</code> 1:1 对应。
          </div>
        </div>
        <div class="head-btns">
          {#if store.isLocalGlossaryOverride && !editingGlossary}
            <button type="button" class="btn btn-secondary btn-sm" onclick={() => void resetGlossaryToRepo()}>
              使用仓库版本
            </button>
          {/if}
          {#if !editingGlossary}
            <button type="button" class="btn btn-secondary btn-sm" onclick={startEditGlossary}>
              <Pencil class="icon-sm" />
              <span>编辑</span>
            </button>
          {/if}
        </div>
      </div>

      <div class="surface glossary-card">
        {#if editingGlossary}
          <div class="meta">
            每行一条：<code>源词</code>（原样保留）或 <code>源词 =&gt; 译文 | 适用语境</code> · 当前解析 {glossaryDraftEntryCount} 条
          </div>
          <textarea
            id="pt-glossary-editor"
            class="textarea mono"
            rows="10"
            bind:value={glossaryDraftText}
          ></textarea>
          <div class="form-actions">
            <button type="button" class="btn btn-ghost btn-sm" onclick={cancelEditGlossary}>取消</button>
            <button type="button" class="btn btn-primary btn-sm" onclick={() => void saveLocalGlossary()}>
              保存本地覆盖
            </button>
          </div>
        {:else}
          <div class="glossary-summary">
            <button
              type="button"
              class="btn btn-ghost btn-sm"
              onclick={() => (glossaryExpanded = !glossaryExpanded)}
            >
              <Code class="icon-sm" />
              <span>{glossaryExpanded ? "收起术语表内容" : "查看术语表内容"}</span>
            </button>
          </div>
          {#if glossaryExpanded}
            <pre class="code-box mono selectable">{store.activeGlossary.raw}</pre>
          {/if}
        {/if}
      </div>
    </section>
  {/if}
</div>

<style>
  .stack {
    display: flex;
    flex-direction: column;
    gap: 14px;
  }

  .head-btns {
    display: flex;
    gap: 6px;
  }

  .form-card {
    padding: 14px;
    display: flex;
    flex-direction: column;
    gap: 10px;
  }

  .grid-2 {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 8px;
  }

  .form-actions {
    display: flex;
    justify-content: flex-end;
    gap: 8px;
  }

  .prompt-wrap {
    border-bottom: 1px solid var(--border-subtle);
  }

  .prompt-wrap:last-child {
    border-bottom: 0;
  }

  .item-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 10px 12px;
  }

  .surface > .item-row {
    border-bottom: 1px solid var(--border-subtle);
  }

  .surface > .item-row:last-child {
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
    gap: 6px;
    flex-wrap: wrap;
  }

  .item-actions {
    display: flex;
    align-items: center;
    gap: 2px;
    flex: none;
  }

  .inspect-box {
    padding: 0 12px 12px;
    display: flex;
    flex-direction: column;
    gap: 8px;
  }

  .code-box {
    margin: 0;
    padding: 10px;
    border-radius: var(--r-lg);
    background: var(--code-bg);
    font-size: var(--fs-mono);
    line-height: var(--lh-mono);
    white-space: pre-wrap;
    word-break: break-word;
    max-height: 200px;
    overflow-y: auto;
  }

  .inspect-actions {
    display: flex;
    justify-content: flex-start;
  }

  .empty-row {
    padding: 16px 12px;
    text-align: center;
  }

  .glossary-card {
    padding: 10px 12px;
    display: flex;
    flex-direction: column;
    gap: 8px;
  }

  .glossary-summary {
    display: flex;
    align-items: center;
    justify-content: flex-start;
  }
</style>
