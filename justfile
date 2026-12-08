default: check

check:
    bun run check
    bun scripts/verify-safari-bundle.ts --skip-xcode

test:
    bun run test

build:
    bun run build

# Build WXT Safari MV3 and sync into Xcode Shared (Extension)/Resources
sync-safari:
    bun run --filter '@plain-translate/extension' sync:safari

# Verify Safari bundle parity, project.xcproj registrations, AppIcon, and iOS/macOS builds
check-safari *ARGS:
    bun scripts/verify-safari-bundle.ts {{ARGS}}

# Headless iOS Simulator Safari end-to-end smoke test (offline, ephemeral simulator)
test-ios *ARGS:
    bun scripts/test-ios-safari.ts {{ARGS}}

# Headless iOS Simulator smoke test + iPhone/iPad popup layout & light/dark screenshot audit
test-ios-layout *ARGS:
    bun scripts/test-ios-safari.ts --layout {{ARGS}}

# Read marketing version from packages/extension/package.json
ios-version:
    @bun -e 'const pkg = await Bun.file("packages/extension/package.json").json(); console.log(pkg.version);'

# Compute build number from git commit count (override with PLAIN_TRANSLATE_BUILD_NUMBER)
ios-build-number:
    #!/usr/bin/env bash
    set -euo pipefail
    if [ -n "${PLAIN_TRANSLATE_BUILD_NUMBER:-}" ]; then
      echo "$PLAIN_TRANSLATE_BUILD_NUMBER"
    elif git rev-parse --verify HEAD >/dev/null 2>&1; then
      git rev-list --count HEAD
    else
      echo "1"
    fi

# Archive and export iOS App Store IPA via CLI (Apple cloud-managed distribution signing).
# Credentials: pass ASC_KEY_ID, ASC_ISSUER_ID, APPLE_TEAM_ID, and ASC_PRIVATE_KEY_PATH directly,
# or point PLAIN_TRANSLATE_SECRETS_DIR to a SOPS-encrypted directory with release.enc.env and AuthKey_<KEY_ID>.p8.enc.
build-ios: sync-safari
    #!/usr/bin/env bash
    set -euo pipefail
    bun scripts/verify-safari-bundle.ts --skip-xcode
    if [ -z "${ASC_KEY_ID:-}" ] || [ -z "${ASC_ISSUER_ID:-}" ] || [ -z "${APPLE_TEAM_ID:-}" ]; then
      if [ -n "${PLAIN_TRANSLATE_SECRETS_DIR:-}" ] && [ -f "${PLAIN_TRANSLATE_SECRETS_DIR}/release.enc.env" ]; then
        exec sops exec-env "${PLAIN_TRANSLATE_SECRETS_DIR}/release.enc.env" "$0"
      fi
      echo "Missing ASC_KEY_ID, ASC_ISSUER_ID, or APPLE_TEAM_ID (set them directly or configure PLAIN_TRANSLATE_SECRETS_DIR)." >&2
      exit 1
    fi

    tmp_dir=$(mktemp -d); trap 'rm -rf "$tmp_dir"' EXIT
    if [ -n "${ASC_PRIVATE_KEY_PATH:-}" ]; then
      key_path="$ASC_PRIVATE_KEY_PATH"
    elif [ -n "${PLAIN_TRANSLATE_SECRETS_DIR:-}" ]; then
      key_path="$tmp_dir/AuthKey_${ASC_KEY_ID}.p8"
      sops -d --input-type binary --output-type binary \
        --output "$key_path" "${PLAIN_TRANSLATE_SECRETS_DIR}/AuthKey_${ASC_KEY_ID}.p8.enc"
    else
      echo "Missing ASC_PRIVATE_KEY_PATH (or PLAIN_TRANSLATE_SECRETS_DIR)." >&2
      exit 1
    fi

    export_plist_tmp="$tmp_dir/ExportOptions.plist"
    cp "packages/extension/safari/AppStoreExportOptions.plist" "$export_plist_tmp"
    /usr/libexec/PlistBuddy -c "Delete :teamID" "$export_plist_tmp" >/dev/null 2>&1 || true
    /usr/libexec/PlistBuddy -c "Add :teamID string ${APPLE_TEAM_ID}" "$export_plist_tmp"

    version=$(just ios-version)
    build_number=$(just ios-build-number)
    project="packages/extension/safari/Plain Translate/Plain Translate.xcodeproj"
    out_dir="artifacts/ios"
    archive_path="$out_dir/PlainTranslate-iOS.xcarchive"
    export_dir="$out_dir/export"

    rm -rf "$archive_path" "$export_dir"
    mkdir -p "$out_dir"

    echo "Archiving Plain Translate (iOS) v${version} (${build_number})..."
    xcodebuild archive \
      -project "$project" \
      -scheme "Plain Translate (iOS)" \
      -configuration Release \
      -destination "generic/platform=iOS" \
      -archivePath "$archive_path" \
      DEVELOPMENT_TEAM="$APPLE_TEAM_ID" \
      MARKETING_VERSION="$version" \
      CURRENT_PROJECT_VERSION="$build_number" \
      -allowProvisioningUpdates \
      -authenticationKeyPath "$key_path" \
      -authenticationKeyID "$ASC_KEY_ID" \
      -authenticationKeyIssuerID "$ASC_ISSUER_ID"

    echo "Exporting App Store IPA..."
    xcodebuild -exportArchive \
      -archivePath "$archive_path" \
      -exportOptionsPlist "$export_plist_tmp" \
      -exportPath "$export_dir" \
      -allowProvisioningUpdates \
      -authenticationKeyPath "$key_path" \
      -authenticationKeyID "$ASC_KEY_ID" \
      -authenticationKeyIssuerID "$ASC_ISSUER_ID"

    ipa_src="$export_dir/Plain Translate.ipa"
    ipa_dest="$out_dir/PlainTranslate-${version}-b${build_number}.ipa"
    cp "$ipa_src" "$ipa_dest"
    echo "Exported IPA: $ipa_dest"

