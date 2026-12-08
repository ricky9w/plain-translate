# Building & Testing Safari Extension Locally

This guide explains how to build, sign, and test the macOS and iOS Safari Web Extension from source. For Chrome setup, see [README.md](../README.md); for App Store Connect CLI releases, see [docs/IOS_RELEASE.md](IOS_RELEASE.md).

## Requirements

- macOS with Xcode installed (project targets **macOS 13.3+** and **iOS 17.0+** for Safari 16.4+ MV3 Service Worker support).
- Bun and `just` (`brew install just`).

## 1. Sync Extension Assets into Xcode

The Safari container project under `packages/extension/safari/Plain Translate/` embeds compiled WXT Safari MV3 files from `packages/extension/safari/Plain Translate/Shared (Extension)/Resources/`.

Run this whenever you change extension code under `packages/extension/src/` or `packages/shared/src/`:

```bash
bun install
just sync-safari
```

`just sync-safari` builds the Safari MV3 bundle (`wxt build -b safari --mv3`) and mirrors the output into `Shared (Extension)/Resources/`.

## 2. Run in Xcode (macOS or iOS)

1. Open `packages/extension/safari/Plain Translate/Plain Translate.xcodeproj`.
2. In **Signing & Capabilities**, select your own Apple Development Team on the app and extension targets (the repository intentionally omits a hardcoded `DEVELOPMENT_TEAM`).
3. If running on a physical device with your own Apple Developer account, change the Bundle Identifiers on the App and Extension targets to your own reverse-DNS namespace (for example, `com.yourname.plaintranslate` and `com.yourname.plaintranslate.Extension`) and update `extensionBundleIdentifier` in `Shared (App)/ViewController.swift` to match.
4. Select the **Plain Translate (macOS)** or **Plain Translate (iOS)** scheme and press **Run**.

### Enabling the Extension in Safari

- **macOS Safari**: Open **Safari → Settings → Extensions** and enable **Plain Translate**. For unsigned local development builds, enable **Develop → Allow Unsigned Extensions** in Safari first.
- **iOS / iPadOS Safari**: Open **Settings → Apps → Safari → Extensions → Plain Translate** and enable **Allow Extension**.

## 3. Automated Local Verification

Two verification scripts run entirely offline without signing credentials:

```bash
# Verify bundle parity, project.xcproj registrations, AppIcon alpha-free 1024x1024,
# and compile both iOS Simulator & macOS targets
just check-safari

# Static check only (skips xcodebuild)
just check-safari --skip-xcode

# Headless iOS Simulator real-Safari end-to-end smoke test (creates & deletes an ephemeral simulator)
just test-ios

# Same smoke test plus iPhone/iPad popup layout screenshots (light & dark)
just test-ios-layout
```

> Run `just sync-safari` before committing any extension source change. `just check` fails if `Shared (Extension)/Resources/` drifts from `packages/extension/src/`.
