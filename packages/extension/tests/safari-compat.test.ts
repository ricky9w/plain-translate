import {
  createDefaultSyncPayload,
  type ContentCommand,
  type SyncPayload,
  type TabTranslationStatus,
  type TouchGestureMode,
} from "@plain-translate/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createBackgroundRuntime,
  getDeviceLabelFromUa,
  normalizeBgResponse,
  type BackgroundBrowserApi,
  type MessageSenderLike,
} from "../src/core/background/runtime.js";
import {
  initTranslatorContentScript,
  RUNTIME_GUARD_KEY,
  type RuntimeGuardHandle,
} from "../src/core/dom/content-entry.js";
import type { TranslatorPort } from "../src/core/dom/controller.js";
import { createEmptyDraftState } from "../src/core/ui/draft-machine.js";
import {
  ALL_WEBSITES_ORIGINS,
  inspectTouchWebsitePermission,
  requestAllWebsitesPermission,
  requestOriginPermission,
} from "../src/core/ui/permissions.js";
import { readToggleShortcut } from "../src/core/ui/shortcut.js";
import {
  TOUCH_GESTURE_SCRIPT_FILE,
  TOUCH_GESTURE_SCRIPT_ID,
} from "../src/core/touch/gesture.js";
import {
  loadSessionDrafts,
  saveSessionDrafts,
  SESSION_DRAFT_KEY,
  type SessionStorageAreaLike,
} from "../src/shared/draft-storage.js";
import { DEFAULT_SYNC_META } from "../src/shared/storage.js";

type BrowserProfile = "chrome" | "safari";

function makeConfigWithProvider(): SyncPayload {
  const cfg = createDefaultSyncPayload();
  cfg.providers.push({
    id: "p1",
    name: "Test Model",
    baseUrl: "https://api.example.com/v1",
    apiKey: "sk-test",
    model: "gpt-4o-mini",
    maxConcurrency: 3,
    maxBatchChars: 2000,
  });
  cfg.activeProviderId = "p1";
  return cfg;
}

