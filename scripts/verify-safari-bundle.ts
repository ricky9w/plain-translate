#!/usr/bin/env bun
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "..");
const EXT_DIR = join(ROOT, "packages/extension");
const XCODE_ROOT = join(EXT_DIR, "safari/Plain Translate");
const XCODE_PROJ = join(XCODE_ROOT, "Plain Translate.xcodeproj");
const XCPROJ_FILE = join(XCODE_PROJ, "project.xcproj");
const XCODE_RESOURCES = join(XCODE_ROOT, "Shared (Extension)/Resources");
const IOS_APP_ICON = join(
  XCODE_ROOT,
  "Shared (App)/Assets.xcassets/AppIcon.appiconset/AppIcon-iOS-1024.png",
);
const DERIVED_DATA = join(ROOT, "artifacts/safari-verify-derived-data");

const args = new Set(process.argv.slice(2));
const shouldSync = args.has("--sync");
const skipXcode = args.has("--skip-xcode");
const iosOnly = args.has("--ios-only");

const failures: string[] = [];

function ok(msg: string) {
  console.log(`✓ ${msg}`);
}

function fail(msg: string) {
  console.error(`✗ ${msg}`);
  failures.push(msg);
}

function runCmd(cmd: string[], cwd = ROOT): { exitCode: number; stdout: string; stderr: string } {
  const proc = Bun.spawnSync(cmd, { cwd, stdout: "pipe", stderr: "pipe" });
  return {
    exitCode: proc.exitCode,
    stdout: new TextDecoder().decode(proc.stdout),
    stderr: new TextDecoder().decode(proc.stderr),
  };
}

function walkFiles(dir: string, base = dir): Map<string, string> {
  const result = new Map<string, string>();
  if (!existsSync(dir)) return result;
  for (const entry of readdirSync(dir)) {
    if (entry === ".DS_Store") continue;
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      for (const [k, v] of walkFiles(full, base)) {
        result.set(k, v);
      }
    } else if (st.isFile()) {
      const hash = createHash("sha256").update(readFileSync(full)).digest("hex");
      result.set(relative(base, full), hash);
    }
  }
  return result;
}

function stripTrailingCommas(jsonish: string): string {
  return jsonish.replace(/,(\s*[}\]])/g, "$1");
}

