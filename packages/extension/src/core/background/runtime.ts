import {
  normalizeSyncOrigin,
  validateSyncPayload,
  type BgRequest,
  type BgResponse,
  type ContentCommand,
  type GlossaryDocument,
  type GlossaryEntry,
  type PortClientMessage,
  type PortServerMessage,
  type PromptItem,
  type ProviderConfig,
  type SyncPayload,
  type TabTranslationStatus,
  type TouchGestureMode,
  type TranslationContext,
} from "@plain-translate/shared";
import { fetchGithubRepoPrompts, fetchGithubRepoResources } from "../prompts/github.js";
import { filterGlossaryEntries, parseGlossaryBody } from "../prompts/glossary.js";
import { SyncApiError, SyncClient, isSameOriginVerifyUrl } from "../sync/client.js";
import { BackgroundPairPoller, type PairPollResult } from "../sync/pair-flow.js";
import {
  TOUCH_GESTURE_SCRIPT_FILE,
  TOUCH_GESTURE_SCRIPT_ID,
} from "../touch/gesture.js";
import { buildChatMessages } from "../translate/batcher.js";
import { TranslationCache } from "../translate/cache.js";
import { testProviderConnection } from "../translate/client.js";
import { TranslationPipeline } from "../translate/pipeline.js";
import {
  STORAGE_KEYS,
  getConfig,
  getPendingPair,
  getRemoteGlossary,
  getRemotePrompts,
  getSyncMeta,
  getTouchGestureMode,
  resolveActiveGlossary,
  resolveActivePrompt,
  resolveAllPrompts,
  setConfig,
  setPendingPair,
  setRemoteGlossary,
  setRemotePrompts,
  setSyncMeta,
  type PendingPairState,
  type SyncMeta,
} from "../../shared/storage.js";

export interface RuntimePortLike {
  name?: string;
  postMessage: (msg: unknown) => void;
  onMessage: { addListener: (fn: (raw: unknown) => void) => void };
  onDisconnect: { addListener: (fn: () => void) => void };
}

export interface MessageSenderLike {
  tab?: { id?: number };
}

export interface BackgroundBrowserApi {
  tabs: {
    get: (tabId: number) => Promise<{ id?: number; url?: string }>;
    query: (queryInfo: { active: boolean; currentWindow: boolean }) => Promise<Array<{ id?: number; url?: string }>>;
    sendMessage: (tabId: number, message: unknown) => Promise<unknown>;
    create: (createProperties: { url: string }) => Promise<unknown>;
    onRemoved?: { addListener: (fn: (tabId: number) => void) => void };
  };
  scripting: {
    executeScript: (injection: { target: { tabId: number }; files: string[] }) => Promise<unknown>;
    registerContentScripts?: (
      scripts: Array<{
        id: string;
        matches: string[];
        js: string[];
        runAt?: "document_start" | "document_end" | "document_idle";
        persistAcrossSessions?: boolean;
        allFrames?: boolean;
      }>,
    ) => Promise<void>;
    unregisterContentScripts?: (filter?: { ids?: string[] }) => Promise<void>;
    getRegisteredContentScripts?: (filter?: { ids?: string[] }) => Promise<Array<{ id: string }>>;
  };
  action?: {
    setBadgeText?: (details: { tabId: number; text: string }) => Promise<void>;
    setBadgeBackgroundColor?: (details: { tabId: number; color: string }) => Promise<void>;
    setBadgeTextColor?: (details: { tabId: number; color: string }) => Promise<void>;
    getBadgeText?: (details: { tabId: number }) => Promise<string>;
  };
  commands?: {
    onCommand?: { addListener: (fn: (command: string) => void) => void };
  };
  storage: {
    onChanged: {
      addListener: (fn: (changes: Record<string, unknown>, area: string) => void) => void;
    };
  };
  runtime: {
    onInstalled?: { addListener: (fn: () => void) => void };
    onStartup?: { addListener: (fn: () => void) => void };
    onConnect: { addListener: (fn: (port: RuntimePortLike) => void) => void };
    onMessage: {
      addListener: (
        fn: (
          raw: unknown,
          sender: MessageSenderLike,
          sendResponse: (response: unknown) => void,
        ) => boolean | void,
      ) => void;
    };
  };
}