function createFakeBrowserEnv(options: {
  profile: BrowserProfile;
  tabs?: Map<number, { id: number; url?: string }>;
  executeScriptError?: Error;
  actionMode?: "normal" | "missing" | "throwing" | "no-text-color";
  scriptingRegistrationMode?: "normal" | "missing" | "throwing";
}) {
  const tabs =
    options.tabs ??
    new Map<number, { id: number; url?: string }>([[1, { id: 1, url: "https://example.com/article" }]]);
  const injectedTabs = new Set<number>();
  const tabActive = new Map<number, boolean>();
  const injectedFiles: Array<{ tabId: number; files: string[] }> = [];
  const registeredScripts = new Map<string, { id: string; matches: string[]; js: string[] }>();
  const badgeText = new Map<number, string>();

  let onMessageListener:
    | ((raw: unknown, sender: MessageSenderLike, sendResponse: (res: unknown) => void) => boolean | void)
    | null = null;
  let onCommandListener: ((command: string) => void) | null = null;

  const actionMode = options.actionMode ?? "normal";
  const action: BackgroundBrowserApi["action"] =
    actionMode === "missing"
      ? undefined
      : {
          async setBadgeText({ tabId, text }) {
            if (actionMode === "throwing") throw new Error("Badge unsupported");
            badgeText.set(tabId, text);
          },
          async setBadgeBackgroundColor() {
            if (actionMode === "throwing") throw new Error("Badge unsupported");
          },
          ...(actionMode === "no-text-color"
            ? {}
            : {
                async setBadgeTextColor() {
                  if (actionMode === "throwing") throw new Error("Badge unsupported");
                },
              }),
          async getBadgeText({ tabId }) {
            return badgeText.get(tabId) ?? "";
          },
        };

  const browserApi: BackgroundBrowserApi = {
    tabs: {
      async get(tabId) {
        const tab = tabs.get(tabId);
        if (!tab) throw new Error(`No tab with id ${tabId}`);
        return tab;
      },
      async query() {
        return Array.from(tabs.values());
      },
      async sendMessage(tabId, raw) {
        if (!injectedTabs.has(tabId)) {
          if (options.profile === "safari") {
            // Real Safari WebKit resolves to `undefined` when no listener exists in tab
            return undefined;
          }
          throw new Error("Could not establish connection. Receiving end does not exist.");
        }
        const cmd = raw as ContentCommand;
        if (cmd.type === "PT_PING") {
          return { active: Boolean(tabActive.get(tabId)), total: 2, done: 0, failed: 0 } satisfies TabTranslationStatus;
        }
        if (cmd.type === "PT_START") {
          tabActive.set(tabId, true);
          return { active: true, total: 2, done: 0, failed: 0 } satisfies TabTranslationStatus;
        }
        if (cmd.type === "PT_STOP") {
          tabActive.set(tabId, false);
          return { active: false, total: 0, done: 0, failed: 0 } satisfies TabTranslationStatus;
        }
        if (cmd.type === "PT_UPDATE_STYLE") {
          return { active: Boolean(tabActive.get(tabId)), total: 2, done: 0, failed: 0 } satisfies TabTranslationStatus;
        }
        return undefined;
      },
      async create() {
        return {};
      },
    },
    scripting: {
      async executeScript({ target, files }) {
        if (options.executeScriptError) {
          throw options.executeScriptError;
        }
        injectedFiles.push({ tabId: target.tabId, files });
        if (files.some((f) => f.includes("translator.js"))) {
          injectedTabs.add(target.tabId);
        }
        return [];
      },
      ...(options.scriptingRegistrationMode === "missing"
        ? {}
        : {
            async registerContentScripts(scripts) {
              if (options.scriptingRegistrationMode === "throwing") {
                throw new Error("registerContentScripts unsupported");
              }
              for (const s of scripts) {
                if (registeredScripts.has(s.id)) {
                  throw new Error(`Duplicate script ID '${s.id}'`);
                }
                registeredScripts.set(s.id, { id: s.id, matches: s.matches, js: s.js });
              }
            },
            async unregisterContentScripts(filter) {
              if (options.scriptingRegistrationMode === "throwing") {
                throw new Error("unregisterContentScripts unsupported");
              }
              const ids = filter?.ids ?? Array.from(registeredScripts.keys());
              for (const id of ids) {
                registeredScripts.delete(id);
              }
            },
            async getRegisteredContentScripts(filter) {
              if (options.scriptingRegistrationMode === "throwing") {
                throw new Error("getRegisteredContentScripts unsupported");
              }
              const ids = filter?.ids;
              return Array.from(registeredScripts.values()).filter(
                (s) => !ids || ids.includes(s.id),
              );
            },
          }),
    },
    action,
    commands: {
      onCommand: {
        addListener(fn) {
          onCommandListener = fn;
        },
      },
    },
    storage: {
      onChanged: {
        addListener() {},
      },
    },
    runtime: {
      onConnect: {
        addListener() {},
      },
      onMessage: {
        addListener(fn) {
          onMessageListener = fn;
        },
      },
    },
  };

  return {
    browserApi,
    injectedFiles,
    injectedTabs,
    registeredScripts,
    badgeText,
    sendRuntimeMessage(raw: unknown, sender: MessageSenderLike = {}): Promise<{ keepAlive: boolean | void; response: unknown }> {
      return new Promise((resolve) => {
        if (!onMessageListener) throw new Error("onMessage not registered");
        let settled = false;
        const keepAlive = onMessageListener(raw, sender, (response) => {
          if (!settled) {
            settled = true;
            resolve({ keepAlive, response });
          }
        });
        if (!keepAlive && !settled) {
          settled = true;
          resolve({ keepAlive, response: undefined });
        }
      });
    },
    triggerCommand(command: string) {
      onCommandListener?.(command);
    },
  };
}

const activeRuntimes: Array<ReturnType<typeof createBackgroundRuntime>> = [];

afterEach(() => {
  for (const rt of activeRuntimes.splice(0)) {
    rt.dispose();
  }
  vi.useRealTimers();
});

