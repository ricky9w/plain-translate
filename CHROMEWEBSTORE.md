# Chrome Web Store Listing — Plain Translate

> Last Updated: 2026-12-31

## Store Listing

**Extension Name** [REQUIRED]

Plain Translate

**Short Description** [REQUIRED]

Minimalist open-source bilingual web page translator with OpenAI-compatible APIs and GitHub-hosted prompts.

**Detailed Description** [REQUIRED]

Read foreign-language articles and technical documentation with side-by-side bilingual translations placed directly beneath each original paragraph.

Plain Translate is designed for readers who want full control over translation quality, prompts, and privacy. Connect any OpenAI-compatible model endpoint with your own API key, inspect the exact prompts used for translation, and optionally sync your settings across Chrome and Safari through your own private sync server.

Key features:

On-demand bilingual reading: Translations appear directly beneath original paragraphs so you can compare phrasing at a glance. Switch between Muted, Border, and Dashed display styles or restore the original page cleanly with one click.

Zero background footprint: Nothing is injected into pages while you browse normally. Translation loads only for the current tab when you click Translate or press Alt+A (Option+A on macOS).

Bring your own AI model: Configure any OpenAI-compatible provider (OpenAI, DeepSeek, OpenRouter, local Ollama, or custom gateways) with adjustable concurrency, batch size, and temperature.

Transparent prompts and glossary: Inspect every built-in, local, or GitHub-hosted prompt before use, preview the exact request sent to your model, and maintain a custom terminology glossary that keeps technical terms accurate.

Smart code and layout preservation: Inline code snippets and technical identifiers stay intact inside translated paragraphs, and newly scrolled content translates automatically as you read.

Optional cross-device sync: Pair Chrome and Safari with your own self-hosted Cloudflare Worker to keep models, prompts, and glossary settings encrypted and in sync.

How to use:

1. Click the Plain Translate icon in the toolbar and open the Models tab.
2. Add your OpenAI-compatible Base URL, API key, and Model ID, then click Save.
3. Visit any article or documentation page and click Translate (or press Alt+A) to view bilingual paragraphs.
4. Click Restore Original (or press Alt+A again) to remove all translations from the page.

Privacy first:

Plain Translate contains no analytics, ads, or developer-operated servers. Your API keys and preferences remain stored locally on your device. Webpage text is sent only when you trigger translation, and strictly to the model endpoint you configured.

Open source under the MIT License. Support and bug reports: https://github.com/ricky9w/plain-translate/issues

**Category** [REQUIRED]

Productivity

**Single Purpose** [REQUIRED]

Translates visible paragraphs on the active web page into interlinear bilingual text using a user-configured OpenAI-compatible language model.

**Primary Language** [REQUIRED]

English

## Graphics & Assets

| Asset | Dimensions | Status | Filename |
|---|---|---|---|
| Store Icon [REQUIRED] | 128×128 PNG | ✅ Ready | `packages/extension/public/icons/icon-128.png` |
| Screenshot 1 [REQUIRED] | 1280×800 | ⬜ Capture before upload | Bilingual article page with popup open |
| Screenshot 2 [RECOMMENDED] | 1280×800 | ⬜ Capture before upload | Models tab (BYO OpenAI-compatible API setup) |
| Screenshot 3 [RECOMMENDED] | 1280×800 | ⬜ Capture before upload | Prompts & Glossary inspection / message preview |
| Small Promo Tile [RECOMMENDED] | 440×280 | ⬜ Optional | |

### Screenshot Notes

- Capture real Chrome views at `1280×800` showing: (1) an English technical article translated into bilingual paragraphs with preserved inline code; (2) the popup Translate tab & style switcher; (3) the Prompts tab showing transparent prompt inspection and glossary rules.
- Redact or use placeholder API keys (`sk-demo-...`) in all screenshots.

## Permissions Justification

