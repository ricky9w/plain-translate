import type { TouchGestureMode } from "@plain-translate/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  initTouchGestureContentScript,
  TOUCH_RUNTIME_GUARD_KEY,
  type TouchRuntimeGuardHandle,
} from "../src/core/touch/content-entry.js";
import {
  createTouchGestureRecognizer,
  detectTouchCapability,
  isEditableEventTarget,
  normalizeTouchGestureMode,
  TOUCH_GESTURE_STORAGE_KEY,
  touchGestureLabel,
  type TouchEventLike,
  type TouchPointLike,
} from "../src/core/touch/gesture.js";
import { createTouchToastController, TOUCH_TOAST_HOST_ID } from "../src/core/touch/toast.js";

function pt(id: number, x: number, y: number): TouchPointLike {
  return { identifier: id, clientX: x, clientY: y };
}

function makeTouchEvent(
  touches: TouchPointLike[],
  changedTouches: TouchPointLike[],
  target: EventTarget | null = null,
  isTrusted = true,
): TouchEventLike {
  return { isTrusted, touches, changedTouches, target };
}

afterEach(() => {
  vi.useRealTimers();
  document.getElementById(TOUCH_TOAST_HOST_ID)?.remove();
  document.body.innerHTML = "";
});

describe("touch capability detection & helpers", () => {
  it("detects iPhone, iPad (including desktop UA via maxTouchPoints), and coarse pointers", () => {
    expect(
      detectTouchCapability({
        ua: "Mozilla/5.0 (iPhone; CPU iPhone OS 19_0 like Mac OS X) Safari/604.1",
        maxTouchPoints: 0,
      }),
    ).toBe(true);

    // iPadOS Safari requests desktop sites using Macintosh UA, distinguished by maxTouchPoints
    expect(
      detectTouchCapability({
        ua: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Version/27.0 Safari/605.1.15",
        maxTouchPoints: 5,
      }),
    ).toBe(true);

    // iPad with Magic Keyboard still exposes (any-pointer: coarse)
    expect(
      detectTouchCapability({
        ua: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Version/27.0 Safari/605.1.15",
        maxTouchPoints: 0,
        matchMedia: (q) => ({ matches: q === "(any-pointer: coarse)" }),
      }),
    ).toBe(true);

    // Desktop macOS Safari / Chrome without touch
    expect(
      detectTouchCapability({
        ua: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/136.0.0.0 Safari/537.36",
        maxTouchPoints: 0,
        matchMedia: () => ({ matches: false }),
      }),
    ).toBe(false);
  });

  it("normalizes stored touch gesture mode safely", () => {
    expect(normalizeTouchGestureMode("three-finger")).toBe("three-finger");
    expect(normalizeTouchGestureMode("four-finger")).toBe("four-finger");
    expect(normalizeTouchGestureMode("off")).toBe("off");
    expect(normalizeTouchGestureMode("two-finger")).toBe("off");
    expect(normalizeTouchGestureMode(undefined)).toBe("off");

    expect(touchGestureLabel("off")).toBe("关闭");
    expect(touchGestureLabel("three-finger")).toBe("三指轻点");
    expect(touchGestureLabel("four-finger")).toBe("四指轻点");
  });

  it("identifies editable targets including text nodes inside contenteditable ancestors", () => {
    document.body.innerHTML = `
      <article id="art"><p id="p">Article text</p></article>
      <input id="inp" />
      <textarea id="ta"></textarea>
      <div id="ce" contenteditable="true"><span id="ce-child">Editable</span></div>
    `;
    const p = document.getElementById("p")!;
    const inp = document.getElementById("inp")!;
    const ta = document.getElementById("ta")!;
    const ceChild = document.getElementById("ce-child")!;

    expect(isEditableEventTarget(p)).toBe(false);
    expect(isEditableEventTarget(p.firstChild)).toBe(false);
    expect(isEditableEventTarget(inp)).toBe(true);
    expect(isEditableEventTarget(ta)).toBe(true);
    expect(isEditableEventTarget(ceChild)).toBe(true);
    expect(isEditableEventTarget(ceChild.firstChild)).toBe(true);
  });
});

