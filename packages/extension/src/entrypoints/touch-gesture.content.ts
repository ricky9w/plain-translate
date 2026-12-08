import { browser } from "wxt/browser";
import { defineContentScript } from "wxt/utils/define-content-script";
import { initTouchGestureContentScript } from "../core/touch/content-entry.js";

export default defineContentScript({
  registration: "runtime",
  main() {
    initTouchGestureContentScript({
      runtime: browser.runtime as unknown as Parameters<typeof initTouchGestureContentScript>[0]["runtime"],
      storage: browser.storage as unknown as Parameters<typeof initTouchGestureContentScript>[0]["storage"],
    });
  },
});