# Validate and upload an IPA to App Store Connect (TestFlight & App Store)
upload-ios IPA:
    #!/usr/bin/env bash
    set -euo pipefail
    if [ -z "${ASC_KEY_ID:-}" ] || [ -z "${ASC_ISSUER_ID:-}" ]; then
      if [ -n "${PLAIN_TRANSLATE_SECRETS_DIR:-}" ] && [ -f "${PLAIN_TRANSLATE_SECRETS_DIR}/release.enc.env" ]; then
        exec sops exec-env "${PLAIN_TRANSLATE_SECRETS_DIR}/release.enc.env" "$0"
      fi
      echo "Missing ASC_KEY_ID or ASC_ISSUER_ID (set them directly or configure PLAIN_TRANSLATE_SECRETS_DIR)." >&2
      exit 1
    fi

    tmp_dir=$(mktemp -d); trap 'rm -rf "$tmp_dir"' EXIT
    if [ -n "${ASC_PRIVATE_KEY_PATH:-}" ]; then
      cp "$ASC_PRIVATE_KEY_PATH" "$tmp_dir/AuthKey_${ASC_KEY_ID}.p8"
    elif [ -n "${PLAIN_TRANSLATE_SECRETS_DIR:-}" ]; then
      sops -d --input-type binary --output-type binary \
        --output "$tmp_dir/AuthKey_${ASC_KEY_ID}.p8" "${PLAIN_TRANSLATE_SECRETS_DIR}/AuthKey_${ASC_KEY_ID}.p8.enc"
    else
      echo "Missing ASC_PRIVATE_KEY_PATH (or PLAIN_TRANSLATE_SECRETS_DIR)." >&2
      exit 1
    fi

    API_PRIVATE_KEYS_DIR="$tmp_dir" xcrun altool --validate-app -f "{{IPA}}" -t ios \
      --apiKey "$ASC_KEY_ID" --apiIssuer "$ASC_ISSUER_ID"
    API_PRIVATE_KEYS_DIR="$tmp_dir" xcrun altool --upload-app -f "{{IPA}}" -t ios \
      --apiKey "$ASC_KEY_ID" --apiIssuer "$ASC_ISSUER_ID"

# Build, sign, validate, and upload iOS IPA in one command
ship-ios: build-ios
    #!/usr/bin/env bash
    set -euo pipefail
    version=$(just ios-version)
    build_number=$(just ios-build-number)
    just upload-ios "artifacts/ios/PlainTranslate-${version}-b${build_number}.ipa"

# Query App Store Connect status (Bundle IDs, App record, builds, TestFlight/App Store state)
verify-ios *ARGS:
    #!/usr/bin/env bash
    set -euo pipefail
    if [ -z "${ASC_KEY_ID:-}" ] || [ -z "${ASC_ISSUER_ID:-}" ]; then
      if [ -n "${PLAIN_TRANSLATE_SECRETS_DIR:-}" ] && [ -f "${PLAIN_TRANSLATE_SECRETS_DIR}/release.enc.env" ]; then
        exec sops exec-env "${PLAIN_TRANSLATE_SECRETS_DIR}/release.enc.env" "$0"
      fi
      echo "Missing ASC_KEY_ID or ASC_ISSUER_ID (set them directly or configure PLAIN_TRANSLATE_SECRETS_DIR)." >&2
      exit 1
    fi

    tmp_dir=$(mktemp -d); trap 'rm -rf "$tmp_dir"' EXIT
    if [ -n "${ASC_PRIVATE_KEY_PATH:-}" ]; then
      key_path="$ASC_PRIVATE_KEY_PATH"
    elif [ -n "${PLAIN_TRANSLATE_SECRETS_DIR:-}" ]; then
      key_path="$tmp_dir/AuthKey_${ASC_KEY_ID}.p8"
      sops -d --input-type binary --output-type binary \
        --output "$key_path" "${PLAIN_TRANSLATE_SECRETS_DIR}/AuthKey_${ASC_KEY_ID}.p8.enc"
    else
      echo "Missing ASC_PRIVATE_KEY_PATH (or PLAIN_TRANSLATE_SECRETS_DIR)." >&2
      exit 1
    fi
    ASC_PRIVATE_KEY_PATH="$key_path" bun scripts/store-status.ts {{ARGS}}
