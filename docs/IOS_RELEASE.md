# iOS App Store Release Guide

This guide covers CLI archiving, cloud-managed signing, validation, and App Store Connect submission for Plain Translate (iOS). For local Safari development and simulator verification, see [docs/SAFARI_BUILD.md](SAFARI_BUILD.md).

## 1. Release Identifiers & Credentials

| Item | Configuration |
|---|---|
| Marketing version (`MARKETING_VERSION`) | Read from `packages/extension/package.json` (`version`) |
| Build number (`CURRENT_PROJECT_VERSION`) | Defaults to `git rev-list --count HEAD` (override via `PLAIN_TRANSLATE_BUILD_NUMBER`) |
| App Bundle ID | `cc.ricky9w.plaintranslate` (override in `store-status.ts` via `APP_BUNDLE_ID`) |
| Extension Bundle ID | `cc.ricky9w.plaintranslate.Extension` (override via `EXT_BUNDLE_ID`) |
| Export options template | `packages/extension/safari/AppStoreExportOptions.plist` (`teamID` injected at export time) |
| Export compliance | `ITSAppUsesNonExemptEncryption = false` (declared in both iOS and macOS `Info.plist`) |

### Providing App Store Connect Credentials

No signing keys or Team IDs are stored in this repository. Provide credentials through either method:

1. **Direct environment variables** (recommended for CI):
   - `ASC_KEY_ID` — App Store Connect API Key ID
   - `ASC_ISSUER_ID` — App Store Connect Issuer ID
   - `ASC_PRIVATE_KEY_PATH` — Path to `AuthKey_<KEY_ID>.p8`
   - `APPLE_TEAM_ID` — Apple Developer Team ID (required by `just build-ios`)
2. **External SOPS directory** (convenient for local CLI releases):
   - Export `PLAIN_TRANSLATE_SECRETS_DIR=/path/to/your/encrypted-secrets` in your shell profile.
   - Store SOPS-encrypted `release.enc.env` (defining `ASC_KEY_ID`, `ASC_ISSUER_ID`, `APPLE_TEAM_ID`) and `AuthKey_<KEY_ID>.p8.enc` in that directory.
   - `just build-ios`, `just upload-ios`, and `just verify-ios` decrypt into a temporary directory and delete it on exit.

## 2. CLI Release Commands

```bash
# Inspect App Store Connect state (Bundle IDs, App record, builds, TestFlight/App Store status)
just verify-ios

# Sync Safari MV3 resources, verify parity, archive, and export signed App Store IPA
# Output: artifacts/ios/PlainTranslate-<version>-b<build>.ipa
just build-ios

# Validate and upload an exported IPA to App Store Connect
just upload-ios artifacts/ios/PlainTranslate-0.1.0-b1.ipa

# Build, sign, validate, and upload in one step
just ship-ios

# Override build number when re-uploading the same marketing version
PLAIN_TRANSLATE_BUILD_NUMBER=6 just ship-ios
```

## 3. App Store Connect Submission Checklist

First-time App record creation, privacy questionnaires, and review metadata must be completed in [App Store Connect](https://appstoreconnect.apple.com/apps).

### Initial App Record (One-Time)

1. Click **+ → New App**, select **iOS**, and pick the registered Bundle ID (`cc.ricky9w.plaintranslate`, not `.Extension`).
2. Confirm with `just verify-ios` that the App record appears.

### TestFlight Internal Testing

1. Upload a build with `just ship-ios` and wait 3–10 minutes until `just verify-ios` reports `processing=VALID`.
2. Add your Apple ID to an **Internal Testing** group with automatic distribution enabled, then install via the TestFlight app.
3. On iPhone/iPad, enable the extension under **Settings → Apps → Safari → Extensions → Plain Translate**.

### App Store Submission

Under **Distribution → iOS App → Prepare for Submission**:

1. **Screenshots**: Provide at least one 6.9" (or 6.7"/6.5") iPhone screenshot set showing the container onboarding page, the Safari extension popup, and a bilingual translated webpage. Because `TARGETED_DEVICE_FAMILY = 1,2`, also include 13" iPad screenshots (or restrict to iPhone-only `"1"` in `project.xcproj`).
2. **Description & Keywords**: Describe the extension concisely as an open-source bilingual web page translator for Safari using user-supplied OpenAI-compatible API keys with no tracking.
3. **Support URL & Privacy Policy URL**:
   - Support URL: `https://github.com/ricky9w/plain-translate/issues`
   - Privacy Policy URL: `https://github.com/ricky9w/plain-translate/blob/main/PRIVACY.md` (repository must be Public before App Review checks the URL).
4. **App Privacy**: Select **Data Not Collected** (developer collects no data; webpage text is transmitted only on user trigger directly to the user's configured LLM endpoint).
5. **Pricing & Age Rating**: Free; Age Rating `4+` (all content questions `None`).
6. **App Review Notes** (critical to avoid Guideline 2.1 rejection):
   - Provide exact steps to enable the extension in **Settings → Apps → Safari → Extensions → Plain Translate** (note that optional 3-finger/4-finger touch gestures require allowing **All Websites**, while default zero-injection mode works on demand).
   - Include a temporary low-quota OpenAI-compatible Base URL, Model ID, and API Key for the reviewer to verify translation end-to-end; revoke the key after approval.

## 4. Troubleshooting

| Symptom | Resolution |
|---|---|
| `Missing ASC_KEY_ID...` | Export `ASC_KEY_ID` / `ASC_ISSUER_ID` / `APPLE_TEAM_ID` / `ASC_PRIVATE_KEY_PATH`, or set `PLAIN_TRANSLATE_SECRETS_DIR` in your shell environment. |
| `altool`: `No suitable application records were found` | Create the iOS App record for `cc.ricky9w.plaintranslate` in App Store Connect first. |
| `altool`: duplicate build number | Re-run with `PLAIN_TRANSLATE_BUILD_NUMBER=<higher integer> just ship-ios`. |
| Guideline 2.1 rejection (unable to test translation) | Verify App Review Notes include step-by-step Safari extension activation instructions and a working temporary test API key. |
| App icon validation error | Confirm `AppIcon-iOS-1024.png` is `1024x1024` with no alpha channel (`just check-safari --skip-xcode` verifies this automatically). |