describe("multi-finger touch gesture recognizer", () => {
  it("recognizes staggered three-finger tap and rejects two-finger or four-finger taps", () => {
    let clock = 1_000;
    let mode: TouchGestureMode = "three-finger";
    let triggers = 0;

    const rec = createTouchGestureRecognizer({
      getMode: () => mode,
      onTrigger: () => {
        triggers += 1;
      },
      now: () => clock,
      maxDurationMs: 380,
      maxMovePx: 18,
      cooldownMs: 600,
    });

    // Staggered 3 fingers landing within 40ms, lifting within 120ms -> triggers
    const f1 = pt(1, 100, 200);
    const f2 = pt(2, 160, 210);
    const f3 = pt(3, 220, 205);
    rec.handleTouchStart(makeTouchEvent([f1], [f1]));
    clock += 20;
    rec.handleTouchStart(makeTouchEvent([f1, f2], [f2]));
    clock += 20;
    rec.handleTouchStart(makeTouchEvent([f1, f2, f3], [f3]));
    clock += 60;
    rec.handleTouchEnd(makeTouchEvent([f2, f3], [f1]));
    clock += 10;
    rec.handleTouchEnd(makeTouchEvent([f3], [f2]));
    clock += 10;
    rec.handleTouchEnd(makeTouchEvent([], [f3]));
    expect(triggers).toBe(1);

    // Advance past cooldown; 2-finger tap must NOT trigger in three-finger mode
    clock += 700;
    rec.handleTouchStart(makeTouchEvent([f1, f2], [f1, f2]));
    clock += 50;
    rec.handleTouchEnd(makeTouchEvent([], [f1, f2]));
    expect(triggers).toBe(1);

    // 4-finger tap must NOT trigger in three-finger mode (exceeds required finger count)
    clock += 700;
    const f4 = pt(4, 280, 210);
    rec.handleTouchStart(makeTouchEvent([f1, f2, f3, f4], [f1, f2, f3, f4]));
    clock += 50;
    rec.handleTouchEnd(makeTouchEvent([], [f1, f2, f3, f4]));
    expect(triggers).toBe(1);

    // Switch to four-finger mode -> 4-finger tap triggers, 3-finger does not
    mode = "four-finger";
    clock += 700;
    rec.handleTouchStart(makeTouchEvent([f1, f2, f3], [f1, f2, f3]));
    clock += 50;
    rec.handleTouchEnd(makeTouchEvent([], [f1, f2, f3]));
    expect(triggers).toBe(1);

    clock += 700;
    rec.handleTouchStart(makeTouchEvent([f1, f2, f3, f4], [f1, f2, f3, f4]));
    clock += 80;
    rec.handleTouchEnd(makeTouchEvent([], [f1, f2, f3, f4]));
    expect(triggers).toBe(2);

    // Off mode never triggers
    mode = "off";
    clock += 700;
    rec.handleTouchStart(makeTouchEvent([f1, f2, f3, f4], [f1, f2, f3, f4]));
    clock += 50;
    rec.handleTouchEnd(makeTouchEvent([], [f1, f2, f3, f4]));
    expect(triggers).toBe(2);
  });

  it("checks exact duration, movement, and cooldown boundaries on controlled clock", () => {
    let clock = 5_000;
    let triggers = 0;

    const rec = createTouchGestureRecognizer({
      getMode: () => "three-finger",
      onTrigger: () => {
        triggers += 1;
      },
      now: () => clock,
      maxDurationMs: 380,
      maxMovePx: 18,
      cooldownMs: 600,
    });

    const f1 = pt(1, 100, 100);
    const f2 = pt(2, 150, 100);
    const f3 = pt(3, 200, 100);

    // Exact duration limit (380ms) and exact movement limit (18px) -> allowed
    rec.handleTouchStart(makeTouchEvent([f1, f2, f3], [f1, f2, f3]));
    rec.handleTouchMove(makeTouchEvent([pt(1, 118, 100), f2, f3], [pt(1, 118, 100)]));
    clock += 380;
    rec.handleTouchEnd(makeTouchEvent([], [f1, f2, f3]));
    expect(triggers).toBe(1);

    // Inside cooldown (599ms after previous trigger) -> suppressed
    clock += 549;
    rec.handleTouchStart(makeTouchEvent([f1, f2, f3], [f1, f2, f3]));
    clock += 50; // total 599ms since lastTriggerAt
    rec.handleTouchEnd(makeTouchEvent([], [f1, f2, f3]));
    expect(triggers).toBe(1);

    // At exact cooldown boundary (600ms since lastTriggerAt) -> triggers
    rec.handleTouchStart(makeTouchEvent([f1, f2, f3], [f1, f2, f3]));
    clock += 1; // total 600ms
    rec.handleTouchEnd(makeTouchEvent([], [f1, f2, f3]));
    expect(triggers).toBe(2);

    // Over duration limit (381ms) -> rejected
    clock += 1_000;
    rec.handleTouchStart(makeTouchEvent([f1, f2, f3], [f1, f2, f3]));
    clock += 381;
    rec.handleTouchEnd(makeTouchEvent([], [f1, f2, f3]));
    expect(triggers).toBe(2);

    // Over movement limit (19px) -> rejected (prevents scroll/pinch false triggers)
    clock += 1_000;
    rec.handleTouchStart(makeTouchEvent([f1, f2, f3], [f1, f2, f3]));
    rec.handleTouchMove(makeTouchEvent([pt(1, 119, 100), f2, f3], [pt(1, 119, 100)]));
    clock += 40;
    rec.handleTouchEnd(makeTouchEvent([], [f1, f2, f3]));
    expect(triggers).toBe(2);
  });

  it("aborts cleanly on touchcancel and ignores taps starting inside editable fields", () => {
    let clock = 10_000;
    let triggers = 0;

    const rec = createTouchGestureRecognizer({
      getMode: () => "three-finger",
      onTrigger: () => {
        triggers += 1;
      },
      now: () => clock,
    });

    const f1 = pt(1, 50, 50);
    const f2 = pt(2, 100, 50);
    const f3 = pt(3, 150, 50);

    // System gesture interruption via trusted touchcancel must reset without firing
    rec.handleTouchStart(makeTouchEvent([f1, f2, f3], [f1, f2, f3]));
    clock += 40;
    rec.handleTouchCancel({ isTrusted: true });
    rec.handleTouchEnd(makeTouchEvent([], [f1, f2, f3]));
    expect(triggers).toBe(0);

    // Untrusted synthetic touch events (page script spoofing) must be rejected completely
    clock += 700;
    rec.handleTouchStart(makeTouchEvent([f1, f2, f3], [f1, f2, f3], null, false));
    clock += 40;
    rec.handleTouchEnd(makeTouchEvent([], [f1, f2, f3], null, false));
    expect(triggers).toBe(0);

    // Untrusted touchcancel must not cancel an in-progress trusted gesture
    clock += 700;
    rec.handleTouchStart(makeTouchEvent([f1, f2, f3], [f1, f2, f3], null, true));
    rec.handleTouchCancel({ isTrusted: false });
    clock += 40;
    rec.handleTouchEnd(makeTouchEvent([], [f1, f2, f3], null, true));
    expect(triggers).toBe(1);

    // Tap inside <input> must not conflict with iOS three-finger text editing bar
    const input = document.createElement("input");
    document.body.appendChild(input);
    clock += 700;
    rec.handleTouchStart(makeTouchEvent([f1, f2, f3], [f1, f2, f3], input));
    clock += 50;
    rec.handleTouchEnd(makeTouchEvent([], [f1, f2, f3], input));
    expect(triggers).toBe(1);
  });
});

