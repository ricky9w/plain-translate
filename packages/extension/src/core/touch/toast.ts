export type TouchToastTone = "loading" | "ok" | "error";

export const TOUCH_TOAST_HOST_ID = "pt-touch-toast-host";

const TOAST_STYLES = `
:host {
  all: initial;
  position: fixed;
  left: 50%;
  bottom: calc(env(safe-area-inset-bottom, 0px) + 28px);
  transform: translateX(-50%);
  z-index: 2147483647;
  pointer-events: none;
  max-width: calc(100vw - 32px);
}

.pt-toast {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 9px 15px;
  border-radius: 999px;
  background: rgba(13, 13, 13, 0.92);
  color: #ffffff;
  font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Inter", system-ui, sans-serif;
  font-size: 13px;
  line-height: 18px;
  font-weight: 500;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  max-width: 100%;
  box-shadow: 0 8px 24px -4px rgba(13, 13, 13, 0.28), 0 2px 6px -1px rgba(13, 13, 13, 0.14);
  backdrop-filter: blur(12px);
  -webkit-backdrop-filter: blur(12px);
  opacity: 0;
  transform: translateY(6px);
  transition: opacity 150ms ease, transform 150ms ease;
}

.pt-toast.is-visible {
  opacity: 1;
  transform: translateY(0);
}

.pt-spin {
  width: 13px;
  height: 13px;
  flex: none;
  border-radius: 50%;
  border: 2px solid rgba(255, 255, 255, 0.28);
  border-top-color: #ffffff;
  animation: pt-toast-spin 0.8s linear infinite;
}

.pt-dot {
  width: 7px;
  height: 7px;
  flex: none;
  border-radius: 50%;
}

.pt-dot.ok {
  background: #40c977;
}

.pt-dot.error {
  background: #fa423e;
}

@keyframes pt-toast-spin {
  to {
    transform: rotate(360deg);
  }
}

@media (prefers-color-scheme: dark) {
  .pt-toast {
    background: rgba(38, 38, 40, 0.94);
    color: #f3f3f3;
    border: 1px solid rgba(255, 255, 255, 0.14);
    box-shadow: 0 10px 28px -4px rgba(0, 0, 0, 0.6);
  }
}

@media (prefers-reduced-motion: reduce) {
  .pt-toast {
    transition: none;
  }
  .pt-spin {
    animation: none;
  }
}
`;

export interface TouchToastOptions {
  doc?: Document;
  setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (id: ReturnType<typeof setTimeout>) => void;
}

export interface TouchToastController {
  show: (message: string, tone: TouchToastTone, durationMs?: number) => void;
  hide: () => void;
}

export function createTouchToastController(options: TouchToastOptions = {}): TouchToastController {
  const doc = options.doc ?? (typeof document !== "undefined" ? document : undefined);
  const setTimer = options.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = options.clearTimer ?? ((id) => clearTimeout(id));

  let host: HTMLElement | null = null;
  let pill: HTMLDivElement | null = null;
  let indicator: HTMLSpanElement | null = null;
  let label: HTMLSpanElement | null = null;
  let hideTimer: ReturnType<typeof setTimeout> | null = null;
  let removeTimer: ReturnType<typeof setTimeout> | null = null;

  function clearTimers(): void {
    if (hideTimer !== null) {
      clearTimer(hideTimer);
      hideTimer = null;
    }
    if (removeTimer !== null) {
      clearTimer(removeTimer);
      removeTimer = null;
    }
  }

  function removeHostNow(): void {
    if (host) {
      host.remove();
      host = null;
      pill = null;
      indicator = null;
      label = null;
    }
  }

  function ensureMounted(): boolean {
    if (!doc) return false;
    const parent = doc.documentElement ?? doc.body;
    if (!parent) return false;

    if (host && host.isConnected && pill && indicator && label) {
      return true;
    }

    const existing = doc.getElementById(TOUCH_TOAST_HOST_ID);
    existing?.remove();

    const nextHost = doc.createElement("div");
    nextHost.id = TOUCH_TOAST_HOST_ID;
    nextHost.setAttribute("data-pt-toast-host", "true");
    nextHost.setAttribute("role", "status");
    nextHost.setAttribute("aria-live", "polite");

    const nextPill = doc.createElement("div");
    nextPill.className = "pt-toast";

    const nextIndicator = doc.createElement("span");
    nextIndicator.setAttribute("aria-hidden", "true");

    const nextLabel = doc.createElement("span");
    nextPill.append(nextIndicator, nextLabel);

    if (typeof nextHost.attachShadow === "function") {
      const shadow = nextHost.attachShadow({ mode: "open" });
      const style = doc.createElement("style");
      style.textContent = TOAST_STYLES;
      shadow.append(style, nextPill);
    } else {
      nextHost.append(nextPill);
    }

    parent.appendChild(nextHost);
    host = nextHost;
    pill = nextPill;
    indicator = nextIndicator;
    label = nextLabel;
    return true;
  }

  function hide(): void {
    clearTimers();
    removeHostNow();
  }

  function show(message: string, tone: TouchToastTone, durationMs?: number): void {
    clearTimers();
    if (!ensureMounted() || !host || !pill || !indicator || !label) return;

    host.setAttribute("data-pt-toast-tone", tone);
    host.setAttribute("data-pt-toast-text", message);

    if (tone === "loading") {
      indicator.className = "pt-spin";
    } else if (tone === "ok") {
      indicator.className = "pt-dot ok";
    } else {
      indicator.className = "pt-dot error";
    }
    label.textContent = message;
    pill.classList.add("is-visible");

    const ttl = durationMs ?? (tone === "error" ? 2200 : 1400);
    hideTimer = setTimer(() => {
      hideTimer = null;
      pill?.classList.remove("is-visible");
      removeTimer = setTimer(() => {
        removeTimer = null;
        removeHostNow();
      }, 160);
    }, ttl);
  }

  return { show, hide };
}