| Permission | Type | Justification |
|---|---|---|
| `activeTab` | permissions | Grants temporary access solely to the currently active tab when the user clicks the extension popup or presses the `Alt+A` shortcut to translate or restore that page, avoiding persistent access to all websites. |
| `scripting` | permissions | Injects the translation script into the active tab on demand when the user triggers translation, and dynamically registers the optional touch-gesture listener only if the user explicitly opts in under Sync → Local Settings. |
| `storage` | permissions | Stores user preferences (target language, translation display style, configured LLM endpoints/keys, local prompts/glossary, and optional self-hosted sync metadata) locally on the device (`storage.local`), plus temporary unsaved popup form drafts (`storage.session`). |
| `https://api.github.com/*` | host_permissions | Performs strictly read-only GET requests to fetch user-configured prompt and glossary Markdown files from GitHub repositories (defaulting to the project's public `prompts/` directory). |
| `https://raw.githubusercontent.com/*` | host_permissions | Downloads raw Markdown prompt/glossary files referenced by GitHub's Contents API when a file exceeds inline base64 size limits. |
| `https://*/*`, `http://*/*` | optional_host_permissions | Requested only at runtime on explicit user action for two specific purposes: (1) granting per-origin network access to the user's chosen OpenAI-compatible LLM endpoint or self-hosted Cloudflare Sync Worker URL, and (2) enabling the optional (off-by-default) multi-finger touch gesture listener on touch devices. Not granted on install. |

## Privacy & Data Use

### Data Collection

**Does the extension collect user data?** Yes (user-initiated webpage content and user-entered API credentials are processed locally and transmitted only to user-configured endpoints; zero data is collected by the developer).

| Data Type | Collected? | Transmitted Off-Device? | Purpose | Shared with Third Parties? |
|---|---|---|---|---|
| Personally identifiable info | No | No | — | No |
| Health info | No | No | — | No |
| Financial info | No | No | — | No |
| Authentication info | Yes (local only unless self-hosted sync enabled) | Only to user's configured LLM API / GitHub / self-hosted Worker | Authenticate requests to user-chosen LLM API, optional private GitHub prompt repo, and optional self-hosted sync Worker | Only to endpoints explicitly configured by the user |
| Personal communications | No | No | — | No |
| Location | No | No | — | No |
| Web history | No | No | — | No |
| User activity | No | No | — | No |
| Website content | Yes (on explicit trigger only) | Yes, solely to user's configured LLM endpoint | Translate visible text blocks and page title/headings on the active tab when triggered by the user | Only to the LLM provider explicitly configured by the user |

### Data Use Certification

- [x] Data is NOT sold to third parties
- [x] Data is NOT used for purposes unrelated to the extension's core functionality
- [x] Data is NOT used for creditworthiness or lending purposes

## Privacy Policy

**Privacy Policy URL** [REQUIRED]

`https://github.com/ricky9w/plain-translate/blob/main/PRIVACY.md` (ensure repository is Public before submitting to Chrome Web Store so the URL is publicly accessible without authentication).

## Packaging Checklist

Build and zip only the compiled Chrome MV3 output directory:

```bash
bun run build:chrome
mkdir -p artifacts/chrome
(cd packages/extension/.output/chrome-mv3 && zip -r ../../../../artifacts/chrome/plain-translate-0.1.2-chrome.zip .)
```

Verify the ZIP contains only runtime files (`manifest.json`, `background.js`, `popup.html`, `chunks/`, `assets/`, `content-scripts/`, `icons/`) and excludes `.git/`, `node_modules/`, `.env`, `*.map`, tests, and documentation files.

## Distribution

**Visibility**: Public  
**Regions**: All regions

## Developer Info

**Publisher Name** [REQUIRED]: ricky9w  
**Contact Email** [REQUIRED]: *(fill in Chrome Developer Dashboard account email)*  
**Support URL**: `https://github.com/ricky9w/plain-translate/issues`  
**Homepage URL**: `https://github.com/ricky9w/plain-translate`

## Version History

| Version | Date | Changes | Status |
|---|---|---|---|
| 0.1.0 | 2026-12-09 | Initial release: on-demand bilingual translation, BYO OpenAI-compatible APIs, read-only GitHub prompts & glossary, optional touch gesture, optional self-hosted Cloudflare sync | Published |
| 0.1.1 | 2026-12-09 | Fix `WorkerGlobalScope` `fetch` binding (`Illegal invocation`) in background sync client when pairing or syncing in Chrome MV3 Service Worker | Published |
| 0.1.2 | 2026-12-31 | Unclip non-overflowing height-capped containers (e.g., Amazon review cards), filter visually-hidden/screen-reader-only text and hidden inline nodes, and improve detection for mixed-content and hidden-popover leaf containers | Ready |

## Review Notes

- No remote code execution: GitHub-hosted `prompts/*.md` files are strictly plain-text LLM prompt instructions and glossary word lists parsed as data, never executed as code.
- Default zero-injection architecture: if testing translation without configuring a real key first, the popup clearly prompts the user to add an OpenAI-compatible model endpoint in the **Models** tab.