describe("transient Shadow DOM toast controller", () => {
  it("mounts on documentElement outside body and removes host completely after TTL", () => {
    vi.useFakeTimers();
    const toast = createTouchToastController({ doc: document });

    toast.show("正在翻译当前页…", "loading", 1400);
    const host = document.getElementById(TOUCH_TOAST_HOST_ID);
    expect(host).not.toBeNull();
    expect(host?.parentElement).toBe(document.documentElement);
    expect(host?.getAttribute("data-pt-toast-tone")).toBe("loading");
    expect(host?.getAttribute("data-pt-toast-text")).toBe("正在翻译当前页…");
    // Light DOM stays empty so DOM walker never touches toast text
    expect(host?.textContent).toBe("");

    // Still mounted right before TTL expires
    vi.advanceTimersByTime(1399);
    expect(document.getElementById(TOUCH_TOAST_HOST_ID)).not.toBeNull();

    // Updating resets timer and replaces tone/text
    toast.show("已恢复原文", "ok", 1400);
    expect(document.getElementById(TOUCH_TOAST_HOST_ID)?.getAttribute("data-pt-toast-text")).toBe(
      "已恢复原文",
    );

    // After TTL + fade-out (160ms), host is removed with zero DOM residue
    vi.advanceTimersByTime(1400 + 160);
    expect(document.getElementById(TOUCH_TOAST_HOST_ID)).toBeNull();
  });
});

