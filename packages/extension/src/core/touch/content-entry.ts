import type { BgResponse, TabTranslationStatus, TouchGestureMode } from "@plain-translate/shared";
import {
  TOUCH_GESTURE_STORAGE_KEY,
  createTouchGestureRecognizer,
  normalizeTouchGestureMode,
  type TouchEventLike,
  type TouchGestureRecognizerOptions,
} from "./gesture.js";
import { createTouchToastController, type TouchToastController } from "./toast.js";

function parseToggleResponse(raw: unknown): BgResponse<TabTranslationStatus> {
  if (
    typeof raw === "object" &&
    raw !== null &&
    typeof (raw as Partial<BgResponse<TabTranslationStatus>>).ok === "boolean"
  ) {
    return raw as BgResponse<TabTranslationStatus>;
  }
  return {
    ok: false,
    error: "扩展后台未响应，请刷新页面后重试。",
  };
}

export const TOUCH_RUNTIME_GUARD_KEY = Symbol.for("plain-translate.touch-gesture.initialized");

export interface TouchRuntimeGuardHandle {
  isAlive: () => boolean;
  teardown: () => void;
}

export interface TouchContentRuntimeLike {
  readonly id?: string;
  sendMessage: (msg: unknown) => Promise<unknown>;
}

export interface TouchContentStorageLike {
  local: {
    get: (key: string) => Promise<Record<string, unknown>>;
  };
  onChanged?: {
    addListener: (fn: (changes: Record<string, { newValue?: unknown }>, area: string) => void) => void;
    removeListener?: (fn: (changes: Record<string, { newValue?: unknown }>, area: string) => void) => void;
  };
}

export interface InitTouchGestureOptions {
  win?: Record<symbol, TouchRuntimeGuardHandle | undefined>;
  doc?: Document;
  runtime: TouchContentRuntimeLike;
  storage: TouchContentStorageLike;
  toast?: TouchToastController;
  recognizerOptions?: Pick<TouchGestureRecognizerOptions, "now" | "maxDurationMs" | "maxMovePx" | "cooldownMs">;
  toggleTimeoutMs?: number;
}