export interface BackgroundStorageDeps {
  getConfig: () => Promise<SyncPayload>;
  setConfig: (config: SyncPayload) => Promise<void>;
  getRemotePrompts: () => Promise<{ prompts: PromptItem[]; fetchedAt: number | null }>;
  setRemotePrompts: (prompts: PromptItem[], fetchedAt: number) => Promise<void>;
  getRemoteGlossary: () => Promise<GlossaryDocument | null>;
  setRemoteGlossary: (glossary: GlossaryDocument | null) => Promise<void>;
  getSyncMeta: () => Promise<SyncMeta>;
  setSyncMeta: (meta: SyncMeta) => Promise<void>;
  getPendingPair: () => Promise<PendingPairState | null>;
  setPendingPair: (state: PendingPairState | null) => Promise<void>;
  getTouchGestureMode: () => Promise<TouchGestureMode>;
}

export interface BackgroundRuntimeDeps {
  browser: BackgroundBrowserApi;
  storage?: Partial<BackgroundStorageDeps>;
  pipeline?: Pick<TranslationPipeline, "handleBatch">;
  fetchGithubRepoPrompts?: typeof fetchGithubRepoPrompts;
  fetchGithubRepoResources?: typeof fetchGithubRepoResources;
  testProviderConnection?: typeof testProviderConnection;
  createSyncClient?: (workerUrl: string) => SyncClient;
  getUserAgent?: () => string;
  badgeErrorDurationMs?: number;
}

export function normalizeBgResponse<T = unknown>(raw: unknown): BgResponse<T> {
  if (
    typeof raw === "object" &&
    raw !== null &&
    typeof (raw as Partial<BgResponse<T>>).ok === "boolean"
  ) {
    return raw as BgResponse<T>;
  }
  return {
    ok: false,
    error: "扩展后台未响应，请重新打开弹窗或刷新页面后重试。",
  };
}

export function isTabTranslationStatus(value: unknown): value is TabTranslationStatus {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as Partial<TabTranslationStatus>).active === "boolean"
  );
}

export function isExplicitlyRestrictedUrl(url: string | undefined): boolean {
  if (!url) return false;
  return !/^https?:\/\//i.test(url);
}

export function getDeviceLabelFromUa(ua: string): string {
  if (/iPhone/i.test(ua)) return "Safari (iPhone)";
  if (/iPad/i.test(ua)) return "Safari (iPad)";
  if (/Safari/i.test(ua) && !/Chrome|Chromium|Edg/i.test(ua)) return "Safari (macOS)";
  if (/Macintosh/i.test(ua)) return "Chrome (macOS)";
  if (/Windows/i.test(ua)) return "Chrome (Windows)";
  return "Browser Extension";
}

function resolveActiveProvider(config: SyncPayload): ProviderConfig | null {
  if (config.providers.length === 0) return null;
  return (
    config.providers.find((p) => p.id === config.activeProviderId) ??
    config.providers[0] ??
    null
  );
}

