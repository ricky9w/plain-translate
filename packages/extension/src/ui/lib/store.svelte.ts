import {
  createDefaultSyncPayload,
  validateSyncPayload,
  type BgRequest,
  type BgResponse,
  type GlossaryDocument,
  type PromptItem,
  type PromptSourceConfig,
  type ProviderConfig,
  type SyncPayload,
  type TabTranslationStatus,
  type TargetLanguage,
  type TouchGestureMode,
  type TranslationStyle,
} from "@plain-translate/shared";
import { browser } from "wxt/browser";
import { normalizeBgResponse } from "../../core/background/runtime.js";
import { BUILTIN_GLOSSARY, BUILTIN_PROMPT, BUILTIN_PROMPTS } from "../../core/prompts/builtins.js";
import { parseGlossaryBody } from "../../core/prompts/glossary.js";
import { detectTouchCapability } from "../../core/touch/gesture.js";
import {
  inspectTouchWebsitePermission,
  requestAllWebsitesPermission,
  type TouchWebsitePermissionState,
} from "../../core/ui/permissions.js";
import {
  areDraftStatesEqual,
  createEmptyDraftState,
  getTabAttention,
  parseUiSessionDraftState,
  reduceDraftState,
  resolveInitialTab,
  type LocalPromptDraft,
  type ModelDraft,
  type PromptSourceDraft,
  type PromptsTabDraft,
  type SyncConnectDraft,
  type UiSessionDraftState,
  type UiTabId,
} from "../../core/ui/draft-machine.js";
import {
  createEmptyShortcutInfo,
  detectShortcutPlatform,
  readToggleShortcut,
  type ShortcutInfo,
} from "../../core/ui/shortcut.js";
import { SESSION_DRAFT_KEY, loadSessionDrafts, saveSessionDrafts } from "../../shared/draft-storage.js";
import {
  DEFAULT_SYNC_META,
  STORAGE_KEYS,
  getConfig,
  getPendingPair,
  getRemoteGlossary,
  getRemotePrompts,
  getSyncMeta,
  getTouchGestureMode,
  normalizeTouchGestureMode,
  resolveActiveGlossary,
  resolveBaseGlossary,
  setConfig,
  setRemoteGlossary,
  setRemotePrompts,
  setTouchGestureModeStorage,
  type PendingPairState,
  type SyncMeta,
} from "../../shared/storage.js";

export type TabId = UiTabId;

function settleWithTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  if (timeoutMs <= 0) return promise;
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`${label}超时`));
    }, timeoutMs);
    promise.then(
      (val) => {
        clearTimeout(timer);
        resolve(val);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

export async function sendBg<T = unknown>(
  req: BgRequest,
  options?: { timeoutMs?: number },
): Promise<BgResponse<T>> {
  try {
    const raw = options?.timeoutMs
      ? await settleWithTimeout(browser.runtime.sendMessage(req), options.timeoutMs, "扩展后台响应")
      : await browser.runtime.sendMessage(req);
    return normalizeBgResponse<T>(raw);
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

class ExtensionStore {
  config = $state<SyncPayload>(createDefaultSyncPayload());
  remotePrompts = $state<PromptItem[]>([]);
  remoteGlossary = $state<GlossaryDocument | null>(null);
  remoteFetchedAt = $state<number | null>(null);
  syncMeta = $state<SyncMeta>({ ...DEFAULT_SYNC_META });
  pendingPair = $state<PendingPairState | null>(null);
  drafts = $state<UiSessionDraftState>(createEmptyDraftState());
  activeTabId = $state<number | null>(null);
  tabStatus = $state<TabTranslationStatus>({
    active: false,
    total: 0,
    done: 0,
    failed: 0,
  });
  shortcut = $state<ShortcutInfo>(createEmptyShortcutInfo());
  touchSupported = $state<boolean>(detectTouchCapability());
  touchGestureMode = $state<TouchGestureMode>("off");
  touchPermissionState = $state<TouchWebsitePermissionState>("unknown");
  touchGestureRegistered = $state<boolean | null>(null);
  touchGestureError = $state<string | null>(null);
  initError = $state<string | null>(null);
  loaded = $state(false);

  private draftWriteTimer: ReturnType<typeof setTimeout> | null = null;
  private suppressSessionUntil = 0;

  readonly allPrompts = $derived<PromptItem[]>([
    ...BUILTIN_PROMPTS,
    ...this.remotePrompts,
    ...this.config.localPrompts,
  ]);

  readonly activeProvider = $derived<ProviderConfig | null>(
    this.config.providers.find((p) => p.id === this.config.activeProviderId) ??
      this.config.providers[0] ??
      null,
  );

  readonly activePrompt = $derived<PromptItem>(
    this.allPrompts.find((p) => p.id === this.config.activePromptId) ?? BUILTIN_PROMPT,
  );

  readonly baseGlossary = $derived<GlossaryDocument>(
    resolveBaseGlossary(this.remoteGlossary),
  );

  readonly activeGlossary = $derived<GlossaryDocument>(
    resolveActiveGlossary(this.config, this.remoteGlossary),
  );

  readonly isLocalGlossaryOverride = $derived(typeof this.config.localGlossary === "string");

  readonly activeGlossaryEntryCount = $derived(parseGlossaryBody(this.activeGlossary.raw).length);

  readonly tabAttention = $derived(
    getTabAttention(this.drafts, Boolean(this.pendingPair)),
  );

  constructor() {
    if (typeof window !== "undefined" && typeof browser !== "undefined") {
      this.bindStorageListener();
      this.bindProgressListener();
      this.bindPermissionListener();
    }
  }

  async init(): Promise<void> {
    this.initError = null;
    const now = Date.now();
    try {
      const [config, remote, remoteGlossary, syncMeta, pendingPair, sessionDrafts, touchGestureMode] =
        await settleWithTimeout(
          Promise.all([
            getConfig(),
            getRemotePrompts(),
            getRemoteGlossary(),
            getSyncMeta(),
            getPendingPair(),
            loadSessionDrafts(now),
            getTouchGestureMode(),
          ]),
          4000,
          "加载扩展配置",
        );
      this.config = config;
      this.remotePrompts = remote.prompts;
      this.remoteGlossary = remoteGlossary;
      this.remoteFetchedAt = remote.fetchedAt;
      this.syncMeta = syncMeta;
      this.pendingPair = pendingPair;
      this.touchGestureMode = touchGestureMode;

      const reconciled = reduceDraftState(sessionDrafts, {
        type: "RECONCILE",
        now,
        config,
        isConnected: Boolean(syncMeta.workerUrl && syncMeta.deviceToken),
        hasPendingPair: Boolean(pendingPair),
      });
      this.drafts = reconciled;
      if (!areDraftStatesEqual(reconciled, sessionDrafts)) {
        void this.persistDraftsNow(reconciled).catch(() => {
          // Non-critical session draft write
        });
      }

      this.loaded = true;
    } catch (err) {
      this.initError =
        err instanceof Error && err.message
          ? `初始化失败：${err.message}。请点击重试，或重新打开扩展弹窗。`
          : "初始化失败，请点击重试。";
      return;
    }

    // Run secondary browser IPC lookups outside the critical render path so a stalled
    // Safari WebExtension IPC / background reload (e.g. after returning from iOS Settings)
    // can never trap the popup on the loading screen.
    void this.refreshShortcut();
    void this.refreshTouchPermission();
    void this.refreshActiveTabAndStatus();
  }

  async refreshActiveTabAndStatus(): Promise<void> {
    if (typeof browser === "undefined") return;
    try {
      const [tab] = await settleWithTimeout(
        browser.tabs.query({ active: true, currentWindow: true }),
        2000,
        "读取当前标签页",
      );
      if (tab?.id !== undefined) {
        this.activeTabId = tab.id;
        await this.refreshTabStatus(tab.id);
      }
    } catch {
      // Ignore if opened outside standard tab context or Safari IPC is recovering
    }
  }

  async refreshShortcut(): Promise<void> {
    if (typeof browser === "undefined") return;
    this.shortcut = await readToggleShortcut(browser.commands);
  }

  async openShortcutsPage(): Promise<void> {
    const url = this.shortcut.shortcutsUrl;
    if (!url || typeof browser === "undefined") return;
    await this.flushDrafts();
    await browser.tabs.create({ url });
  }

  async refreshTouchPermission(): Promise<TouchWebsitePermissionState> {
    if (typeof browser === "undefined") return this.touchPermissionState;
    const excludedUrls = [
      ...this.config.providers.map((p) => p.baseUrl),
      this.syncMeta.workerUrl,
    ].filter(Boolean);
    this.touchPermissionState = await inspectTouchWebsitePermission(browser.permissions, {
      excludedUrls,
    });
    return this.touchPermissionState;
  }

  async setTouchGestureMode(next: TouchGestureMode): Promise<boolean> {
    this.touchGestureError = null;
    const isSafari = detectShortcutPlatform().isSafari;
    if (next !== "off" && typeof browser !== "undefined") {
      // Request optional host permission synchronously from user gesture before awaiting storage.
      // On Safari (especially iOS), wildcard `permissions.request` can return `false` even when
      // per-site permissions are granted in Safari Settings; we still inspect the real permission
      // state immediately afterward and display an explicit status warning when missing.
      const granted = await requestAllWebsitesPermission(browser.permissions);
      if (!granted && !isSafari) {
        this.touchGestureError = "未获得网站访问权限，请在扩展设置中允许访问网站后重试。";
        await this.refreshTouchPermission();
        return false;
      }
    }
    this.touchGestureMode = next;
    await setTouchGestureModeStorage(next);
    const syncRes = await sendBg<{ mode: TouchGestureMode; registered: boolean }>(
      {
        type: "SYNC_TOUCH_GESTURE",
        mode: next,
      },
      { timeoutMs: 3000 },
    );
    if (!syncRes.ok) {
      this.touchGestureRegistered = false;
      this.touchGestureError = syncRes.error;
    } else {
      this.touchGestureRegistered = syncRes.data.registered;
      if (next !== "off" && !syncRes.data.registered) {
        this.touchGestureError = "当前浏览器不支持自动注册触控监听，新页面无法自动生效。";
      }
    }
    await this.refreshTouchPermission();
    return true;
  }

  async requestTouchWebsiteAccess(): Promise<boolean> {
    if (typeof browser === "undefined") return false;
    this.touchGestureError = null;
    const granted = await requestAllWebsitesPermission(browser.permissions);
    const state = await this.refreshTouchPermission();
    if (!granted && state !== "all" && !detectShortcutPlatform().isSafari) {
      this.touchGestureError = "未获得网站访问权限，请允许访问网站后重试。";
      return false;
    }
    if (this.touchGestureMode !== "off") {
      const syncRes = await sendBg<{ mode: TouchGestureMode; registered: boolean }>(
        {
          type: "SYNC_TOUCH_GESTURE",
          mode: this.touchGestureMode,
        },
        { timeoutMs: 3000 },
      );
      if (syncRes.ok) {
        this.touchGestureRegistered = syncRes.data.registered;
      }
    }
    return state === "all";
  }

  resolveOpeningTab(urlTab: string | null): TabId {
    return resolveInitialTab({
      urlTab,
      drafts: this.drafts,
      pendingPair: this.pendingPair,
      now: Date.now(),
    });
  }

  setModelDraft(draft: Omit<ModelDraft, "updatedAt"> | null, immediate = false): void {
    const next = reduceDraftState(
      this.drafts,
      draft ? { type: "UPSERT_MODEL", draft, now: Date.now() } : { type: "CLEAR_MODEL" },
    );
    this.scheduleDraftPersist(next, immediate);
  }

  setPromptsDraft(
    draft: Omit<PromptSourceDraft, "updatedAt"> | Omit<LocalPromptDraft, "updatedAt"> | null,
    immediate = false,
  ): void {
    const next = reduceDraftState(
      this.drafts,
      draft ? { type: "UPSERT_PROMPTS", draft, now: Date.now() } : { type: "CLEAR_PROMPTS" },
    );
    this.scheduleDraftPersist(next, immediate);
  }

  setSyncDraft(draft: Omit<SyncConnectDraft, "updatedAt"> | null, immediate = false): void {
    const next = reduceDraftState(
      this.drafts,
      draft ? { type: "UPSERT_SYNC", draft, now: Date.now() } : { type: "CLEAR_SYNC" },
    );
    this.scheduleDraftPersist(next, immediate);
  }

  async flushDrafts(): Promise<void> {
    if (this.draftWriteTimer) {
      clearTimeout(this.draftWriteTimer);
      this.draftWriteTimer = null;
      await this.persistDraftsNow(this.drafts);
    }
  }

  private scheduleDraftPersist(next: UiSessionDraftState, immediate: boolean): void {
    if (areDraftStatesEqual(next, this.drafts) && !immediate) return;
    this.drafts = next;

    if (this.draftWriteTimer) {
      clearTimeout(this.draftWriteTimer);
      this.draftWriteTimer = null;
    }

    if (immediate) {
      void this.persistDraftsNow(next);
      return;
    }

    this.draftWriteTimer = setTimeout(() => {
      this.draftWriteTimer = null;
      void this.persistDraftsNow(this.drafts);
    }, 120);
  }

  private async persistDraftsNow(state: UiSessionDraftState): Promise<void> {
    this.suppressSessionUntil = Date.now() + 300;
    await saveSessionDrafts(state);
  }

  private reconcileFromCurrentState(): void {
    const reconciled = reduceDraftState(this.drafts, {
      type: "RECONCILE",
      now: Date.now(),
      config: this.config,
      isConnected: Boolean(this.syncMeta.workerUrl && this.syncMeta.deviceToken),
      hasPendingPair: Boolean(this.pendingPair),
    });
    if (!areDraftStatesEqual(reconciled, this.drafts)) {
      this.drafts = reconciled;
      void this.persistDraftsNow(reconciled);
    }
  }

  async refreshTabStatus(tabId = this.activeTabId): Promise<void> {
    if (tabId === null) return;
    const res = await sendBg<TabTranslationStatus>(
      { type: "GET_TAB_STATE", tabId },
      { timeoutMs: 2500 },
    );
    if (res.ok) {
      this.tabStatus = res.data;
    }
  }

  async saveConfig(next: SyncPayload): Promise<void> {
    const validated = validateSyncPayload(next);
    if (!validated) {
      throw new Error("配置格式无效");
    }
    this.config = validated;
    await setConfig(validated);
    this.reconcileFromCurrentState();
  }

  async setTargetLang(targetLang: TargetLanguage): Promise<void> {
    await this.saveConfig({ ...this.config, targetLang });
  }

  async setActiveProvider(providerId: string): Promise<void> {
    await this.saveConfig({ ...this.config, activeProviderId: providerId });
  }

  async setActivePrompt(promptId: string): Promise<void> {
    await this.saveConfig({ ...this.config, activePromptId: promptId });
  }

  async setTranslationStyle(style: TranslationStyle): Promise<void> {
    await this.saveConfig({ ...this.config, translationStyle: style });
    if (this.activeTabId !== null && this.tabStatus.active) {
      await sendBg({ type: "UPDATE_TAB_STYLE", tabId: this.activeTabId, style });
    }
  }

  async upsertProvider(provider: ProviderConfig): Promise<void> {
    const exists = this.config.providers.some((p) => p.id === provider.id);
    const providers = exists
      ? this.config.providers.map((p) => (p.id === provider.id ? provider : p))
      : [...this.config.providers, provider];
    const activeProviderId = this.config.activeProviderId ?? provider.id;
    await this.saveConfig({ ...this.config, providers, activeProviderId });
  }

  async deleteProvider(providerId: string): Promise<void> {
    const providers = this.config.providers.filter((p) => p.id !== providerId);
    const activeProviderId =
      this.config.activeProviderId === providerId ? (providers[0]?.id ?? null) : this.config.activeProviderId;
    await this.saveConfig({ ...this.config, providers, activeProviderId });
  }

  async upsertPromptSource(source: PromptSourceConfig): Promise<void> {
    const exists = this.config.promptSources.some((s) => s.id === source.id);
    const promptSources = exists
      ? this.config.promptSources.map((s) => (s.id === source.id ? source : s))
      : [...this.config.promptSources, source];
    await this.saveConfig({ ...this.config, promptSources });
  }

  async deletePromptSource(sourceId: string): Promise<void> {
    const promptSources = this.config.promptSources.filter((s) => s.id !== sourceId);
    const remainingRemotePrompts = this.remotePrompts.filter((p) => p.sourceId !== sourceId);
    const nextRemoteGlossary =
      this.remoteGlossary?.sourceId === sourceId ? null : this.remoteGlossary;
    const activePromptRemoved =
      this.remotePrompts.some((p) => p.id === this.config.activePromptId && p.sourceId === sourceId);
    const activePromptId = activePromptRemoved ? BUILTIN_PROMPT.id : this.config.activePromptId;

    await this.saveConfig({ ...this.config, promptSources, activePromptId });
    this.remotePrompts = remainingRemotePrompts;
    this.remoteGlossary = nextRemoteGlossary;
    await Promise.all([
      setRemotePrompts(remainingRemotePrompts, promptSources.length > 0 ? (this.remoteFetchedAt ?? Date.now()) : Date.now()),
      setRemoteGlossary(nextRemoteGlossary),
    ]);
  }

  async upsertLocalPrompt(prompt: PromptItem): Promise<void> {
    const exists = this.config.localPrompts.some((p) => p.id === prompt.id);
    const localPrompts = exists
      ? this.config.localPrompts.map((p) => (p.id === prompt.id ? prompt : p))
      : [...this.config.localPrompts, prompt];
    await this.saveConfig({ ...this.config, localPrompts });
  }

  async deleteLocalPrompt(promptId: string): Promise<void> {
    const localPrompts = this.config.localPrompts.filter((p) => p.id !== promptId);
    const activePromptId =
      this.config.activePromptId === promptId ? BUILTIN_PROMPT.id : this.config.activePromptId;
    await this.saveConfig({ ...this.config, localPrompts, activePromptId });
  }

  async setLocalGlossary(raw: string): Promise<void> {
    await this.saveConfig({
      ...this.config,
      localGlossary: raw.replace(/\r\n/g, "\n"),
    });
  }

  async resetGlossaryToRepo(): Promise<void> {
    await this.saveConfig({
      ...this.config,
      localGlossary: null,
    });
  }

  private bindStorageListener(): void {
    browser.storage.onChanged.addListener((changes, area) => {
      if (area === "session") {
        if (Date.now() < this.suppressSessionUntil || this.draftWriteTimer !== null) return;
        const draftChange = changes[SESSION_DRAFT_KEY];
        if (draftChange) {
          const parsed = parseUiSessionDraftState(draftChange.newValue, Date.now());
          if (!areDraftStatesEqual(parsed, this.drafts)) {
            this.drafts = parsed;
          }
        }
        return;
      }

      if (area !== "local") return;
      let shouldReconcile = false;

      const cfgChange = changes[STORAGE_KEYS.config];
      if (cfgChange?.newValue) {
        const validated = validateSyncPayload(cfgChange.newValue);
        if (validated) {
          this.config = validated;
          shouldReconcile = true;
        }
      }
      const remoteChange = changes[STORAGE_KEYS.remotePrompts];
      if (remoteChange) {
        const val = remoteChange.newValue;
        this.remotePrompts = Array.isArray(val) ? (val as PromptItem[]) : [];
      }
      const fetchedAtChange = changes[STORAGE_KEYS.remotePromptsFetchedAt];
      if (fetchedAtChange) {
        const val = fetchedAtChange.newValue;
        this.remoteFetchedAt = typeof val === "number" ? val : null;
      }
      const remoteGlossaryChange = changes[STORAGE_KEYS.remoteGlossary];
      if (remoteGlossaryChange) {
        const val = remoteGlossaryChange.newValue as GlossaryDocument | undefined;
        this.remoteGlossary =
          val && typeof val === "object" && typeof val.raw === "string" ? val : null;
      }
      const syncMetaChange = changes[STORAGE_KEYS.syncMeta];
      if (syncMetaChange) {
        const val = syncMetaChange.newValue as Partial<SyncMeta> | undefined;
        this.syncMeta = { ...DEFAULT_SYNC_META, ...(val ?? {}) };
        shouldReconcile = true;
      }
      const pendingChange = changes[STORAGE_KEYS.pendingPair];
      if (pendingChange) {
        const val = pendingChange.newValue as PendingPairState | undefined;
        this.pendingPair = val && val.expiresAt > Date.now() ? val : null;
        shouldReconcile = true;
      }
      const touchGestureChange = changes[STORAGE_KEYS.touchGestureMode];
      if (touchGestureChange) {
        this.touchGestureMode = normalizeTouchGestureMode(touchGestureChange.newValue);
      }

      if (shouldReconcile) {
        this.reconcileFromCurrentState();
      }
    });
  }

  private bindProgressListener(): void {
    browser.runtime.onMessage.addListener((raw, sender) => {
      const msg = raw as { type?: string; status?: TabTranslationStatus } | undefined;
      if (msg?.type !== "PT_PROGRESS" || !msg.status) return;
      if (this.activeTabId === null || sender.tab?.id !== this.activeTabId) return;
      this.tabStatus = msg.status;
    });
  }

  private bindPermissionListener(): void {
    const perms = browser.permissions;
    const onChanged = () => {
      void this.refreshTouchPermission();
    };
    perms?.onAdded?.addListener(onChanged);
    perms?.onRemoved?.addListener(onChanged);
  }
}

export const store = new ExtensionStore();
