# Plain Translate · 简译

[English](README.md) · [简体中文](README.zh-CN.md)

一款开源、默认零注入的双语对照网页翻译扩展，支持 Chrome（MV3）与 Safari（macOS / iOS）。使用你自己的 OpenAI 兼容模型接口，通过只读 GitHub 仓库托管提示词与术语表，并可选配合自部署的 Cloudflare Worker 实现多端加密配置同步。

## 设计原则

- **默认零注入**：`manifest.json` 不声明任何静态 `content_scripts`，也不默认申请 `<all_urls>` 权限。仅当你点击弹窗「翻译当前页」或按下快捷键（默认 `Alt+A`，macOS 为 `⌥+A`）时，才通过 `activeTab` 与 `scripting` 按需注入轻量化翻译脚本；点击「恢复原文」即刻移除全部译文节点、样式表与 Observer。
- **按需开启触控手势**：触控设备可在「同步 → 本机设置」中开启三指或四指轻点触发（默认关闭）。仅在开启后才申请网站访问权限并动态注册轻量手势监听脚本（仅响应原生 `isTrusted` 触控事件），主翻译引擎仍仅在触发时按需加载。
- **提示词与上下文完全透明**：内置、本地与 GitHub 托管的所有提示词均可在弹窗内查阅，并支持一键预览发送给模型的完整 `messages` JSON。GitHub 提示词源严格只读。
- **安全的 DOM 渲染**：翻译前将行内代码（`<code>`、`<kbd>`、`<samp>` 等）隔离为占位符（`{{c0}}`、`{{c1}}`），译文全程通过 `textContent` 与纯文本节点渲染，不使用 `innerHTML`。
- **单用户私有加密同步**：可选同步后端部署在你自己的 Cloudflare Workers + D1 上，由 Cloudflare Access 保护配对与管理页。配对后签发可按设备吊销的 Bearer Token；LLM API Key、GitHub Token 与一次性配对令牌在 D1 中均以 `AES-256-GCM` 静态加密存储，并通过 `revision` 乐观锁防止多端覆盖冲突。

## 功能边界

Plain Translate 专注网页文章与技术文档的双语对照阅读，明确不做视频/字幕翻译、网页悬浮球以及生词本等语言学习功能。

## 快速开始

### 从应用商店安装

- **Chrome Web Store**：[Plain Translate](https://chromewebstore.google.com/detail/gnkcibejhmemickjpfigajhadbfeljkl)
- **App Store（iOS / iPadOS Safari）**：[Plain Translate](https://apps.apple.com/app/id6843982104)

### 从源码加载（Chrome）

```bash
bun install
bun run build:chrome
```

1. 打开 `chrome://extensions`，开启「开发者模式」。
2. 点击「加载已解压的扩展程序」，选择 `packages/extension/.output/chrome-mv3`。
3. 打开扩展弹窗，在「模型」页添加一个 OpenAI 兼容接口，随后点击「翻译当前页」或按 `Alt+A` 开始翻译。

### 构建 Safari 扩展（macOS & iOS）

跨端 Xcode 工程位于 `packages/extension/safari/Plain Translate/`（要求 macOS 13.3+ / iOS 17.0+）：

```bash
bun install
just sync-safari
```

用 Xcode 打开 `packages/extension/safari/Plain Translate/Plain Translate.xcodeproj`，选择你的 Signing Team 后运行 macOS 或 iOS Scheme。本地自签与模拟器验证见 [docs/SAFARI_BUILD.md](docs/SAFARI_BUILD.md)，iOS App Store CLI 发版流程见 [docs/IOS_RELEASE.md](docs/IOS_RELEASE.md)。

## GitHub 提示词与术语表规范（只读）

在公开或私有 GitHub 仓库的 `prompts/` 目录（或自定义路径）下存放 Markdown 文件即可。扩展默认只读关联 `ricky9w/plain-translate` 的 `prompts/` 目录。

### 提示词文件（`prompts/*.md`）

```markdown
---
id: default
kind: prompt
name: 通用双语对照
description: 原则驱动的通用双语阅读提示词，结合页面上下文与按页匹配的术语纠偏表自适应各类题材。
temperature: 0.2
---
You are translating web content into {{target_lang}} for interlinear bilingual reading.
Keep inline placeholders such as {{c0}}, {{c1}} verbatim.
```

运行时会自动将提示词正文封装为 `<instructions>`，并按序拼接会话级 `<page_context>`（标题、摘要、大纲）、按当前页面词法命中的 `<glossary>`，以及强制 JSON 协议的 `<output_protocol>`。支持模板变量：`{{target_lang}}`、`{{page_title}}`。

### 术语表文件（`prompts/glossary.md`）

仓库内使用单个 `kind: glossary` 的 Markdown 文件维护术语规则。翻译启动时，内容脚本会扫描页面正文并仅将实际出现的词条注入提示词：

```markdown
---
id: default-glossary
kind: glossary
name: 默认术语表
---
# 仅写源词：保持原样不翻译
Harness
LLM

# 指定译法与适用语境
drawdown => 回撤 | 金融语境
idempotent => 幂等 | 工程语境
```

## 自部署同步服务（`packages/sync-worker`）

如需在 Chrome 与 Safari 多设备间同步模型配置、提示词源与本地术语表覆盖，可将 `packages/sync-worker` 部署至你自己的 Cloudflare 账号。D1 建库迁移、`ENCRYPTION_KEY` 生成与 Cloudflare Access 规则配置详见 [docs/SELF_HOSTING.md](docs/SELF_HOSTING.md)。

## 目录结构

| 路径 | 职责 |
|---|---|
| `packages/shared/` | 共享 TypeScript 类型、默认配置与严格载荷校验 |
| `packages/extension/` | WXT + Svelte 5 弹窗界面、原生 TS 按需翻译引擎与 Safari Xcode 工程 |
| `packages/sync-worker/` | 单用户 Cloudflare Worker + D1 同步后端（Cloudflare Access + AES-256-GCM） |
| `prompts/` | 默认提示词（`default.md`）与术语表（`glossary.md`） |
| `evals/` | 自动化提示词评测工具与回归用例集（[evals/README.md](evals/README.md)） |
| `scripts/` | Safari 产物闭环校验、无头 iOS 模拟器端到端冒烟、提示词评测与 ASC 状态查询脚本 |

## 常用开发命令

```bash
bun install       # 安装工作区依赖
just check        # 类型检查（tsc + svelte-check）与 Safari 静态资源一致性校验
just test         # 运行 shared / extension / sync-worker 全部 Vitest 单元测试
just build        # 构建 Chrome MV3、Safari MV3 与 Cloudflare Sync Worker
just check-safari # Safari 产物校验 + iOS / macOS 双端 xcodebuild 编译闭环
```

## 隐私与许可

- **隐私**：零遥测、零追踪、无开发者托管服务器，完整说明见 [PRIVACY.md](PRIVACY.md)。
- **协议**：[MIT](LICENSE)
