import { defineConfig } from "wxt";

export default defineConfig({
  srcDir: "src",
  modules: ["@wxt-dev/module-svelte"],
  manifest: {
    name: "Plain Translate",
    description:
      "Minimalist open-source bilingual web page translator with OpenAI-compatible APIs and GitHub-hosted prompts.",
    permissions: ["activeTab", "scripting", "storage"],
    host_permissions: ["https://api.github.com/*", "https://raw.githubusercontent.com/*"],
    optional_host_permissions: ["https://*/*", "http://*/*"],
    icons: {
      16: "icons/icon-16.png",
      32: "icons/icon-32.png",
      48: "icons/icon-48.png",
      128: "icons/icon-128.png",
    },
    commands: {
      "toggle-translate": {
        suggested_key: {
          default: "Alt+A",
          mac: "Alt+A",
        },
        description: "Toggle bilingual translation on current page",
      },
    },
  },
});