function collectManifestAssets(manifest: Record<string, unknown>, baseDir: string): string[] {
  const required = new Set<string>([
    "manifest.json",
    "content-scripts/translator.js",
    "content-scripts/touch-gesture.js",
  ]);
  const bg = manifest.background as { service_worker?: string } | undefined;
  if (bg?.service_worker) required.add(bg.service_worker.replace(/^\/+/, ""));

  const action = manifest.action as { default_popup?: string } | undefined;
  if (action?.default_popup) {
    const popupPath = action.default_popup.replace(/^\/+/, "");
    required.add(popupPath);
    const popupFull = join(baseDir, popupPath);
    if (existsSync(popupFull)) {
      const html = readFileSync(popupFull, "utf8");
      for (const m of html.matchAll(/(?:src|href)=["']([^"']+)["']/g)) {
        const ref = m[1]!;
        if (/^(https?:|data:|mailto:|#)/i.test(ref)) continue;
        required.add(ref.replace(/^\/+/, ""));
      }
    }
  }

  const icons = manifest.icons as Record<string, string> | undefined;
  if (icons) {
    for (const p of Object.values(icons)) {
      required.add(p.replace(/^\/+/, ""));
    }
  }
  return Array.from(required).sort();
}

function verifyAssetClosure(label: string, baseDir: string, assets: string[]) {
  const missing = assets.filter((rel) => !existsSync(join(baseDir, rel)));
  if (missing.length > 0) {
    fail(`${label}: missing required extension assets: ${missing.join(", ")}`);
  } else {
    ok(`${label}: all ${assets.length} manifest & runtime-injected assets present`);
  }
}

function buildFreshSafariToTempDir(): { tempRoot: string; safariOutDir: string } {
  const tempRoot = mkdtempSync(join(tmpdir(), "pt-safari-verify-"));
  const buildScript = `
    import { build } from "wxt";
    await build({ browser: "safari", manifestVersion: 3, outDir: ${JSON.stringify(tempRoot)}, logLevel: "silent" });
  `;
  const res = runCmd(["bun", "-e", buildScript], EXT_DIR);
  if (res.exitCode !== 0) {
    rmSync(tempRoot, { recursive: true, force: true });
    throw new Error(`Fresh Safari MV3 build to temp dir failed:\n${res.stderr || res.stdout}`);
  }
  return { tempRoot, safariOutDir: join(tempRoot, "safari-mv3") };
}

// 0. Optional sync before checks
if (shouldSync) {
  console.log("Running sync:safari...");
  const syncRes = runCmd(["bun", "run", "--filter", "@plain-translate/extension", "sync:safari"]);
  if (syncRes.exitCode !== 0) {
    fail(`sync:safari failed:\n${syncRes.stderr || syncRes.stdout}`);
    process.exit(1);
  }
}

// 1. Fresh-build current src/ to an isolated temp dir and compare byte-for-byte with Xcode Resources.
// This catches both "edited src/ without rebuilding" and "built without syncing", even on a fresh checkout.
if (!existsSync(XCODE_RESOURCES)) {
  fail(`Missing ${relative(ROOT, XCODE_RESOURCES)} (run 'just sync-safari')`);
} else {
  let tempRoot: string | null = null;
  try {
    const fresh = buildFreshSafariToTempDir();
    tempRoot = fresh.tempRoot;
    const builtFiles = walkFiles(fresh.safariOutDir);
    const syncedFiles = walkFiles(XCODE_RESOURCES);
    const diffs: string[] = [];

    for (const [rel, hash] of builtFiles) {
      const other = syncedFiles.get(rel);
      if (!other) diffs.push(`missing in Xcode Resources: ${rel}`);
      else if (other !== hash) diffs.push(`content differs from current src/: ${rel}`);
    }
    for (const rel of syncedFiles.keys()) {
      if (!builtFiles.has(rel)) diffs.push(`extra in Xcode Resources: ${rel}`);
    }

    if (diffs.length > 0) {
      fail(
        `Xcode Safari Resources are out of sync with current extension source (run 'just sync-safari'):\n  - ${diffs.join("\n  - ")}`,
      );
    } else {
      ok(`Safari source -> Xcode Resources parity verified (${builtFiles.size} files match fresh temp build)`);
    }
  } catch (err) {
    fail(err instanceof Error ? err.message : String(err));
  } finally {
    if (tempRoot) rmSync(tempRoot, { recursive: true, force: true });
  }
}

// 2. Verify project.xcproj registers every top-level entry in Shared (Extension)/Resources
const pkgJson = JSON.parse(readFileSync(join(EXT_DIR, "package.json"), "utf8")) as { version: string };
const xcprojRaw = readFileSync(XCPROJ_FILE, "utf8");
const xcproj = JSON.parse(stripTrailingCommas(xcprojRaw)) as {
  files: Array<{
    kind?: string;
    path?: string;
    name?: string;
    children?: Array<{
      kind?: string;
      path?: string;
      name?: string;
      children?: Array<{ path?: string; "target-membership"?: unknown[] }>;
    }>;
  }>;
};

const sharedExtGroup = xcproj.files.find((f) => f.path === "Shared (Extension)");
const resourcesGroup = sharedExtGroup?.children?.find((c) => c.name === "Resources");
if (!resourcesGroup?.children) {
  fail("Could not find Shared (Extension)/Resources group in project.xcproj");
} else {
  const registered = new Map<string, string[]>();
  for (const item of resourcesGroup.children) {
    if (!item.path) continue;
    const members = (item["target-membership"] ?? []).filter((m): m is string => typeof m === "string");
    registered.set(item.path, members);
  }

  const actualTopEntries = readdirSync(XCODE_RESOURCES)
    .filter((e) => e !== ".DS_Store")
    .map((e) => `Resources/${e}`);

  const requiredTargets = [
    "Plain Translate Extension (iOS)/resources",
    "Plain Translate Extension (macOS)/resources",
  ];
  const xcIssues: string[] = [];

  for (const entry of actualTopEntries) {
    const members = registered.get(entry);
    if (!members) {
      xcIssues.push(`not registered in project.xcproj: ${entry}`);
      continue;
    }
    for (const target of requiredTargets) {
      if (!members.includes(target)) {
        xcIssues.push(`${entry} missing target membership: ${target}`);
      }
    }
  }
  for (const entry of registered.keys()) {
    const rel = entry.replace(/^Resources\//, "");
    if (!existsSync(join(XCODE_RESOURCES, rel))) {
      xcIssues.push(`stale entry in project.xcproj does not exist on disk: ${entry}`);
    }
  }

  if (xcIssues.length > 0) {
    fail(`project.xcproj resource membership issues:\n  - ${xcIssues.join("\n  - ")}`);
  } else {
    ok(`project.xcproj registers all ${actualTopEntries.length} top-level extension resource entries for iOS & macOS`);
  }
}

// 3. Version consistency & manifest closure
const manifestPath = join(XCODE_RESOURCES, "manifest.json");
let requiredAssets: string[] = [];
if (!existsSync(manifestPath)) {
  fail(`Missing ${relative(ROOT, manifestPath)}`);
} else {
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>;
  if (manifest.manifest_version !== 3) {
    fail(`Expected Safari MV3 manifest_version=3, got ${String(manifest.manifest_version)}`);
  }
  if (manifest.version !== pkgJson.version) {
    fail(`manifest.json version (${String(manifest.version)}) != package.json version (${pkgJson.version})`);
  } else {
    ok(`manifest.json version matches package.json (${pkgJson.version})`);
  }

  const marketingMatches = Array.from(xcprojRaw.matchAll(/"MARKETING_VERSION"\s*:\s*"([^"]+)"/g)).map(
    (m) => m[1]!,
  );
  const mismatchedVersions = marketingMatches.filter((v) => v !== pkgJson.version);
  if (marketingMatches.length === 0 || mismatchedVersions.length > 0) {
    fail(
      `project.xcproj MARKETING_VERSION (${marketingMatches.join(", ") || "none"}) != package.json (${pkgJson.version})`,
    );
  } else {
    ok(`project.xcproj MARKETING_VERSION aligned across all ${marketingMatches.length} targets (${pkgJson.version})`);
  }

  requiredAssets = collectManifestAssets(manifest, XCODE_RESOURCES);
  verifyAssetClosure("Shared (Extension)/Resources", XCODE_RESOURCES, requiredAssets);
}

// 4. iOS App Store icon invariant (1024x1024, no alpha)
if (!existsSync(IOS_APP_ICON)) {
  fail(`Missing iOS AppIcon: ${relative(ROOT, IOS_APP_ICON)}`);
} else {
  const sips = runCmd(["sips", "-g", "pixelWidth", "-g", "pixelHeight", "-g", "hasAlpha", IOS_APP_ICON]);
  if (sips.exitCode !== 0) {
    fail(`sips check failed on AppIcon: ${sips.stderr}`);
  } else {
    const w = sips.stdout.match(/pixelWidth:\s*(\d+)/)?.[1];
    const h = sips.stdout.match(/pixelHeight:\s*(\d+)/)?.[1];
    const alpha = sips.stdout.match(/hasAlpha:\s*(\w+)/)?.[1];
    if (w !== "1024" || h !== "1024" || alpha !== "no") {
      fail(`AppIcon-iOS-1024.png must be 1024x1024 without alpha, got ${w}x${h} hasAlpha=${alpha}`);
    } else {
      ok("AppIcon-iOS-1024.png is 1024x1024 with hasAlpha=no");
    }
  }
}

// 5. Xcode build verification for iOS Simulator & macOS + .appex asset closure
if (!skipXcode) {
  console.log("Building Plain Translate (iOS) for iOS Simulator...");
  const iosBuild = runCmd([
    "xcodebuild",
    "build",
    "-project",
    XCODE_PROJ,
    "-scheme",
    "Plain Translate (iOS)",
    "-configuration",
    "Debug",
    "-destination",
    "generic/platform=iOS Simulator",
    "-derivedDataPath",
    DERIVED_DATA,
    "CODE_SIGNING_ALLOWED=NO",
    "-quiet",
  ]);
  if (iosBuild.exitCode !== 0) {
    fail(`xcodebuild (iOS Simulator) failed:\n${iosBuild.stderr || iosBuild.stdout}`);
  } else {
    ok("xcodebuild Plain Translate (iOS) Simulator succeeded");
    const iosAppexDir = join(
      DERIVED_DATA,
      "Build/Products/Debug-iphonesimulator/Plain Translate.app/PlugIns/Plain Translate Extension.appex",
    );
    verifyAssetClosure("Built iOS .appex", iosAppexDir, requiredAssets);
  }

  if (!iosOnly) {
    console.log("Building Plain Translate (macOS)...");
    const macBuild = runCmd([
      "xcodebuild",
      "build",
      "-project",
      XCODE_PROJ,
      "-scheme",
      "Plain Translate (macOS)",
      "-configuration",
      "Debug",
      "-destination",
      "platform=macOS",
      "-derivedDataPath",
      DERIVED_DATA,
      "CODE_SIGNING_ALLOWED=NO",
      "-quiet",
    ]);
    if (macBuild.exitCode !== 0) {
      fail(`xcodebuild (macOS) failed:\n${macBuild.stderr || macBuild.stdout}`);
    } else {
      ok("xcodebuild Plain Translate (macOS) succeeded");
      const macAppexResDir = join(
        DERIVED_DATA,
        "Build/Products/Debug/Plain Translate.app/Contents/PlugIns/Plain Translate Extension.appex/Contents/Resources",
      );
      verifyAssetClosure("Built macOS .appex", macAppexResDir, requiredAssets);
    }
  }
}

if (failures.length > 0) {
  console.error(`\nSafari bundle verification FAILED (${failures.length} issue(s)).`);
  process.exit(1);
}

console.log("\nSafari bundle verification PASSED.");
