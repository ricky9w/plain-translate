import { browser } from "wxt/browser";
import { defineBackground } from "wxt/utils/define-background";
import { createBackgroundRuntime } from "../core/background/runtime.js";

export default defineBackground(() => {
  const runtime = createBackgroundRuntime({
    browser: browser as unknown as Parameters<typeof createBackgroundRuntime>[0]["browser"],
  });
  runtime.register();
});