describe.each<BrowserProfile>(["chrome", "safari"])(
  "background runtime contract (%s adapter)",
  (profile) => {
    it("injects content script on demand when cold tab is toggled (regression for Safari undefined sendMessage)", async () => {
      const env = createFakeBrowserEnv({ profile });
      const config = makeConfigWithProvider();
      const rt = createBackgroundRuntime({
        browser: env.browserApi,
        storage: {
          getConfig: async () => config,
          getPendingPair: async () => null,
          getRemotePrompts: async () => ({ prompts: [], fetchedAt: null }),
          getSyncMeta: async () => ({ ...DEFAULT_SYNC_META }),
          getTouchGestureMode: async () => "off",
        },
      });
      activeRuntimes.push(rt);
      rt.register();

      // GET_TAB_STATE on cold tab must NOT inject scripts (zero-injection principle)
      const stateBefore = await rt.getTabStatusSafe(1);
      expect(stateBefore.active).toBe(false);
      expect(env.injectedFiles).toHaveLength(0);

      // First toggle injects translator.js, starts translation, and sets badge
      const started = await rt.toggleTabTranslation(1);
      expect(started).toEqual({
        ok: true,
        data: { active: true, total: 2, done: 0, failed: 0 },
      });
      expect(env.injectedFiles).toEqual([{ tabId: 1, files: ["/content-scripts/translator.js"] }]);
      expect(env.badgeText.get(1)).toBe("译");

      // Second toggle stops without re-injecting and clears badge
      const stopped = await rt.toggleTabTranslation(1);
      expect(stopped).toEqual({
        ok: true,
        data: { active: false, total: 0, done: 0, failed: 0 },
      });
      expect(env.injectedFiles).toHaveLength(1);
      expect(env.badgeText.get(1)).toBe("");
    });

    it("returns NO_PROVIDER cleanly after injecting when no provider is configured", async () => {
      const env = createFakeBrowserEnv({ profile });
      const rt = createBackgroundRuntime({
        browser: env.browserApi,
        storage: {
          getConfig: async () => createDefaultSyncPayload(),
          getPendingPair: async () => null,
        },
      });
      activeRuntimes.push(rt);

      const res = await rt.toggleTabTranslation(1);
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.code).toBe("NO_PROVIDER");
      }
      expect(env.injectedFiles).toHaveLength(1);
    });

    it("rejects explicitly restricted internal browser URLs without calling executeScript", async () => {
      const env = createFakeBrowserEnv({
        profile,
        tabs: new Map([
          [1, { id: 1, url: "chrome://extensions" }],
          [2, { id: 2, url: "safari-web-extension://uuid/popup.html" }],
          [3, { id: 3, url: "about:blank" }],
        ]),
      });
      const rt = createBackgroundRuntime({
        browser: env.browserApi,
        storage: { getConfig: async () => makeConfigWithProvider() },
      });
      activeRuntimes.push(rt);

      for (const tabId of [1, 2, 3]) {
        const res = await rt.toggleTabTranslation(tabId);
        expect(res.ok).toBe(false);
        if (!res.ok) {
          expect(res.error).toContain("受浏览器保护");
        }
      }
      expect(env.injectedFiles).toHaveLength(0);
    });

    it("returns async keep-alive true for BgRequest and delivers response via sendResponse", async () => {
      const env = createFakeBrowserEnv({ profile });
      const rt = createBackgroundRuntime({
        browser: env.browserApi,
        storage: {
          getConfig: async () => makeConfigWithProvider(),
          getPendingPair: async () => null,
          getTouchGestureMode: async () => "off",
        },
      });
      activeRuntimes.push(rt);
      rt.register();

      const { keepAlive, response } = await env.sendRuntimeMessage({
        type: "TOGGLE_TRANSLATE",
        tabId: 1,
      });
      expect(keepAlive).toBe(true);
      expect(response).toEqual({
        ok: true,
        data: { active: true, total: 2, done: 0, failed: 0 },
      });

      const progress = await env.sendRuntimeMessage(
        { type: "PT_PROGRESS", status: { active: true, total: 2, done: 1, failed: 0 } },
        { tab: { id: 1 } },
      );
      expect(progress.keepAlive).toBeUndefined();
    });

    it("supports TOGGLE_TRANSLATE_SELF from sender.tab.id and opt-in SYNC_TOUCH_GESTURE registration", async () => {
      const env = createFakeBrowserEnv({ profile });
      let storedTouchMode: TouchGestureMode = "off";
      const rt = createBackgroundRuntime({
        browser: env.browserApi,
        storage: {
          getConfig: async () => makeConfigWithProvider(),
          getPendingPair: async () => null,
          getTouchGestureMode: async () => storedTouchMode,
        },
      });
      activeRuntimes.push(rt);
      rt.register();
      await Promise.resolve();

      // Zero-injection default: when touch gesture is off, nothing is registered or injected
      expect(env.registeredScripts.size).toBe(0);
      expect(env.injectedFiles).toHaveLength(0);

      // Enabling three-finger gesture registers lightweight listener and injects active tab
      storedTouchMode = "three-finger";
      const enabled = await env.sendRuntimeMessage({
        type: "SYNC_TOUCH_GESTURE",
        mode: "three-finger",
      });
      expect(enabled.response).toEqual({
        ok: true,
        data: { mode: "three-finger", registered: true },
      });
      expect(env.registeredScripts.get(TOUCH_GESTURE_SCRIPT_ID)).toEqual({
        id: TOUCH_GESTURE_SCRIPT_ID,
        matches: ["https://*/*", "http://*/*"],
        js: [TOUCH_GESTURE_SCRIPT_FILE],
      });
      expect(env.injectedFiles).toContainEqual({
        tabId: 1,
        files: [`/${TOUCH_GESTURE_SCRIPT_FILE}`],
      });

      // Content script triggers TOGGLE_TRANSLATE_SELF -> injects translator.js on demand and starts translation
      const toggledOn = await env.sendRuntimeMessage(
        { type: "TOGGLE_TRANSLATE_SELF" },
        { tab: { id: 1 } },
      );
      expect(toggledOn.response).toEqual({
        ok: true,
        data: { active: true, total: 2, done: 0, failed: 0 },
      });
      expect(env.injectedFiles).toContainEqual({
        tabId: 1,
        files: ["/content-scripts/translator.js"],
      });

      // Second TOGGLE_TRANSLATE_SELF restores original DOM
      const toggledOff = await env.sendRuntimeMessage(
        { type: "TOGGLE_TRANSLATE_SELF" },
        { tab: { id: 1 } },
      );
      expect(toggledOff.response).toEqual({
        ok: true,
        data: { active: false, total: 0, done: 0, failed: 0 },
      });

      // Missing sender.tab.id returns clean error instead of throwing
      const noSender = await env.sendRuntimeMessage({ type: "TOGGLE_TRANSLATE_SELF" }, {});
      expect(noSender.response).toMatchObject({ ok: false });

      // Disabling unregisters touch-gesture content script
      storedTouchMode = "off";
      const disabled = await env.sendRuntimeMessage({
        type: "SYNC_TOUCH_GESTURE",
        mode: "off",
      });
      expect(disabled.response).toEqual({
        ok: true,
        data: { mode: "off", registered: false },
      });
      expect(env.registeredScripts.size).toBe(0);
    });
  },
);