export function initTouchGestureContentScript(options: InitTouchGestureOptions): {
  initialized: boolean;
  teardown?: () => void;
} {
  const win = options.win ?? (window as unknown as Record<symbol, TouchRuntimeGuardHandle | undefined>);
  const prev = win[TOUCH_RUNTIME_GUARD_KEY];
  if (prev?.isAlive()) {
    return { initialized: false };
  }
  prev?.teardown();

  const doc = options.doc ?? document;
  const runtime = options.runtime;
  const storage = options.storage;
  const toast = options.toast ?? createTouchToastController({ doc });
  const toggleTimeoutMs = options.toggleTimeoutMs ?? 8_000;

  const isContextAlive = () => {
    try {
      return Boolean(runtime.id);
    } catch {
      return false;
    }
  };

  let mode: TouchGestureMode = "off";
  let listenersAttached = false;
  let inFlight = false;
  let activeToggleTimer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;

  const recognizer = createTouchGestureRecognizer({
    ...options.recognizerOptions,
    getMode: () => mode,
    onTrigger: () => {
      void triggerToggle();
    },
  });

  const onTouchStart = (ev: Event) => recognizer.handleTouchStart(ev as unknown as TouchEventLike);
  const onTouchMove = (ev: Event) => recognizer.handleTouchMove(ev as unknown as TouchEventLike);
  const onTouchEnd = (ev: Event) => recognizer.handleTouchEnd(ev as unknown as TouchEventLike);
  const onTouchCancel = (ev: Event) => recognizer.handleTouchCancel(ev as unknown as TouchEventLike);

  const listenerOpts: AddEventListenerOptions = { capture: true, passive: true };

  function attachListeners(): void {
    if (listenersAttached || disposed) return;
    doc.addEventListener("touchstart", onTouchStart, listenerOpts);
    doc.addEventListener("touchmove", onTouchMove, listenerOpts);
    doc.addEventListener("touchend", onTouchEnd, listenerOpts);
    doc.addEventListener("touchcancel", onTouchCancel, listenerOpts);
    listenersAttached = true;
  }

  function detachListeners(): void {
    if (!listenersAttached) return;
    doc.removeEventListener("touchstart", onTouchStart, true);
    doc.removeEventListener("touchmove", onTouchMove, true);
    doc.removeEventListener("touchend", onTouchEnd, true);
    doc.removeEventListener("touchcancel", onTouchCancel, true);
    recognizer.reset();
    listenersAttached = false;
  }

  function applyMode(next: TouchGestureMode): void {
    if (disposed) return;
    mode = next;
    if (next === "off") {
      detachListeners();
      toast.hide();
    } else {
      attachListeners();
    }
  }

  function clearActiveToggleTimer(): void {
    if (activeToggleTimer !== null) {
      clearTimeout(activeToggleTimer);
      activeToggleTimer = null;
    }
  }

  function sendToggleWithTimeout(): Promise<unknown> {
    const req = Promise.resolve(runtime.sendMessage({ type: "TOGGLE_TRANSLATE_SELF" }));
    if (toggleTimeoutMs <= 0) return req;
    return new Promise((resolve, reject) => {
      activeToggleTimer = setTimeout(() => {
        activeToggleTimer = null;
        reject(new Error("扩展后台响应超时，请重试"));
      }, toggleTimeoutMs);
      req.then(
        (val) => {
          clearActiveToggleTimer();
          resolve(val);
        },
        (err) => {
          clearActiveToggleTimer();
          reject(err);
        },
      );
    });
  }

  async function triggerToggle(): Promise<void> {
    if (disposed || inFlight || !isContextAlive()) return;
    inFlight = true;
    try {
      const raw = await sendToggleWithTimeout();
      if (disposed) return;
      const res = parseToggleResponse(raw);
      if (res.ok) {
        if (res.data.active) {
          toast.show("正在翻译当前页…", "loading");
        } else {
          toast.show("已恢复原文", "ok");
        }
      } else if (res.code === "NO_PROVIDER") {
        toast.show("尚未配置模型，请打开扩展设置", "error");
      } else {
        toast.show(res.error || "切换翻译失败", "error");
      }
    } catch (err) {
      if (!disposed) {
        const msg = err instanceof Error ? err.message : String(err);
        toast.show(msg || "切换翻译失败", "error");
      }
    } finally {
      clearActiveToggleTimer();
      inFlight = false;
    }
  }

  const handleStorageChange = (
    changes: Record<string, { newValue?: unknown }>,
    area: string,
  ) => {
    if (disposed || area !== "local") return;
    const change = changes[TOUCH_GESTURE_STORAGE_KEY];
    if (change) {
      applyMode(normalizeTouchGestureMode(change.newValue));
    }
  };

  storage.onChanged?.addListener(handleStorageChange);

  void Promise.resolve(storage.local.get(TOUCH_GESTURE_STORAGE_KEY))
    .then((res) => {
      applyMode(normalizeTouchGestureMode(res?.[TOUCH_GESTURE_STORAGE_KEY]));
    })
    .catch(() => {
      // Keep default "off" if storage is unavailable
    });

  const teardown = () => {
    disposed = true;
    clearActiveToggleTimer();
    detachListeners();
    toast.hide();
    storage.onChanged?.removeListener?.(handleStorageChange);
    if (win[TOUCH_RUNTIME_GUARD_KEY]?.teardown === teardown) {
      delete win[TOUCH_RUNTIME_GUARD_KEY];
    }
  };

  win[TOUCH_RUNTIME_GUARD_KEY] = {
    isAlive: isContextAlive,
    teardown,
  };

  return { initialized: true, teardown };
}
