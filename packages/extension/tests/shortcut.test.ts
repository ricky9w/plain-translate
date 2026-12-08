import { describe, expect, it } from "vitest";
import {
  TOGGLE_TRANSLATE_COMMAND,
  detectShortcutPlatform,
  formatShortcutDisplay,
  readToggleShortcut,
} from "../src/core/ui/shortcut.js";

const UA_CHROME_MAC =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36";
const UA_EDGE_WIN =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36 Edg/136.0.0.0";
const UA_SAFARI_MAC =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.0 Safari/605.1.15";
const UA_SAFARI_IOS =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 19_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/19.0 Mobile/15E148 Safari/604.1";

describe("shortcut formatting and platform detection", () => {
  it("formats macOS and non-macOS shortcuts consistently", () => {
    expect(formatShortcutDisplay("⌥A", true)).toBe("⌥ + A");
    expect(formatShortcutDisplay("Alt+A", true)).toBe("⌥ + A");
    expect(formatShortcutDisplay("⌥⇧T", true)).toBe("⌥ + ⇧ + T");
    expect(formatShortcutDisplay("⌘⇧Space", true)).toBe("⌘ + ⇧ + Space");
    expect(formatShortcutDisplay("MacCtrl+Shift+a", true)).toBe("⌃ + ⇧ + A");

    expect(formatShortcutDisplay("Alt+A", false)).toBe("Alt + A");
    expect(formatShortcutDisplay("Ctrl+Shift+t", false)).toBe("Ctrl + Shift + T");
    expect(formatShortcutDisplay("", true)).toBeNull();
    expect(formatShortcutDisplay("   ", false)).toBeNull();
    expect(formatShortcutDisplay(undefined, true)).toBeNull();
  });

  it("detects browser shortcut management URL by platform", () => {
    expect(detectShortcutPlatform(UA_CHROME_MAC)).toEqual({
      isMac: true,
      isSafari: false,
      isIos: false,
      shortcutsUrl: "chrome://extensions/shortcuts",
    });
    expect(detectShortcutPlatform(UA_EDGE_WIN)).toEqual({
      isMac: false,
      isSafari: false,
      isIos: false,
      shortcutsUrl: "edge://extensions/shortcuts",
    });
    expect(detectShortcutPlatform(UA_SAFARI_MAC)).toEqual({
      isMac: true,
      isSafari: true,
      isIos: false,
      shortcutsUrl: null,
    });
    expect(detectShortcutPlatform(UA_SAFARI_IOS)).toEqual({
      isMac: false,
      isSafari: true,
      isIos: true,
      shortcutsUrl: null,
    });
  });

  it("reads dynamic toggle-translate shortcut and handles unset / unsupported environments", async () => {
    const customChrome = await readToggleShortcut(
      {
        getAll: async () => [{ name: TOGGLE_TRANSLATE_COMMAND, shortcut: "⌥⇧K" }],
      },
      UA_CHROME_MAC,
    );
    expect(customChrome).toMatchObject({
      supported: true,
      raw: "⌥⇧K",
      display: "⌥ + ⇧ + K",
      shortcutsUrl: "chrome://extensions/shortcuts",
    });

    // Cleared or conflicted shortcut on Chrome -> still supported, display is null
    const clearedChrome = await readToggleShortcut(
      {
        getAll: async () => [{ name: TOGGLE_TRANSLATE_COMMAND, shortcut: "" }],
      },
      UA_EDGE_WIN,
    );
    expect(clearedChrome).toMatchObject({
      supported: true,
      raw: null,
      display: null,
      shortcutsUrl: "edge://extensions/shortcuts",
    });

    // Missing commands API (e.g. iOS Safari) -> gracefully unsupported
    const noApi = await readToggleShortcut(undefined, UA_SAFARI_IOS);
    expect(noApi.supported).toBe(false);
    expect(noApi.display).toBeNull();
    expect(noApi.shortcutsUrl).toBeNull();

    // iPhone Safari echoing manifest suggested_key ("Alt+A") -> hidden cleanly on iPhone
    const iphoneEchoed = await readToggleShortcut(
      {
        getAll: async () => [{ name: TOGGLE_TRANSLATE_COMMAND, shortcut: "Alt+A" }],
      },
      UA_SAFARI_IOS,
    );
    expect(iphoneEchoed.supported).toBe(false);
    expect(iphoneEchoed.display).toBeNull();

    // iPadOS Safari reporting a shortcut -> formatted with Apple modifier symbol
    const UA_SAFARI_IPAD =
      "Mozilla/5.0 (iPad; CPU OS 19_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/19.0 Mobile/15E148 Safari/604.1";
    const ipadReported = await readToggleShortcut(
      {
        getAll: async () => [{ name: TOGGLE_TRANSLATE_COMMAND, shortcut: "Alt+A" }],
      },
      UA_SAFARI_IPAD,
    );
    expect(ipadReported).toMatchObject({
      supported: true,
      display: "⌥ + A",
      shortcutsUrl: null,
    });
  });
});
