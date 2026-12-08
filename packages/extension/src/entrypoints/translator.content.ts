import { browser } from "wxt/browser";
import { defineContentScript } from "wxt/utils/define-content-script";
import { initTranslatorContentScript } from "../core/dom/content-entry.js";

export default defineContentScript({
  registration: "runtime",
  main() {
    initTranslatorContentScript({
      runtime: browser.runtime as unknown as Parameters<typeof initTranslatorContentScript>[0]["runtime"],
    });
  },
});
