# Privacy Policy — Plain Translate

Last updated: 2026-12-09

Plain Translate is an open-source browser extension for Chrome and Safari. The developer does not operate any backend servers, analytics pipelines, or telemetry endpoints.

## Data Collection

Plain Translate does **not** collect, track, sell, or share personal information, browsing history, or usage analytics with the developer or any advertising/analytics third party.

## Data Stored Locally on Your Device

All configuration and cached data stay inside your browser's local storage:

| Storage | Contents | Purpose |
|---|---|---|
| Browser extension local storage (`storage.local`) | Model endpoint URLs, API keys, model IDs, target language, display style, prompt/glossary settings, optional GitHub repository configuration, optional self-hosted sync worker URL and device token | Persist your preferences and credentials on your device |
| Browser extension session storage (`storage.session`) | Unsaved form drafts while editing inside the popup | Preserve unsaved input if the popup closes; cleared when the browser session ends |
| Extension IndexedDB (`plain-translate-cache`) | SHA-256 keyed cache of translated paragraph text (capped at 5,000 entries) | Avoid redundant translation API calls when revisiting the same text |

Plain Translate does not use `chrome.storage.sync`.

## Network Requests Initiated by the Extension

Plain Translate only sends network requests to destinations you explicitly configure or trigger:

| Destination | When Sent | Data Transmitted |
|---|---|---|
| **Your configured OpenAI-compatible API endpoint** | Only when you trigger page translation or click **Test Connection** | Visible text blocks from the active page, page title/description/heading outline for context, selected prompt, matched glossary terms, and your configured API key in the `Authorization` header |
| **GitHub (`api.github.com`, `raw.githubusercontent.com`)** | Only when you click **Pull** or add/edit a GitHub prompt repository | Repository owner/name/branch/path (read-only `GET` requests) and optional read-only personal access token if you configure a private repository |
| **Your self-hosted Sync Worker** (optional, off by default) | Only after you explicitly pair a self-hosted Cloudflare Worker URL | Your extension configuration snapshot (including API keys and prompt settings) over HTTPS, authenticated by a per-device revocable Bearer token and encrypted at rest in your own D1 database with AES-256-GCM |

Data sent to your chosen LLM provider is governed by that provider's own privacy policy.

## Permissions & Webpage Access

- By default, Plain Translate injects **no** scripts into any webpage. It accesses the active tab only when you click **Translate** or press the keyboard shortcut (`activeTab` + `scripting`).
- On touch devices, if you explicitly enable the optional 3-finger or 4-finger tap gesture, the extension requests website access so a lightweight touch listener can detect native taps and trigger translation on demand. You can turn this off at any time in **Sync → Local Settings**.

## Data Retention & Deletion

- You can edit or delete any configured model, API key, prompt, or sync connection directly inside the extension popup.
- Disconnecting sync revokes the device token on your self-hosted Worker and clears local sync credentials.
- Uninstalling Plain Translate permanently deletes all locally stored settings, credentials, and cached translations.

## Changes & Contact

Updates to this policy are published in this file. For privacy questions or security reports, open an issue at [github.com/ricky9w/plain-translate/issues](https://github.com/ricky9w/plain-translate/issues).

---

# 隐私政策 · Plain Translate（简译）

最后更新：2026-12-09

Plain Translate 是一款开源的 Chrome 与 Safari 浏览器扩展。开发者不运营任何后台服务器，也不包含任何统计分析或遥测追踪。

## 数据收集

Plain Translate **不**收集、追踪、出售或向开发者及任何第三方广告/分析机构共享个人身份信息、浏览历史或使用行为数据。

## 本地存储的数据

所有配置与缓存均保存在你的浏览器本地：

- **扩展本地存储（`storage.local`）**：保存模型 Endpoint URL、API Key、模型名、目标语言、译文样式、提示词与术语表配置、可选的 GitHub 只读仓库配置，以及可选的自托管同步地址与设备令牌。
- **扩展会话存储（`storage.session`）**：仅用于暂存弹窗内未保存的表单草稿，浏览器会话结束即清除。
- **本地译文缓存（IndexedDB `plain-translate-cache`）**：按文本与模型参数的 SHA-256 哈希缓存译文（上限 5,000 条），减少重复调用模型接口。

扩展不使用 `chrome.storage.sync`。

## 扩展发起的网络请求

仅在你主动操作时向以下目标发起请求：

1. **你自行配置的 OpenAI 兼容模型接口**：仅当你主动触发翻译当前页或点击「测试连接」时，将当前页待翻译段落、页面标题/摘要/大纲上下文、所选提示词、命中的术语表词条与你的 API Key 直接发送至你配置的接口地址。对应服务商的数据处理受其自身隐私政策约束。
2. **GitHub（`api.github.com`、`raw.githubusercontent.com`）**：仅当你添加仓库或点击「拉取」时，发起只读 `GET` 请求读取提示词与术语表 Markdown 文件（如配置私有仓库，仅携带你提供的只读 Token）。
3. **你自行部署的 Sync Worker（可选，默认未启用）**：仅在你主动配对自托管 Cloudflare Worker 后，通过 HTTPS 同步配置快照（由可吊销设备令牌鉴权，并在你自己的 D1 数据库中以 AES-256-GCM 静态加密保存）。

## 网页权限说明

- 默认状态下扩展不向任何网页注入脚本，仅在你点击翻译或按下快捷键时通过 `activeTab` 与 `scripting` 访问当前标签页。
- 触控设备上若手动开启「触控手势（三指/四指轻点）」，扩展才会按需申请网站访问权限以监听原生触控手势；随时可在「同步 → 本机设置」中关闭。

## 数据删除与联系方式

- 你可随时在弹窗内删除模型、API Key、提示词或断开同步；卸载扩展会彻底清除全部本地数据与缓存。
- 如有隐私相关问题，请通过 [github.com/ricky9w/plain-translate/issues](https://github.com/ricky9w/plain-translate/issues) 联系。
