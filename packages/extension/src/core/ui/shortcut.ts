export const TOGGLE_TRANSLATE_COMMAND = "toggle-translate";

export interface ShortcutPlatformInfo {
  isMac: boolean;
  isSafari: boolean;
  isIos: boolean;
  shortcutsUrl: string | null;
}

export interface ShortcutInfo {
  supported: boolean;
  raw: string | null;
  display: string | null;
  shortcutsUrl: string | null;
  isSafari: boolean;
  isMac: boolean;
}

export interface CommandsApiLike {
  getAll?: () => Promise<Array<{ name?: string; shortcut?: string }>>;
}

export function detectShortcutPlatform(
  ua: string = typeof navigator !== "undefined" ? navigator.userAgent : "",
): ShortcutPlatformInfo {
  const isIos = /iPhone|iPad|iPod/i.test(ua);
  const isMac = !isIos && /Macintosh|Mac OS X/i.test(ua);
  const isSafari = /Safari/i.test(ua) && !/Chrome|Chromium|Edg|OPR|Brave|Vivaldi/i.test(ua);
  const isEdge = /Edg\//i.test(ua);

  let shortcutsUrl: string | null = null;
  if (!isSafari && !isIos) {
    shortcutsUrl = isEdge ? "edge://extensions/shortcuts" : "chrome://extensions/shortcuts";
  }

  return { isMac, isSafari, isIos, shortcutsUrl };
}

const MAC_SYMBOLS = new Set(["⌃", "⌥", "⇧", "⌘"]);

function normalizeToken(token: string, isMac: boolean): string {
  const clean = token.trim();
  if (!clean) return "";

  const lower = clean.toLowerCase();
  if (lower === "alt" || lower === "option" || clean === "⌥") {
    return isMac ? "⌥" : "Alt";
  }
  if (lower === "shift" || clean === "⇧") {
    return isMac ? "⇧" : "Shift";
  }
  if (lower === "command" || lower === "cmd" || lower === "meta" || clean === "⌘") {
    return isMac ? "⌘" : "Ctrl";
  }
  if (lower === "ctrl" || lower === "control" || lower === "macctrl" || clean === "⌃") {
    return isMac ? "⌃" : "Ctrl";
  }
  if (clean.length === 1) {
    return clean.toUpperCase();
  }
  return clean;
}

export function formatShortcutDisplay(raw: string | null | undefined, isMac: boolean): string | null {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return null;

  let parts: string[];
  if (trimmed.includes("+")) {
    parts = trimmed.split("+").map((p) => p.trim()).filter(Boolean);
  } else {
    // Handle Chrome macOS compact symbol strings like "⌥A", "⌥⇧T", "⌘⇧Space"
    const chars = Array.from(trimmed);
    const modifiers: string[] = [];
    let idx = 0;
    while (idx < chars.length && MAC_SYMBOLS.has(chars[idx]!)) {
      modifiers.push(chars[idx]!);
      idx += 1;
    }
    const rest = chars.slice(idx).join("").trim();
    parts = rest ? [...modifiers, rest] : modifiers;
  }

  const normalized = parts.map((p) => normalizeToken(p, isMac)).filter(Boolean);
  if (normalized.length === 0) return null;
  return normalized.join(" + ");
}

export function createEmptyShortcutInfo(
  ua: string = typeof navigator !== "undefined" ? navigator.userAgent : "",
): ShortcutInfo {
  const platform = detectShortcutPlatform(ua);
  return {
    supported: false,
    raw: null,
    display: null,
    shortcutsUrl: platform.shortcutsUrl,
    isSafari: platform.isSafari,
    isMac: platform.isMac,
  };
}

export async function readToggleShortcut(
  commandsApi: CommandsApiLike | undefined,
  ua: string = typeof navigator !== "undefined" ? navigator.userAgent : "",
  timeoutMs = 1500,
): Promise<ShortcutInfo> {
  const platform = detectShortcutPlatform(ua);
  const isPhone = /iPhone|iPod/i.test(ua);
  // iPhone / iPod Safari does not trigger WebExtension keyboard commands even if commands.getAll() echoes manifest suggested_key
  if (isPhone || !commandsApi?.getAll) {
    return {
      supported: false,
      raw: null,
      display: null,
      shortcutsUrl: platform.shortcutsUrl,
      isSafari: platform.isSafari,
      isMac: platform.isMac,
    };
  }

  try {
    const list = await new Promise<Array<{ name?: string; shortcut?: string }>>((resolve, reject) => {
      const timer =
        timeoutMs > 0
          ? setTimeout(() => reject(new Error("commands.getAll timed out")), timeoutMs)
          : null;
      commandsApi.getAll!().then(
        (val) => {
          if (timer !== null) clearTimeout(timer);
          resolve(val);
        },
        (err) => {
          if (timer !== null) clearTimeout(timer);
          reject(err);
        },
      );
    });
    const cmd = list.find((item) => item.name === TOGGLE_TRANSLATE_COMMAND);
    const raw = cmd?.shortcut?.trim() || null;
    const display = formatShortcutDisplay(raw, platform.isMac || platform.isIos);

    // On iPadOS, only surface shortcut info if a key is actually reported
    if (platform.isIos && !display) {
      return {
        supported: false,
        raw: null,
        display: null,
        shortcutsUrl: null,
        isSafari: platform.isSafari,
        isMac: platform.isMac,
      };
    }

    return {
      supported: true,
      raw,
      display,
      shortcutsUrl: platform.shortcutsUrl,
      isSafari: platform.isSafari,
      isMac: platform.isMac,
    };
  } catch {
    return {
      supported: false,
      raw: null,
      display: null,
      shortcutsUrl: platform.shortcutsUrl,
      isSafari: platform.isSafari,
      isMac: platform.isMac,
    };
  }
}