describe("Safari / iOS specific API edge cases", () => {
  it("handles missing tab.url on Safari: succeeds if activeTab allows injection, else reports permission guidance", async () => {
    const allowedEnv = createFakeBrowserEnv({
      profile: "safari",
      tabs: new Map([[1, { id: 1, url: undefined }]]),
    });
    const rtAllowed = createBackgroundRuntime({
      browser: allowedEnv.browserApi,
      storage: { getConfig: async () => makeConfigWithProvider() },
    });
    activeRuntimes.push(rtAllowed);

    const okRes = await rtAllowed.toggleTabTranslation(1);
    expect(okRes.ok).toBe(true);

    const deniedEnv = createFakeBrowserEnv({
      profile: "safari",
      tabs: new Map([[1, { id: 1, url: undefined }]]),
      executeScriptError: new Error("Missing host permission for the tab"),
    });
    const rtDenied = createBackgroundRuntime({
      browser: deniedEnv.browserApi,
      storage: { getConfig: async () => makeConfigWithProvider() },
    });
    activeRuntimes.push(rtDenied);

    const errRes = await rtDenied.toggleTabTranslation(1);
    expect(errRes.ok).toBe(false);
    if (!errRes.ok) {
      expect(errRes.error).toContain("访问权限");
      expect(errRes.error).not.toContain("受浏览器保护");
    }
  });

  it("tolerates missing or throwing browser.action badge APIs on iOS Safari", async () => {
    for (const actionMode of ["missing", "throwing", "no-text-color"] as const) {
      const env = createFakeBrowserEnv({ profile: "safari", actionMode });
      const rt = createBackgroundRuntime({
        browser: env.browserApi,
        storage: { getConfig: async () => makeConfigWithProvider() },
      });
      activeRuntimes.push(rt);

      const res = await rt.toggleTabTranslation(1);
      expect(res.ok).toBe(true);
    }
  });

  it("normalizes undefined or malformed runtime.sendMessage responses instead of throwing", () => {
    expect(normalizeBgResponse(undefined)).toEqual({
      ok: false,
      error: expect.stringContaining("未响应"),
    });
    expect(normalizeBgResponse(null)).toEqual({
      ok: false,
      error: expect.stringContaining("未响应"),
    });
    expect(normalizeBgResponse({ unexpected: 1 })).toEqual({
      ok: false,
      error: expect.stringContaining("未响应"),
    });
    expect(normalizeBgResponse({ ok: true, data: { active: true } })).toEqual({
      ok: true,
      data: { active: true },
    });
  });

  it("degrades draft session storage cleanly when storage.session is missing or throws", async () => {
    expect(await loadSessionDrafts(1000, null)).toEqual(createEmptyDraftState());
    await expect(saveSessionDrafts(createEmptyDraftState(), null)).resolves.toBeUndefined();

    const throwingArea: SessionStorageAreaLike = {
      async get() {
        throw new Error("storage.session disabled in private browsing");
      },
      async set() {
        throw new Error("storage.session disabled in private browsing");
      },
      async remove() {
        throw new Error("storage.session disabled in private browsing");
      },
    };
    expect(await loadSessionDrafts(1000, throwingArea)).toEqual(createEmptyDraftState());
    await expect(saveSessionDrafts(createEmptyDraftState(), throwingArea)).resolves.toBeUndefined();

    const store = new Map<string, unknown>();
    const memoryArea: SessionStorageAreaLike = {
      async get(key) {
        return store.has(key) ? { [key]: store.get(key) } : {};
      },
      async set(items) {
        for (const [k, v] of Object.entries(items)) store.set(k, v);
      },
      async remove(key) {
        store.delete(key);
      },
    };
    const draftState = {
      ...createEmptyDraftState(),
      sync: {
        workerUrl: "https://pt-sync.example.com",
        deviceName: "iPhone",
        baseline: { workerUrl: "", deviceName: "" },
        updatedAt: 1000,
      },
    };
    await saveSessionDrafts(draftState, memoryArea);
    expect(store.has(SESSION_DRAFT_KEY)).toBe(true);
    expect(await loadSessionDrafts(1000, memoryArea)).toEqual(draftState);

    await saveSessionDrafts(createEmptyDraftState(), memoryArea);
    expect(store.has(SESSION_DRAFT_KEY)).toBe(false);
  });

  it("handles optional host permission requests across Safari grant, deny, reject, and missing API", async () => {
    expect(await requestOriginPermission("not-a-url", { request: async () => true })).toBe(false);
    expect(await requestOriginPermission("https://api.openai.com/v1", undefined)).toBe(true);
    expect(
      await requestOriginPermission("https://api.openai.com/v1", {
        request: async () => false,
      }),
    ).toBe(false);
    expect(
      await requestOriginPermission("https://api.openai.com/v1", {
        request: async () => {
          throw new Error("User gesture required");
        },
      }),
    ).toBe(true);

    const requested: string[][] = [];
    expect(
      await requestOriginPermission("https://openrouter.ai/api/v1", {
        request: async ({ origins }) => {
          requested.push(origins);
          return true;
        },
      }),
    ).toBe(true);
    expect(requested).toEqual([["https://openrouter.ai/*"]]);

    // All-websites permission helper for opt-in touch gesture
    expect(await requestAllWebsitesPermission(undefined)).toBe(true);
    expect(await requestAllWebsitesPermission({ request: async () => false })).toBe(false);
    expect(
      await requestAllWebsitesPermission({
        request: async () => {
          throw new Error("Safari manages website permissions in Settings");
        },
      }),
    ).toBe(true);
    const allReq: string[][] = [];
    expect(
      await requestAllWebsitesPermission({
        request: async ({ origins }) => {
          allReq.push(origins);
          return true;
        },
      }),
    ).toBe(true);
    expect(allReq).toEqual([[...ALL_WEBSITES_ORIGINS]]);

    // Live website permission inspection accurately distinguishes all / partial / none / unknown
    expect(await inspectTouchWebsitePermission(undefined)).toBe("unknown");
    expect(
      await inspectTouchWebsitePermission({
        contains: async () => true,
      }),
    ).toBe("all");
    expect(
      await inspectTouchWebsitePermission(
        {
          contains: async () => false,
          getAll: async () => ({
            origins: [
              "https://api.github.com/*",
              "https://raw.githubusercontent.com/*",
              "https://api.openai.com/*",
            ],
          }),
        },
        { excludedUrls: ["https://api.openai.com/v1"] },
      ),
    ).toBe("none");
    expect(
      await inspectTouchWebsitePermission(
        {
          contains: async () => false,
          getAll: async () => ({
            origins: ["https://api.github.com/*", "https://example.com/*"],
          }),
        },
        { excludedUrls: ["https://api.openai.com/v1"] },
      ),
    ).toBe("partial");
    expect(
      await inspectTouchWebsitePermission({
        contains: async () => false,
        getAll: async () => ({ origins: ["*://*/*"] }),
      }),
    ).toBe("all");
  });

  it("times out stalled permissions and commands IPC cleanly instead of hanging popup init", async () => {
    vi.useFakeTimers();

    // Hanging permissions.contains resolves to "unknown" at exact timeout boundary
    const hangingPerm = inspectTouchWebsitePermission(
      {
        contains: () => new Promise<boolean>(() => {}),
        getAll: () => new Promise(() => {}),
      },
      { timeoutMs: 1500 },
    );
    let permSettled = false;
    void hangingPerm.then(() => {
      permSettled = true;
    });
    await vi.advanceTimersByTimeAsync(1499);
    expect(permSettled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await hangingPerm).toBe("unknown");

    // Hanging commands.getAll resolves to unsupported cleanly at timeout boundary
    const hangingCmd = readToggleShortcut(
      {
        getAll: () => new Promise(() => {}),
      },
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Version/27.0 Safari/605.1.15",
      1500,
    );
    let cmdSettled = false;
    void hangingCmd.then(() => {
      cmdSettled = true;
    });
    await vi.advanceTimersByTimeAsync(1499);
    expect(cmdSettled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await hangingCmd).toMatchObject({ supported: false, display: null });
  });

  it("serializes rapid enable -> disable touch gesture syncs so registration never races ahead of storage", async () => {
    const env = createFakeBrowserEnv({ profile: "safari" });
    let storedMode: TouchGestureMode = "three-finger";
    let markFirstRegisterEntered!: () => void;
    const firstRegisterEntered = new Promise<void>((resolve) => {
      markFirstRegisterEntered = resolve;
    });
    let releaseFirstRegister!: () => void;
    const origRegister = env.browserApi.scripting.registerContentScripts!;
    let callCount = 0;

    env.browserApi.scripting.registerContentScripts = async (scripts) => {
      callCount += 1;
      if (callCount === 1) {
        markFirstRegisterEntered();
        await new Promise<void>((resolve) => {
          releaseFirstRegister = resolve;
        });
      }
      await origRegister(scripts);
    };

    const rt = createBackgroundRuntime({
      browser: env.browserApi,
      storage: {
        getConfig: async () => makeConfigWithProvider(),
        getTouchGestureMode: async () => storedMode,
      },
    });
    activeRuntimes.push(rt);

    // Start enabling and wait deterministically until registerContentScripts is in flight
    const p1 = rt.syncTouchGestureRegistration({ injectActiveTab: false });
    await firstRegisterEntered;

    // User immediately disables before first registration resolves
    storedMode = "off";
    const p2 = rt.syncTouchGestureRegistration({ injectActiveTab: false });

    // Unblock first registration; serialized queue must run disable afterwards and converge to unregistered
    releaseFirstRegister();
    await Promise.all([p1, p2]);
    expect(env.registeredScripts.size).toBe(0);
  });

  it("degrades SYNC_TOUCH_GESTURE cleanly when scripting.registerContentScripts is missing or throws", async () => {
    for (const mode of ["missing", "throwing"] as const) {
      const env = createFakeBrowserEnv({ profile: "safari", scriptingRegistrationMode: mode });
      const rt = createBackgroundRuntime({
        browser: env.browserApi,
        storage: {
          getConfig: async () => makeConfigWithProvider(),
          getTouchGestureMode: async () => "three-finger",
        },
      });
      activeRuntimes.push(rt);

      const res = await rt.syncTouchGestureRegistration({ injectActiveTab: true });
      expect(res).toEqual({ mode: "three-finger", registered: false });
      expect(env.injectedFiles).toContainEqual({
        tabId: 1,
        files: [`/${TOUCH_GESTURE_SCRIPT_FILE}`],
      });
    }
  });

  it("enforces content script single-init guard and async PT_START response contract", async () => {
    document.body.innerHTML = `<article><p>Hello Safari Web Extension runtime.</p></article>`;
    const fakeWin: Record<symbol, RuntimeGuardHandle | undefined> = {};
    let alive = true;
    const listeners: Array<
      (raw: unknown, sender: unknown, sendResponse: (res: unknown) => void) => boolean | void
    > = [];

    const makePort = (): TranslatorPort => ({
      postMessage() {},
      disconnect() {},
      onMessage: { addListener() {} },
      onDisconnect: { addListener() {} },
    });

    const runtime = {
      get id() {
        return alive ? "ext-safari-id" : undefined;
      },
      connect: () => makePort(),
      sendMessage: async () => undefined,
      onMessage: {
        addListener: (fn: (typeof listeners)[number]) => {
          listeners.push(fn);
        },
      },
    };

    const first = initTranslatorContentScript({
      win: fakeWin,
      runtime,
      translatorOptions: {
        doc: document,
        createVisibilityObserver: () => ({ observe() {}, unobserve() {}, disconnect() {} }),
        createMutationObserver: () => ({ observe() {}, disconnect() {} }),
      },
    });
    expect(first.initialized).toBe(true);
    expect(fakeWin[RUNTIME_GUARD_KEY]).toBeDefined();

    // Second injection while context alive must be a no-op
    const duplicate = initTranslatorContentScript({ win: fakeWin, runtime });
    expect(duplicate.initialized).toBe(false);
    expect(listeners).toHaveLength(1);

    // PT_PING responds synchronously with valid TabTranslationStatus
    let pingRes: unknown;
    const pingKeepAlive = listeners[0]!({ type: "PT_PING" }, {}, (res) => {
      pingRes = res;
    });
    expect(pingKeepAlive).toBeUndefined();
    expect(pingRes).toMatchObject({ active: false, total: 0, done: 0, failed: 0 });

    // PT_START returns true and resolves asynchronously via sendResponse
    const startRes = await new Promise<unknown>((resolve) => {
      const keepAlive = listeners[0]!(
        { type: "PT_START", style: "muted", targetLang: "zh-CN" },
        {},
        (res) => resolve(res),
      );
      expect(keepAlive).toBe(true);
    });
    expect(startRes).toMatchObject({ active: true });

    // Context invalidated -> re-injection tears down and re-initializes
    alive = false;
    const nextAliveRuntime = { ...runtime, id: "ext-safari-id-2" };
    const reinjected = initTranslatorContentScript({
      win: fakeWin,
      runtime: nextAliveRuntime,
      translatorOptions: {
        doc: document,
        createVisibilityObserver: () => ({ observe() {}, unobserve() {}, disconnect() {} }),
        createMutationObserver: () => ({ observe() {}, disconnect() {} }),
      },
    });
    expect(reinjected.initialized).toBe(true);
    reinjected.teardown?.();
  });

  it("derives readable Safari / Chrome device labels from user agent", () => {
    expect(
      getDeviceLabelFromUa(
        "Mozilla/5.0 (iPhone; CPU iPhone OS 19_0 like Mac OS X) AppleWebKit/605.1.15 Safari/604.1",
      ),
    ).toBe("Safari (iPhone)");
    expect(
      getDeviceLabelFromUa(
        "Mozilla/5.0 (iPad; CPU OS 19_0 like Mac OS X) AppleWebKit/605.1.15 Safari/604.1",
      ),
    ).toBe("Safari (iPad)");
    expect(
      getDeviceLabelFromUa(
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/27.0 Safari/605.1.15",
      ),
    ).toBe("Safari (macOS)");
    expect(
      getDeviceLabelFromUa(
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/136.0.0.0 Safari/537.36",
      ),
    ).toBe("Chrome (macOS)");
  });
});
