import type { TouchGestureMode } from "@plain-translate/shared";

export const TOUCH_GESTURE_STORAGE_KEY = "pt_touch_gesture_mode";
export const TOUCH_GESTURE_SCRIPT_ID = "pt-touch-gesture";
export const TOUCH_GESTURE_SCRIPT_FILE = "content-scripts/touch-gesture.js";

export function normalizeTouchGestureMode(raw: unknown): TouchGestureMode {
  if (raw === "three-finger" || raw === "four-finger") return raw;
  return "off";
}

export interface TouchPointLike {
  readonly identifier: number;
  readonly clientX: number;
  readonly clientY: number;
}

export interface TouchListLike {
  readonly length: number;
  readonly [index: number]: TouchPointLike | undefined;
}

export interface TouchEventLike {
  readonly isTrusted?: boolean;
  readonly touches: TouchListLike;
  readonly changedTouches: TouchListLike;
  readonly target?: EventTarget | null;
}

export interface TouchCapabilityEnv {
  ua?: string;
  maxTouchPoints?: number;
  matchMedia?: ((query: string) => { matches: boolean }) | undefined;
}

export function detectTouchCapability(env?: TouchCapabilityEnv): boolean {
  const ua = env?.ua ?? (typeof navigator !== "undefined" ? navigator.userAgent : "");
  if (/iPhone|iPad|iPod/i.test(ua)) return true;

  const maxTouchPoints =
    env?.maxTouchPoints ?? (typeof navigator !== "undefined" ? navigator.maxTouchPoints ?? 0 : 0);
  if (maxTouchPoints > 1) return true;

  const mm = env?.matchMedia ?? (typeof window !== "undefined" ? window.matchMedia?.bind(window) : undefined);
  if (mm) {
    try {
      if (mm("(any-pointer: coarse)").matches || mm("(pointer: coarse)").matches) {
        return true;
      }
    } catch {
      // Ignore matchMedia errors in partial environments
    }
  }
  return false;
}

export function touchGestureFingerCount(mode: TouchGestureMode): 3 | 4 | null {
  if (mode === "three-finger") return 3;
  if (mode === "four-finger") return 4;
  return null;
}

export function touchGestureLabel(mode: TouchGestureMode): string {
  if (mode === "three-finger") return "三指轻点";
  if (mode === "four-finger") return "四指轻点";
  return "关闭";
}

const EDITABLE_TAGS = new Set(["INPUT", "TEXTAREA", "SELECT"]);

export function isEditableEventTarget(target: EventTarget | null | undefined): boolean {
  if (!target || typeof target !== "object") return false;
  let el: Element | null = null;
  if ("nodeType" in target) {
    const node = target as Node;
    el = node.nodeType === 1 ? (node as Element) : node.parentElement;
  }
  if (!el) return false;
  if (EDITABLE_TAGS.has(el.tagName)) return true;
  if ((el as HTMLElement).isContentEditable === true) return true;
  if (typeof el.closest === "function") {
    const editableAncestor = el.closest(
      'input, textarea, select, [contenteditable=""], [contenteditable="true"], [contenteditable="plaintext-only"]',
    );
    if (editableAncestor) return true;
  }
  return false;
}

export interface TouchGestureRecognizerOptions {
  getMode: () => TouchGestureMode;
  onTrigger: () => void;
  now?: () => number;
  maxDurationMs?: number;
  maxMovePx?: number;
  cooldownMs?: number;
}

export interface TouchGestureRecognizer {
  handleTouchStart: (event: TouchEventLike) => void;
  handleTouchMove: (event: TouchEventLike) => void;
  handleTouchEnd: (event: TouchEventLike) => void;
  handleTouchCancel: (event?: Pick<TouchEventLike, "isTrusted">) => void;
  reset: () => void;
}

export function createTouchGestureRecognizer(
  options: TouchGestureRecognizerOptions,
): TouchGestureRecognizer {
  const now = options.now ?? (() => Date.now());
  const maxDurationMs = options.maxDurationMs ?? 450;
  const maxMovePx = options.maxMovePx ?? 18;
  const cooldownMs = options.cooldownMs ?? 600;

  let active = false;
  let invalidated = false;
  let startedAt = 0;
  let maxTouches = 0;
  let lastTriggerAt: number | null = null;
  const startPoints = new Map<number, { x: number; y: number }>();

  function reset(): void {
    active = false;
    invalidated = false;
    startedAt = 0;
    maxTouches = 0;
    startPoints.clear();
  }

  function handleTouchStart(event: TouchEventLike): void {
    // Reject untrusted synthetic TouchEvents dispatched by page scripts
    if (event.isTrusted !== true) return;

    const required = touchGestureFingerCount(options.getMode());
    if (required === null) {
      reset();
      return;
    }

    if (!active) {
      active = true;
      invalidated = isEditableEventTarget(event.target);
      startedAt = now();
      maxTouches = 0;
      startPoints.clear();
    } else if (isEditableEventTarget(event.target)) {
      invalidated = true;
    }

    for (let i = 0; i < event.changedTouches.length; i++) {
      const t = event.changedTouches[i];
      if (t && !startPoints.has(t.identifier)) {
        startPoints.set(t.identifier, { x: t.clientX, y: t.clientY });
      }
    }

    const currentCount = event.touches.length;
    if (currentCount > maxTouches) {
      maxTouches = currentCount;
    }
    if (maxTouches > required) {
      invalidated = true;
    }
  }

  function handleTouchMove(event: TouchEventLike): void {
    if (event.isTrusted !== true) return;
    if (!active || invalidated) return;

    for (let i = 0; i < event.changedTouches.length; i++) {
      const t = event.changedTouches[i];
      if (!t) continue;
      const start = startPoints.get(t.identifier);
      if (!start) continue;
      const dist = Math.hypot(t.clientX - start.x, t.clientY - start.y);
      if (dist > maxMovePx) {
        invalidated = true;
        return;
      }
    }
  }

  function handleTouchEnd(event: TouchEventLike): void {
    if (event.isTrusted !== true) return;
    if (!active) return;

    // Wait until every finger in the current sequence has lifted
    if (event.touches.length > 0) return;

    const required = touchGestureFingerCount(options.getMode());
    const finishedAt = now();
    const duration = finishedAt - startedAt;
    const isValid =
      required !== null &&
      !invalidated &&
      maxTouches === required &&
      duration >= 0 &&
      duration <= maxDurationMs;

    reset();

    if (!isValid) return;

    if (lastTriggerAt !== null && finishedAt - lastTriggerAt < cooldownMs) {
      return;
    }

    lastTriggerAt = finishedAt;
    options.onTrigger();
  }

  function handleTouchCancel(event?: Pick<TouchEventLike, "isTrusted">): void {
    if (event && event.isTrusted !== true) return;
    reset();
  }

  return {
    handleTouchStart,
    handleTouchMove,
    handleTouchEnd,
    handleTouchCancel,
    reset,
  };
}
