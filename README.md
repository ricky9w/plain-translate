# Plain Translate

[English](README.md) · [简体中文](README.zh-CN.md)

An open-source, zero-injection bilingual web page translator for Chrome (MV3) and Safari (macOS & iOS). Bring your own OpenAI-compatible API, manage prompts and glossaries in read-only GitHub repositories, and optionally sync encrypted settings across devices through a self-hosted Cloudflare Worker.

## Architecture Principles

- **Zero default injection.** `manifest.json` declares no static `content_scripts` and requests no `<all_urls>` host permission. The DOM translator injects on demand via `activeTab` and `scripting` only when you trigger translation from the popup or keyboard shortcut (`Alt+A`, `⌥+A` on macOS). Restoring the original page removes all injected translation nodes, stylesheets, and observers.
- **Opt-in touch gesture.** On touch devices, a 3-finger or 4-finger tap trigger is available under **Sync → Local Settings** (off by default). Enabling it requests website access and dynamically registers a lightweight gesture listener that accepts only native `isTrusted` touch events; the main translator still loads only on trigger.
- **Transparent prompts and context.** Every built-in, local, and GitHub-hosted prompt can be inspected inside the popup, including a one-click preview of the exact `messages` JSON payload sent to the model. GitHub sources are strictly read-only.
- **Safe DOM rendering.** Inline code elements (`<code>`, `<kbd>`, `<samp>`) are isolated with placeholders (`{{c0}}`, `{{c1}}`) before translation and restored as plain DOM text nodes via `textContent`.
- **Single-user encrypted sync.** The optional sync backend runs on your own Cloudflare Workers + D1 account behind Cloudflare Access. Paired devices receive revocable Bearer tokens; LLM API keys, GitHub tokens, and one-time pairing tokens are encrypted at rest with `AES-256-GCM`, and `revision` optimistic locking prevents multi-device overwrites.

## Scope

Plain Translate focuses strictly on interlinear bilingual reading for web articles and documentation. It intentionally omits video/subtitle translation, floating page widgets, and vocabulary/flashcard notebooks.

## Quick Start

### Install from Store

- **Chrome Web Store**: [Plain Translate](https://chromewebstore.google.com/detail/gnkcibejhmemickjpfigajhadbfeljkl)
- **App Store (iOS / iPadOS Safari)**: [Plain Translate](https://apps.apple.com/app/id6843982104)

### Load from Source (Chrome)

```bash
bun install
bun run build:chrome
```

1. Open `chrome://extensions` and enable **Developer mode**.
2. Click **Load unpacked** and select `packages/extension/.output/chrome-mv3`.
3. Open the popup, add an OpenAI-compatible endpoint under **Models**, and trigger translation with **Translate** or `Alt+A`.

### Build for Safari (macOS & iOS)

The Xcode project lives in `packages/extension/safari/Plain Translate/` (targets macOS 13.3+ and iOS 17.0+).

```bash
bun install
just sync-safari
```

Open `packages/extension/safari/Plain Translate/Plain Translate.xcodeproj` in Xcode, select your Signing Team, and run the macOS or iOS scheme. See [docs/SAFARI_BUILD.md](docs/SAFARI_BUILD.md) for local signing and simulator verification, and [docs/IOS_RELEASE.md](docs/IOS_RELEASE.md) for App Store CLI releases.

## Prompts & Glossary Format (Read-Only GitHub)

Host Markdown files under `prompts/` (or any configured directory) in a public or private GitHub repository. By default, the extension points to `ricky9w/plain-translate` (`prompts/`).

### Prompt File (`prompts/*.md`)

```markdown
---
id: default
kind: prompt
name: General Bilingual
description: Principle-driven bilingual translation with page context and glossary matching.
temperature: 0.2
---
You are translating web content into {{target_lang}} for interlinear bilingual reading.
Keep inline placeholders such as {{c0}}, {{c1}} verbatim.
```

The runtime wraps your prompt body with `<instructions>`, session-frozen `<page_context>` (title, description, heading outline), lexically matched `<glossary>`, and `<output_protocol>` enforcing JSON output. Supported template variables: `{{target_lang}}`, `{{page_title}}`.

### Glossary File (`prompts/glossary.md`)

A single Markdown file with `kind: glossary` defines per-line terminology rules. Before translating a page, the content script scans visible text against the glossary and injects only the rules that actually appear on that page.

```markdown
---
id: default-glossary
kind: glossary
name: Default Glossary
---
# Keep verbatim
Harness
LLM

# Fixed translation
drawdown => 回撤 | Finance context
idempotent => 幂等 | Engineering context
```

## Self-Hosted Sync (`packages/sync-worker`)

To sync providers, prompts, and glossary overrides across Chrome and Safari devices, deploy `packages/sync-worker` to your own Cloudflare account. Setup steps for D1 migrations, `ENCRYPTION_KEY`, and Cloudflare Access rules are in [docs/SELF_HOSTING.md](docs/SELF_HOSTING.md).

## Repository Layout

| Path | Role |
|---|---|
| `packages/shared/` | Shared TypeScript types, default config, and strict payload validation |
| `packages/extension/` | WXT + Svelte 5 popup UI, on-demand vanilla TS DOM engine, and Safari Xcode project |
| `packages/sync-worker/` | Single-user Cloudflare Worker + D1 sync backend with Cloudflare Access & AES-256-GCM |
| `prompts/` | Default prompt (`default.md`) and glossary (`glossary.md`) |
| `evals/` | Automated prompt evaluation harness and regression cases ([evals/README.md](evals/README.md)) |
| `scripts/` | Safari bundle verification, headless iOS Simulator smoke test, prompt eval, and ASC status CLI |

## Development Commands

```bash
bun install       # Install workspace dependencies
just check        # Typecheck (tsc + svelte-check) and static Safari bundle parity check
just test         # Run Vitest unit tests across shared, extension, and sync-worker
just build        # Build Chrome MV3, Safari MV3, and Cloudflare sync worker
just check-safari # Full Safari bundle parity + iOS & macOS xcodebuild check
```

## Privacy & License

- **Privacy**: No telemetry, no analytics, and no developer-operated servers. Read the full policy in [PRIVACY.md](PRIVACY.md).
- **License**: [MIT](LICENSE)