describe("touch gesture content script entrypoint", () => {
  it("enforces single-init guard, rejects untrusted page events, reacts to storage changes, and shows toast", async () => {
    let clock = 20_000;
    let alive = true;
    let storedMode: TouchGestureMode = "three-finger";
    const sentMessages: unknown[] = [];
    const storageListeners: Array<(changes: Record<string, { newValue?: unknown }>, area: string) => void> = [];
    const shownToasts: Array<{ message: string; tone: string }> = [];
    let nextToggleRes: unknown = { ok: true, data: { active: true, total: 3, done: 0, failed: 0 } };

    // Intercept attached listeners so we can simulate both untrusted DOM events and trusted browser events
    const docListeners = new Map<string, Set<EventListener>>();
    const fakeDoc = {
      addEventListener(type: string, fn: EventListener) {
        if (!docListeners.has(type)) docListeners.set(type, new Set());
        docListeners.get(type)!.add(fn);
      },
      removeEventListener(type: string, fn: EventListener) {
        docListeners.get(type)?.delete(fn);
      },
    } as unknown as Document;

    const fakeWin: Record<symbol, TouchRuntimeGuardHandle | undefined> = {};
    const runtime = {
      get id() {
        return alive ? "ext-touch-id" : undefined;
      },
      sendMessage: async (msg: unknown) => {
        sentMessages.push(msg);
        return nextToggleRes;
      },
    };
    const storage = {
      local: {
        get: async () => ({ [TOUCH_GESTURE_STORAGE_KEY]: storedMode }),
      },
      onChanged: {
        addListener: (fn: (typeof storageListeners)[number]) => {
          storageListeners.push(fn);
        },
        removeListener: (fn: (typeof storageListeners)[number]) => {
          const idx = storageListeners.indexOf(fn);
          if (idx >= 0) storageListeners.splice(idx, 1);
        },
      },
    };

    const first = initTouchGestureContentScript({
      win: fakeWin,
      doc: fakeDoc,
      runtime,
      storage,
      toast: {
        show: (message, tone) => shownToasts.push({ message, tone }),
        hide: () => {},
      },
      recognizerOptions: { now: () => clock },
    });
    expect(first.initialized).toBe(true);
    expect(fakeWin[TOUCH_RUNTIME_GUARD_KEY]).toBeDefined();

    // Duplicate init while alive must be a no-op
    const dup = initTouchGestureContentScript({ win: fakeWin, doc: fakeDoc, runtime, storage });
    expect(dup.initialized).toBe(false);

    // Wait for initial async storage.local.get microtask to attach listeners
    await Promise.resolve();
    await Promise.resolve();

    const dispatchTap = (count: number, isTrusted: boolean) => {
      const points = Array.from({ length: count }, (_, i) => pt(i + 1, 50 + i * 40, 120));
      const startEv = { isTrusted, touches: points, changedTouches: points, target: null } as unknown as Event;
      for (const fn of docListeners.get("touchstart") ?? []) fn(startEv);

      clock += 60;
      const endEv = { isTrusted, touches: [], changedTouches: points, target: null } as unknown as Event;
      for (const fn of docListeners.get("touchend") ?? []) fn(endEv);
    };

    // Untrusted synthetic page tap must be ignored (security guard against API quota abuse)
    dispatchTap(3, false);
    await Promise.resolve();
    await Promise.resolve();
    expect(sentMessages).toHaveLength(0);
    expect(shownToasts).toHaveLength(0);

    // Trusted 3-finger tap triggers TOGGLE_TRANSLATE_SELF -> loading toast
    dispatchTap(3, true);
    await Promise.resolve();
    await Promise.resolve();
    expect(sentMessages).toEqual([{ type: "TOGGLE_TRANSLATE_SELF" }]);
    expect(shownToasts).toEqual([{ message: "正在翻译当前页…", tone: "loading" }]);

    // Second trusted 3-finger tap restores -> ok toast
    clock += 700;
    nextToggleRes = { ok: true, data: { active: false, total: 0, done: 0, failed: 0 } };
    dispatchTap(3, true);
    await Promise.resolve();
    await Promise.resolve();
    expect(shownToasts[1]).toEqual({ message: "已恢复原文", tone: "ok" });

    // NO_PROVIDER error -> error toast
    clock += 700;
    nextToggleRes = { ok: false, code: "NO_PROVIDER", error: "尚未配置翻译模型" };
    dispatchTap(3, true);
    await Promise.resolve();
    await Promise.resolve();
    expect(shownToasts[2]).toEqual({ message: "尚未配置模型，请打开扩展设置", tone: "error" });

    // Switching mode to "off" via storage detaches listeners -> taps no longer fire
    storedMode = "off";
    for (const fn of storageListeners) {
      fn({ [TOUCH_GESTURE_STORAGE_KEY]: { newValue: "off" } }, "local");
    }
    clock += 700;
    dispatchTap(3, true);
    await Promise.resolve();
    expect(sentMessages).toHaveLength(3);

    // Context invalidated -> re-init replaces guard cleanly
    alive = false;
    const reinit = initTouchGestureContentScript({
      win: fakeWin,
      doc: fakeDoc,
      runtime: { ...runtime, id: "ext-touch-id-2" },
      storage,
    });
    expect(reinit.initialized).toBe(true);
    reinit.teardown?.();
    expect(fakeWin[TOUCH_RUNTIME_GUARD_KEY]).toBeUndefined();
  });

  it("clears inFlight and shows error toast when background sendMessage hangs past timeout, allowing recovery", async () => {
    vi.useFakeTimers();
    let clock = 30_000;
    const docListeners = new Map<string, Set<EventListener>>();
    const fakeDoc = {
      addEventListener(type: string, fn: EventListener) {
        if (!docListeners.has(type)) docListeners.set(type, new Set());
        docListeners.get(type)!.add(fn);
      },
      removeEventListener(type: string, fn: EventListener) {
        docListeners.get(type)?.delete(fn);
      },
    } as unknown as Document;

    const shownToasts: Array<{ message: string; tone: string }> = [];
    let callCount = 0;
    const fakeWin: Record<symbol, TouchRuntimeGuardHandle | undefined> = {};

    const handle = initTouchGestureContentScript({
      win: fakeWin,
      doc: fakeDoc,
      toggleTimeoutMs: 8_000,
      runtime: {
        id: "ext-touch-timeout",
        sendMessage: () => {
          callCount += 1;
          if (callCount === 1) {
            // Simulate Safari killing background SW mid-IPC (never settles)
            return new Promise(() => {});
          }
          return Promise.resolve({ ok: true, data: { active: true, total: 2, done: 0, failed: 0 } });
        },
      },
      storage: {
        local: {
          get: async () => ({ [TOUCH_GESTURE_STORAGE_KEY]: "three-finger" }),
        },
      },
      toast: {
        show: (message, tone) => shownToasts.push({ message, tone }),
        hide: () => {},
      },
      recognizerOptions: { now: () => clock },
    });

    await Promise.resolve();
    await Promise.resolve();

    const dispatchTrusted3Finger = () => {
      const points = [pt(1, 50, 120), pt(2, 90, 120), pt(3, 130, 120)];
      const startEv = { isTrusted: true, touches: points, changedTouches: points, target: null } as unknown as Event;
      for (const fn of docListeners.get("touchstart") ?? []) fn(startEv);
      clock += 60;
      const endEv = { isTrusted: true, touches: [], changedTouches: points, target: null } as unknown as Event;
      for (const fn of docListeners.get("touchend") ?? []) fn(endEv);
    };

    // 1. First tap hangs in-flight
    dispatchTrusted3Finger();
    expect(callCount).toBe(1);

    // 2. Right before 8s timeout (7999ms), inFlight still suppresses duplicate requests
    clock += 700;
    await vi.advanceTimersByTimeAsync(7_999);
    dispatchTrusted3Finger();
    expect(callCount).toBe(1);
    expect(shownToasts).toHaveLength(0);

    // 3. At exact 8000ms boundary, timeout fires -> clears inFlight & shows error toast
    await vi.advanceTimersByTimeAsync(1);
    expect(shownToasts).toEqual([{ message: "扩展后台响应超时，请重试", tone: "error" }]);

    // 4. Subsequent tap recovers cleanly without page reload
    clock += 700;
    dispatchTrusted3Finger();
    await Promise.resolve();
    await Promise.resolve();
    expect(callCount).toBe(2);
    expect(shownToasts[1]).toEqual({ message: "正在翻译当前页…", tone: "loading" });

    handle.teardown?.();
  });
});