export function createBackgroundRuntime(deps: BackgroundRuntimeDeps) {
  const api = deps.browser;
  const hasInjectedStorage = Boolean(deps.storage);
  const store: BackgroundStorageDeps = {
    getConfig: deps.storage?.getConfig ?? getConfig,
    setConfig: deps.storage?.setConfig ?? setConfig,
    getRemotePrompts: deps.storage?.getRemotePrompts ?? getRemotePrompts,
    setRemotePrompts: deps.storage?.setRemotePrompts ?? setRemotePrompts,
    getRemoteGlossary:
      deps.storage?.getRemoteGlossary ?? (hasInjectedStorage ? async () => null : getRemoteGlossary),
    setRemoteGlossary:
      deps.storage?.setRemoteGlossary ?? (hasInjectedStorage ? async () => {} : setRemoteGlossary),
    getSyncMeta: deps.storage?.getSyncMeta ?? getSyncMeta,
    setSyncMeta: deps.storage?.setSyncMeta ?? setSyncMeta,
    getPendingPair: deps.storage?.getPendingPair ?? getPendingPair,
    setPendingPair: deps.storage?.setPendingPair ?? setPendingPair,
    getTouchGestureMode: deps.storage?.getTouchGestureMode ?? getTouchGestureMode,
  };
  const pipeline = deps.pipeline ?? new TranslationPipeline({ cache: new TranslationCache() });
  const fetchResourcesFn: typeof fetchGithubRepoResources =
    deps.fetchGithubRepoResources ??
    (deps.fetchGithubRepoPrompts
      ? async (src, fetchImpl) => ({
          prompts: await deps.fetchGithubRepoPrompts!(src, fetchImpl),
          glossary: null,
        })
      : fetchGithubRepoResources);
  const testProviderFn = deps.testProviderConnection ?? testProviderConnection;
  const createClient = deps.createSyncClient ?? ((workerUrl: string) => new SyncClient(workerUrl));
  const getUserAgent =
    deps.getUserAgent ?? (() => (typeof navigator !== "undefined" ? navigator.userAgent : ""));
  const badgeErrorDurationMs = deps.badgeErrorDurationMs ?? 2500;

  let cachedConfigPromise: Promise<SyncPayload> | null = null;
  let cachedRemotePromptsPromise: Promise<{ prompts: PromptItem[]; fetchedAt: number | null }> | null = null;
  let cachedRemoteGlossaryPromise: Promise<GlossaryDocument | null> | null = null;

  function getConfigCached(): Promise<SyncPayload> {
    if (!cachedConfigPromise) {
      cachedConfigPromise = store.getConfig().catch((err) => {
        cachedConfigPromise = null;
        throw err;
      });
    }
    return cachedConfigPromise;
  }

  function getRemotePromptsCached(): Promise<{ prompts: PromptItem[]; fetchedAt: number | null }> {
    if (!cachedRemotePromptsPromise) {
      cachedRemotePromptsPromise = store.getRemotePrompts().catch((err) => {
        cachedRemotePromptsPromise = null;
        throw err;
      });
    }
    return cachedRemotePromptsPromise;
  }

  function getRemoteGlossaryCached(): Promise<GlossaryDocument | null> {
    if (!cachedRemoteGlossaryPromise) {
      cachedRemoteGlossaryPromise = store.getRemoteGlossary().catch((err) => {
        cachedRemoteGlossaryPromise = null;
        throw err;
      });
    }
    return cachedRemoteGlossaryPromise;
  }

  const pairPoller = new BackgroundPairPoller({
    createClient,
    getPendingPair: store.getPendingPair,
    setPendingPair: store.setPendingPair,
    getSyncMeta: store.getSyncMeta,
    setSyncMeta: store.setSyncMeta,
    getConfig: store.getConfig,
    setConfig: async (cfg) => {
      await store.setConfig(cfg);
      cachedConfigPromise = null;
    },
  });

  const badgeErrorTimers = new Map<number, ReturnType<typeof setTimeout>>();
  const badgeActiveState = new Map<number, boolean>();

  function clearBadgeErrorTimer(tabId: number): void {
    const timer = badgeErrorTimers.get(tabId);
    if (timer !== undefined) {
      clearTimeout(timer);
      badgeErrorTimers.delete(tabId);
    }
  }

  async function setBadgeTextColorSafe(tabId: number, color: string): Promise<void> {
    try {
      await api.action?.setBadgeTextColor?.({ tabId, color });
    } catch {
      // Ignore on platforms where setBadgeTextColor is unsupported
    }
  }

  async function updateBadge(tabId: number, active: boolean, force = false): Promise<void> {
    if (!force && badgeActiveState.get(tabId) === active && !badgeErrorTimers.has(tabId)) {
      return;
    }
    clearBadgeErrorTimer(tabId);
    badgeActiveState.set(tabId, active);
    try {
      await api.action?.setBadgeText?.({ tabId, text: active ? "译" : "" });
      if (active) {
        await api.action?.setBadgeBackgroundColor?.({ tabId, color: "#0d0d0d" });
        await setBadgeTextColorSafe(tabId, "#ffffff");
      }
    } catch {
      badgeActiveState.delete(tabId);
      // Ignore badge errors if tab closed or unsupported on platform
    }
  }

  async function flashShortcutErrorBadge(tabId: number): Promise<void> {
    clearBadgeErrorTimer(tabId);
    badgeActiveState.delete(tabId);
    try {
      if (!api.action?.setBadgeText) return;
      await api.action.setBadgeText({ tabId, text: "!" });
      await api.action.setBadgeBackgroundColor?.({ tabId, color: "#3f3f3f" });
      await setBadgeTextColorSafe(tabId, "#ffffff");
    } catch {
      return;
    }

    const timer = setTimeout(() => {
      badgeErrorTimers.delete(tabId);
      void (async () => {
        try {
          const current = await api.action?.getBadgeText?.({ tabId });
          if (current === "!") {
            await api.action?.setBadgeText?.({ tabId, text: "" });
            badgeActiveState.set(tabId, false);
          }
        } catch {
          // Ignore if tab closed
        }
      })();
    }, badgeErrorDurationMs);
    badgeErrorTimers.set(tabId, timer);
  }

  async function sendToTab(tabId: number, cmd: ContentCommand): Promise<TabTranslationStatus> {
    const res = await api.tabs.sendMessage(tabId, cmd);
    if (!isTabTranslationStatus(res)) {
      throw new Error("页面翻译脚本未响应，请刷新页面后重试。");
    }
    return res;
  }

  async function ensureInjectedAndPing(tabId: number): Promise<TabTranslationStatus> {
    try {
      return await sendToTab(tabId, { type: "PT_PING" });
    } catch {
      await api.scripting.executeScript({
        target: { tabId },
        files: ["/content-scripts/translator.js"],
      });
      return await sendToTab(tabId, { type: "PT_PING" });
    }
  }

  async function getTabStatusSafe(tabId: number): Promise<TabTranslationStatus> {
    try {
      const status = await sendToTab(tabId, { type: "PT_PING" });
      await updateBadge(tabId, status.active);
      return status;
    } catch {
      await updateBadge(tabId, false);
      return { active: false, total: 0, done: 0, failed: 0 };
    }
  }

  async function toggleTabTranslation(tabId: number): Promise<BgResponse<TabTranslationStatus>> {
    const tab = await api.tabs.get(tabId);
    if (isExplicitlyRestrictedUrl(tab.url)) {
      return {
        ok: false,
        error: "当前页面受浏览器保护（仅支持 http / https 网页）。",
      };
    }

    let current: TabTranslationStatus;
    try {
      current = await ensureInjectedAndPing(tabId);
    } catch (err) {
      if (!tab.url) {
        return {
          ok: false,
          error: "无法访问当前页面，请确认扩展已获得此网站访问权限（仅支持 http / https 网页）。",
        };
      }
      return {
        ok: false,
        error: err instanceof Error ? err.message : "无法注入当前页面，请检查扩展权限。",
      };
    }

    if (current.active) {
      const stopped = await sendToTab(tabId, { type: "PT_STOP" });
      await updateBadge(tabId, false, true);
      return { ok: true, data: stopped };
    }

    const [config, remoteGlossary] = await Promise.all([
      getConfigCached(),
      getRemoteGlossaryCached(),
    ]);
    const provider = resolveActiveProvider(config);
    if (!provider) {
      return {
        ok: false,
        code: "NO_PROVIDER",
        error: "尚未配置翻译模型，请先在「模型」标签页添加一个 OpenAI Compatible API。",
      };
    }

    const activeGlossary = resolveActiveGlossary(config, remoteGlossary);
    const glossaryTerms = parseGlossaryBody(activeGlossary.raw).map((e) => e.term);

    const started = await sendToTab(tabId, {
      type: "PT_START",
      style: config.translationStyle,
      targetLang: config.targetLang,
      glossaryTerms,
    });
    await updateBadge(tabId, true, true);
    return { ok: true, data: started };
  }

  async function handleTranslatePort(port: RuntimePortLike): Promise<void> {
    const controller = new AbortController();
    port.onDisconnect.addListener(() => {
      controller.abort();
    });

    const safePostMessage = (msg: PortServerMessage): void => {
      if (controller.signal.aborted) return;
      try {
        port.postMessage(msg);
      } catch {
        // Port disconnected right before response was sent
      }
    };

    // Lock the 4 semantic config items once per Port session to prevent mid-page split-brain
    // and preserve intra-page LLM KV Cache stability.
    interface PortSessionSnapshot {
      provider: ProviderConfig | null;
      prompt: PromptItem;
      glossaryEntries: GlossaryEntry[];
      targetLang: string;
    }
    let sessionSnapshotPromise: Promise<PortSessionSnapshot> | null = null;

    const getSessionSnapshot = (): Promise<PortSessionSnapshot> => {
      if (!sessionSnapshotPromise) {
        sessionSnapshotPromise = Promise.all([
          getConfigCached(),
          getRemotePromptsCached(),
          getRemoteGlossaryCached(),
        ])
          .then(([config, remotePrompts, remoteGlossary]) => {
            const activeGlossary = resolveActiveGlossary(config, remoteGlossary);
            return {
              provider: resolveActiveProvider(config),
              prompt: resolveActivePrompt(config, remotePrompts.prompts),
              glossaryEntries: parseGlossaryBody(activeGlossary.raw),
              targetLang: config.targetLang,
            };
          })
          .catch((err) => {
            sessionSnapshotPromise = null;
            throw err;
          });
      }
      return sessionSnapshotPromise;
    };

    port.onMessage.addListener((raw) => {
      const msg = raw as PortClientMessage | undefined;
      if (!msg || msg.type !== "TRANSLATE_BATCH") return;

      void (async () => {
        try {
          const snapshot = await getSessionSnapshot();
          if (controller.signal.aborted) return;

          if (!snapshot.provider) {
            safePostMessage({
              type: "BATCH_ERROR",
              requestId: msg.requestId,
              itemIds: msg.items.map((i) => i.id),
              error: "未配置可用模型",
            });
            return;
          }

          const matchedEntries = filterGlossaryEntries(
            snapshot.glossaryEntries,
            msg.matchedGlossaryTerms,
          );
          const ctx: TranslationContext = {
            pageTitle: msg.pageTitle,
            pageUrl: msg.pageUrl,
            ...(msg.pageDescription ? { pageDescription: msg.pageDescription } : {}),
            ...(msg.pageOutline && msg.pageOutline.length > 0 ? { pageOutline: msg.pageOutline } : {}),
            ...(matchedEntries.length > 0 ? { glossaryEntries: matchedEntries } : {}),
            targetLang: snapshot.targetLang,
          };

          await pipeline.handleBatch({
            requestId: msg.requestId,
            items: msg.items,
            provider: snapshot.provider,
            prompt: snapshot.prompt,
            ctx,
            signal: controller.signal,
            emit: safePostMessage,
          });
        } catch (err) {
          if (controller.signal.aborted) return;
          safePostMessage({
            type: "BATCH_ERROR",
            requestId: msg.requestId,
            itemIds: msg.items.map((i) => i.id),
            error: err instanceof Error ? err.message : String(err),
          });
        }
      })();
    });
  }

  async function handleFetchPrompts(): Promise<
    BgResponse<{ count: number; hasGlossary: boolean; fetchedAt: number }>
  > {
    const config = await getConfigCached();
    if (config.promptSources.length === 0) {
      const fetchedAt = Date.now();
      await Promise.all([store.setRemotePrompts([], fetchedAt), store.setRemoteGlossary(null)]);
      cachedRemotePromptsPromise = null;
      cachedRemoteGlossaryPromise = null;
      return { ok: true, data: { count: 0, hasGlossary: false, fetchedAt } };
    }

    const collectedPrompts: PromptItem[] = [];
    let collectedGlossary: GlossaryDocument | null = null;

    for (const src of config.promptSources) {
      const { prompts, glossary } = await fetchResourcesFn(src);
      collectedPrompts.push(...prompts);
      if (!collectedGlossary && glossary) {
        collectedGlossary = glossary;
      }
    }

    const fetchedAt = Date.now();
    await Promise.all([
      store.setRemotePrompts(collectedPrompts, fetchedAt),
      store.setRemoteGlossary(collectedGlossary),
    ]);
    cachedRemotePromptsPromise = null;
    cachedRemoteGlossaryPromise = null;
    return {
      ok: true,
      data: {
        count: collectedPrompts.length,
        hasGlossary: Boolean(collectedGlossary),
        fetchedAt,
      },
    };
  }

  async function handleSyncStartPair(
    workerUrl: string,
    deviceName: string,
  ): Promise<BgResponse<{ pairId: string; userCode: string; verifyUrl: string; expiresAt: number }>> {
    const origin = normalizeSyncOrigin(workerUrl);
    if (!origin) {
      return { ok: false, error: "请输入有效的 HTTPS Worker 地址（本机调试允许 http://localhost）。" };
    }

    const client = createClient(origin);
    const started = await client.startPairing(deviceName.trim() || getDeviceLabelFromUa(getUserAgent()));
    if (
      typeof started.pairId !== "string" ||
      !started.pairId.trim() ||
      typeof started.userCode !== "string" ||
      !started.userCode.trim() ||
      typeof started.verifyUrl !== "string" ||
      !isSameOriginVerifyUrl(started.verifyUrl, origin) ||
      typeof started.expiresAt !== "number" ||
      !Number.isFinite(started.expiresAt)
    ) {
      return { ok: false, error: "同步服务返回的配对地址无效或非同源，已拒绝打开。" };
    }
    await store.setPendingPair({
      workerUrl: origin,
      pairId: started.pairId,
      userCode: started.userCode,
      verifyUrl: started.verifyUrl,
      expiresAt: started.expiresAt,
    });

    pairPoller.start();
    await api.tabs.create({ url: started.verifyUrl });
    return { ok: true, data: started };
  }

  async function handleSyncPollPair(): Promise<BgResponse<PairPollResult>> {
    const res = await pairPoller.pollOnce();
    if (res.status === "pending") {
      pairPoller.start();
    }
    return { ok: true, data: res };
  }

  async function handleSyncPull(force = false): Promise<BgResponse<{ revision: number; unchanged?: boolean }>> {
    const meta = await store.getSyncMeta();
    if (!meta.workerUrl || !meta.deviceToken) {
      return { ok: false, error: "尚未连接同步服务。" };
    }

    const client = createClient(meta.workerUrl);
    const res = await client.pullSnapshot(meta.deviceToken, force ? undefined : meta.revision);
    if (res.unchanged) {
      await store.setSyncMeta({ ...meta, lastSyncAt: Date.now(), lastError: null });
      return { ok: true, data: { revision: meta.revision, unchanged: true } };
    }

    const validated = validateSyncPayload(res.snapshot.payload);
    if (!validated) {
      return { ok: false, error: "远端配置格式无效或版本不兼容，未覆盖本地配置。" };
    }

    await store.setConfig(validated);
    cachedConfigPromise = null;
    await store.setSyncMeta({
      ...meta,
      revision: res.snapshot.revision,
      lastSyncAt: Date.now(),
      lastError: null,
    });
    return { ok: true, data: { revision: res.snapshot.revision } };
  }

  async function handleSyncPush(force = false): Promise<BgResponse<{ revision: number }>> {
    const [meta, config] = await Promise.all([store.getSyncMeta(), store.getConfig()]);
    if (!meta.workerUrl || !meta.deviceToken) {
      return { ok: false, error: "尚未连接同步服务。" };
    }

    const client = createClient(meta.workerUrl);
    let baseRevision = meta.revision;

    if (force) {
      const latest = await client.pullSnapshot(meta.deviceToken);
      if (!latest.unchanged) {
        baseRevision = latest.snapshot.revision;
      }
    }

    try {
      const pushed = await client.pushSnapshot(meta.deviceToken, baseRevision, config);
      await store.setSyncMeta({
        ...meta,
        revision: pushed.revision,
        lastSyncAt: pushed.updatedAt,
        lastError: null,
      });
      return { ok: true, data: { revision: pushed.revision } };
    } catch (err) {
      if (err instanceof SyncApiError && err.status === 409 && err.conflict) {
        return {
          ok: false,
          code: "CONFLICT",
          error: err.message,
          conflict: err.conflict,
        };
      }
      throw err;
    }
  }

  async function handleSyncDisconnect(): Promise<BgResponse<{ ok: true }>> {
    pairPoller.stop();
    const meta = await store.getSyncMeta();
    if (meta.workerUrl && meta.deviceToken) {
      const client = createClient(meta.workerUrl);
      await client.disconnect(meta.deviceToken);
    }
    await store.setPendingPair(null);
    await store.setSyncMeta({
      workerUrl: meta.workerUrl,
      deviceId: null,
      deviceName: "",
      deviceToken: null,
      revision: 0,
      lastSyncAt: null,
      lastError: null,
    });
    return { ok: true, data: { ok: true } };
  }

  async function ensureTouchGestureRegistered(): Promise<boolean> {
    if (!api.scripting.registerContentScripts) return false;

    const spec = {
      id: TOUCH_GESTURE_SCRIPT_ID,
      matches: ["https://*/*", "http://*/*"],
      js: [TOUCH_GESTURE_SCRIPT_FILE],
      runAt: "document_idle" as const,
      persistAcrossSessions: true,
      allFrames: false,
    };

    try {
      if (api.scripting.getRegisteredContentScripts) {
        const existing = await api.scripting.getRegisteredContentScripts({
          ids: [TOUCH_GESTURE_SCRIPT_ID],
        });
        if (existing.some((item) => item.id === TOUCH_GESTURE_SCRIPT_ID)) {
          return true;
        }
      }
    } catch {
      // Fall through to register directly
    }

    try {
      await api.scripting.registerContentScripts([spec]);
      return true;
    } catch {
      // Handle duplicate ID or stale registration on platforms where getRegisteredContentScripts is unavailable
      try {
        await api.scripting.unregisterContentScripts?.({ ids: [TOUCH_GESTURE_SCRIPT_ID] });
        await api.scripting.registerContentScripts([spec]);
        return true;
      } catch {
        return false;
      }
    }
  }

  async function ensureTouchGestureUnregistered(): Promise<void> {
    if (!api.scripting.unregisterContentScripts) return;
    try {
      if (api.scripting.getRegisteredContentScripts) {
        const existing = await api.scripting.getRegisteredContentScripts({
          ids: [TOUCH_GESTURE_SCRIPT_ID],
        });
        if (!existing.some((item) => item.id === TOUCH_GESTURE_SCRIPT_ID)) {
          return;
        }
      }
      await api.scripting.unregisterContentScripts({ ids: [TOUCH_GESTURE_SCRIPT_ID] });
    } catch {
      // Ignore if script was not registered or API unavailable
    }
  }

  async function injectTouchGestureIntoActiveTab(): Promise<void> {
    try {
      const [tab] = await api.tabs.query({ active: true, currentWindow: true });
      if (tab?.id === undefined || isExplicitlyRestrictedUrl(tab.url)) return;
      await api.scripting.executeScript({
        target: { tabId: tab.id },
        files: [`/${TOUCH_GESTURE_SCRIPT_FILE}`],
      });
    } catch {
      // Ignore when active tab has no host permission or is a restricted internal page
    }
  }

  let touchGestureSyncChain: Promise<unknown> = Promise.resolve();

  async function runTouchGestureSyncNow(options?: {
    injectActiveTab?: boolean;
  }): Promise<{ mode: TouchGestureMode; registered: boolean }> {
    let mode: TouchGestureMode;
    try {
      mode = await store.getTouchGestureMode();
    } catch {
      return { mode: "off", registered: false };
    }
    if (mode === "off") {
      await ensureTouchGestureUnregistered();
      return { mode, registered: false };
    }

    const registered = await ensureTouchGestureRegistered();
    if (options?.injectActiveTab) {
      await injectTouchGestureIntoActiveTab();
    }
    return { mode, registered };
  }

  function syncTouchGestureRegistration(options?: {
    injectActiveTab?: boolean;
  }): Promise<{ mode: TouchGestureMode; registered: boolean }> {
    const task = touchGestureSyncChain.then(
      () => runTouchGestureSyncNow(options),
      () => runTouchGestureSyncNow(options),
    );
    touchGestureSyncChain = task.then(
      () => undefined,
      () => undefined,
    );
    return task;
  }

  async function handleRequest(msg: BgRequest, sender?: MessageSenderLike): Promise<BgResponse> {
    if (sender?.tab !== undefined && msg.type !== "TOGGLE_TRANSLATE_SELF") {
      return { ok: false, error: "拒绝来自网页上下文的特权请求。" };
    }

    switch (msg.type) {
      case "GET_TAB_STATE": {
        const status = await getTabStatusSafe(msg.tabId);
        return { ok: true, data: status } satisfies BgResponse<TabTranslationStatus>;
      }
      case "TOGGLE_TRANSLATE": {
        return await toggleTabTranslation(msg.tabId);
      }
      case "TOGGLE_TRANSLATE_SELF": {
        const tabId = sender?.tab?.id;
        if (tabId === undefined) {
          return { ok: false, error: "无法识别当前标签页。" };
        }
        const res = await toggleTabTranslation(tabId);
        if (!res.ok) {
          await flashShortcutErrorBadge(tabId);
        }
        return res;
      }
      case "SYNC_TOUCH_GESTURE": {
        const result = await syncTouchGestureRegistration({
          injectActiveTab: msg.mode !== "off",
        });
        return { ok: true, data: result };
      }
      case "UPDATE_TAB_STYLE": {
        try {
          const status = await sendToTab(msg.tabId, {
            type: "PT_UPDATE_STYLE",
            style: msg.style,
          });
          return { ok: true, data: status } satisfies BgResponse<TabTranslationStatus>;
        } catch {
          return {
            ok: true,
            data: { active: false, total: 0, done: 0, failed: 0 },
          } satisfies BgResponse<TabTranslationStatus>;
        }
      }
      case "TEST_PROVIDER": {
        const result = await testProviderFn(msg.provider);
        return { ok: true, data: result } satisfies BgResponse<typeof result>;
      }
      case "FETCH_PROMPTS": {
        return await handleFetchPrompts();
      }
      case "PREVIEW_PROMPT_REQUEST": {
        const [config, remote, remoteGlossary] = await Promise.all([
          getConfigCached(),
          getRemotePromptsCached(),
          getRemoteGlossaryCached(),
        ]);
        const all = resolveAllPrompts(config, remote.prompts);
        const target = all.find((p) => p.id === msg.promptId) ?? resolveActivePrompt(config, remote.prompts);
        const activeGlossary = resolveActiveGlossary(config, remoteGlossary);
        const glossaryEntries = parseGlossaryBody(activeGlossary.raw).slice(0, 10);
        const messages = buildChatMessages(
          target,
          {
            pageTitle: "Scaling AI Coding Harnesses in Production",
            pageDescription: "Notes on architecture, evaluation harnesses, and operating margins.",
            pageOutline: [
              "# Scaling AI Coding Harnesses in Production",
              "## Architecture Overview",
              "## Cost and Margin Analysis",
            ],
            ...(glossaryEntries.length > 0 ? { glossaryEntries } : {}),
            targetLang: config.targetLang,
          },
          [
            {
              id: "b1",
              text:
                msg.sampleText?.trim() ||
                "Run {{c0}} to evaluate the Harness without degrading operating margins.",
            },
          ],
        );
        return { ok: true, data: { prompt: target, messages } };
      }
      case "SYNC_START_PAIR": {
        return await handleSyncStartPair(msg.workerUrl, msg.deviceName);
      }
      case "SYNC_POLL_PAIR": {
        return await handleSyncPollPair();
      }
      case "SYNC_CANCEL_PAIR": {
        pairPoller.stop();
        await store.setPendingPair(null);
        return { ok: true, data: null };
      }
      case "SYNC_PULL": {
        return await handleSyncPull(msg.force);
      }
      case "SYNC_PUSH": {
        return await handleSyncPush(msg.force);
      }
      case "SYNC_DISCONNECT": {
        return await handleSyncDisconnect();
      }
      default:
        return { ok: false, error: "Unknown request" } satisfies BgResponse;
    }
  }

  function register(): void {
    void pairPoller.resumeIfPending();
    void syncTouchGestureRegistration();

    api.runtime.onInstalled?.addListener(() => {
      void syncTouchGestureRegistration();
    });
    api.runtime.onStartup?.addListener(() => {
      void syncTouchGestureRegistration();
    });

    api.storage.onChanged.addListener((changes, area) => {
      if (area !== "local") return;
      if (STORAGE_KEYS.config in changes) {
        cachedConfigPromise = null;
      }
      if (
        STORAGE_KEYS.remotePrompts in changes ||
        STORAGE_KEYS.remotePromptsFetchedAt in changes
      ) {
        cachedRemotePromptsPromise = null;
      }
      if (STORAGE_KEYS.remoteGlossary in changes) {
        cachedRemoteGlossaryPromise = null;
      }
    });

    api.tabs.onRemoved?.addListener((tabId) => {
      clearBadgeErrorTimer(tabId);
      badgeActiveState.delete(tabId);
    });

    api.commands?.onCommand?.addListener((command) => {
      if (command !== "toggle-translate") return;
      void (async () => {
        const [tab] = await api.tabs.query({ active: true, currentWindow: true });
        if (tab?.id !== undefined) {
          const res = await toggleTabTranslation(tab.id);
          if (!res.ok) {
            await flashShortcutErrorBadge(tab.id);
          }
        }
      })();
    });

    api.runtime.onConnect.addListener((port) => {
      if (port.name === "pt-translate") {
        void handleTranslatePort(port);
      }
    });

    api.runtime.onMessage.addListener((raw, sender, sendResponse) => {
      const msg = raw as
        | BgRequest
        | { type: "PT_PROGRESS"; status?: TabTranslationStatus }
        | undefined;
      if (!msg?.type) return;

      if (msg.type === "PT_PROGRESS") {
        if (sender.tab?.id !== undefined && msg.status) {
          void updateBadge(sender.tab.id, msg.status.active);
        }
        return;
      }

      void (async () => {
        try {
          sendResponse(await handleRequest(msg, sender));
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          sendResponse({ ok: false, error: message } satisfies BgResponse);
        }
      })();

      return true;
    });
  }

  function dispose(): void {
    pairPoller.stop();
    for (const timer of badgeErrorTimers.values()) {
      clearTimeout(timer);
    }
    badgeErrorTimers.clear();
    badgeActiveState.clear();
  }

  return {
    register,
    dispose,
    sendToTab,
    ensureInjectedAndPing,
    getTabStatusSafe,
    toggleTabTranslation,
    syncTouchGestureRegistration,
    handleTranslatePort,
    handleRequest,
  };
}
