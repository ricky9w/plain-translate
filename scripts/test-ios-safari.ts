#!/usr/bin/env bun
import { existsSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "..");
const APP_PATH = join(
  ROOT,
  "artifacts/safari-verify-derived-data/Build/Products/Debug-iphonesimulator/Plain Translate.app",
);
const SCREENSHOT_DIR = join(ROOT, "artifacts/ios-test");
const MOCK_PROVIDER_NAME = "SimMock";
const MOCK_API_KEY = "sk-ios-sim-test";
const MOCK_MODEL = "gpt-4o-mini";

/**
 * Sheet-relative geometry (in iOS points) for Plain Translate popup WKWebView controls
 * under `@media (pointer: coarse)`.
 *
 * Safari's extension popup runs in an out-of-process WebContent WKWebView whose inner
 * HTML DOM is not exposed to `axe describe-ui`, so interactions inside the popup use
 * offsets anchored to the live popup sheet frame (`x0`, `y0`, `width`, `height`) read
 * from `axe describe-ui`. Update this table if the corresponding CSS tokens change.
 */
const POPUP_LAYOUT = {
  /** TabBar.svelte + App.svelte: --top-h (50) + .nav-wrap pad-top (10) + .tabs height (46)/2 */
  tabBarCenterY: 83,
  /** TabBar.svelte: .nav-wrap horizontal padding (14) + .tabs padding (3) per side */
  tabBarSideInset: 17,
  /** TranslateTab.svelte: .action-card primary button ("翻译当前页" / "恢复原文") center */
  translatePrimaryBtnY: 208,
  /** TranslateTab.svelte: Row 4 ("译文样式" Segmented) center in full-detent (scroll=0) */
  translateStyleRowFullDetentY: 472,
  /** TranslateTab.svelte: middle segment ("竖线") offset from right edge of sheet */
  translateStyleBorderRightOffset: 102,
  /** ModelsTab.svelte: "+ 添加" button offset from right edge & top of WebView */
  modelsAddBtnRightOffset: 48,
  modelsAddBtnY: 144,
  /** ModelsTab.svelte: #m-name input center (scroll=0) */
  modelsNameInputY: 220,
  /** ModelsTab.svelte: bottom action row ("测试连接" / "保存") in full detent (1 page, scroll=0) */
  modelsFormFullDetentActionY: 540,
  /** ModelsTab.svelte: bottom action row ("测试连接" / "保存") when medium sheet is scrolled to 100% */
  modelsFormBottomActionOffset: 78,
  modelsFormTestBtnRightOffset: 128,
  modelsFormSaveBtnRightOffset: 52,
  /** SyncTab.svelte: "触控手势" full-width Segmented ("关闭" | "三指轻点" | "四指轻点") center in full detent (unconnected) */
  syncTouchGestureFullDetentY: 568,
} as const;

interface UiFrame {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface UiNode {
  type?: string;
  AXLabel?: string | null;
  title?: string | null;
  AXValue?: string | null;
  AXUniqueId?: string | null;
  frame?: UiFrame;
  children?: UiNode[];
}

interface PopupMetrics {
  sheet: UiFrame;
  header: UiFrame;
  x0: number;
  y0: number;
  width: number;
  height: number;
}

interface FixtureReport {
  loaded: boolean;
  stylePresent: boolean;
  ptStyle: string | null;
  totalTrans: number;
  doneTrans: number;
  errorTrans: number;
  ptIds: number;
  ptWraps: number;
  inlineCodeCount: number;
  texts: string[];
  errorTexts: string[];
}

interface RecordedLlmRequest {
  model: string;
  blockCount: number;
  isPing: boolean;
  authHeader: string | null;
}

// Track ephemeral simulators created by this process for guaranteed cleanup on exit or Ctrl-C
const ephemeralSimulators = new Set<string>();
let activeServerStop: (() => void) | null = null;
let cleaningUpSignals = false;

function cleanupEphemeralSync() {
  activeServerStop?.();
  activeServerStop = null;
  for (const udid of Array.from(ephemeralSimulators)) {
    ephemeralSimulators.delete(udid);
    Bun.spawnSync(["xcrun", "simctl", "shutdown", udid], { stdout: "ignore", stderr: "ignore" });
    Bun.spawnSync(["xcrun", "simctl", "delete", udid], { stdout: "ignore", stderr: "ignore" });
  }
}

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    if (cleaningUpSignals) return;
    cleaningUpSignals = true;
    console.error(`\nReceived ${sig}, cleaning up ephemeral simulator(s)...`);
    cleanupEphemeralSync();
    process.exit(130);
  });
}

function parseArgs(argv: string[]) {
  let udid = process.env.IOS_SIM_UDID ?? "";
  let skipBuild = false;
  let checkLayout = false;
  let keepDevice = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--udid" && argv[i + 1]) {
      udid = argv[++i]!;
    } else if (a === "--skip-build") {
      skipBuild = true;
    } else if (a === "--layout") {
      checkLayout = true;
    } else if (a === "--keep-device") {
      keepDevice = true;
    }
  }
  return { udid, skipBuild, checkLayout, keepDevice };
}

function runCmd(cmd: string[], cwd = ROOT): { exitCode: number; stdout: string; stderr: string } {
  const proc = Bun.spawnSync(cmd, { cwd, stdout: "pipe", stderr: "pipe" });
  return {
    exitCode: proc.exitCode,
    stdout: new TextDecoder().decode(proc.stdout),
    stderr: new TextDecoder().decode(proc.stderr),
  };
}

function runCmdOrThrow(cmd: string[], label: string, cwd = ROOT): string {
  const res = runCmd(cmd, cwd);
  if (res.exitCode !== 0) {
    throw new Error(`${label} failed (exit ${res.exitCode}):\n${res.stderr || res.stdout}`);
  }
  return res.stdout;
}

/**
 * Only used for native iOS/WebKit transitions that expose no accessibility or DOM
 * readiness signal (sheet spring animation, scroll deceleration, dark-mode transition).
 */
function waitForNativeAnimation(ms: number, _reason: string): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function until<T>(
  probe: () => T | Promise<T>,
  what: string,
  timeoutMs = 20_000,
  intervalMs = 180,
): Promise<NonNullable<T>> {
  const deadline = performance.now() + timeoutMs;
  for (;;) {
    const val = await probe();
    if (val) return val as NonNullable<T>;
    if (performance.now() > deadline) {
      throw new Error(`Timed out after ${timeoutMs}ms waiting for: ${what}`);
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}

function isSimulatorBooted(udid: string): boolean {
  const raw = runCmdOrThrow(["xcrun", "simctl", "list", "devices", "booted", "-j"], "simctl list booted");
  const parsed = JSON.parse(raw) as { devices: Record<string, Array<{ udid: string; state: string }>> };
  for (const list of Object.values(parsed.devices)) {
    if (list.some((d) => d.udid === udid && d.state === "Booted")) return true;
  }
  return false;
}

function findNewestIosRuntime(): { name: string; identifier: string } {
  const raw = runCmdOrThrow(["xcrun", "simctl", "list", "runtimes", "-j"], "simctl list runtimes");
  const parsed = JSON.parse(raw) as {
    runtimes: Array<{ name: string; identifier: string; isAvailable: boolean }>;
  };
  const ios = parsed.runtimes
    .filter((r) => r.isAvailable && r.identifier.includes("SimRuntime.iOS-"))
    .sort((a, b) => b.identifier.localeCompare(a.identifier, undefined, { numeric: true }));
  if (!ios[0]) throw new Error("No available iOS simulator runtime found");
  return ios[0];
}

function findDeviceType(kind: "iphone" | "ipad"): { name: string; identifier: string } {
  const raw = runCmdOrThrow(["xcrun", "simctl", "list", "devicetypes", "-j"], "simctl list devicetypes");
  const parsed = JSON.parse(raw) as {
    devicetypes: Array<{ name: string; identifier: string }>;
  };
  if (kind === "iphone") {
    const match =
      parsed.devicetypes.find((d) => /iPhone 18 Pro Max/i.test(d.name)) ??
      parsed.devicetypes.find((d) => /iPhone.*Pro Max/i.test(d.name)) ??
      parsed.devicetypes.find((d) => /iPhone/i.test(d.name));
    if (!match) throw new Error("No iPhone simulator device type found");
    return match;
  }
  const match =
    parsed.devicetypes.find((d) => /iPad Pro 13-inch/i.test(d.name)) ??
    parsed.devicetypes.find((d) => /iPad/i.test(d.name));
  if (!match) throw new Error("No iPad simulator device type found");
  return match;
}

function createEphemeralSimulator(kind: "iphone" | "ipad"): { udid: string; name: string } {
  const runtime = findNewestIosRuntime();
  const deviceType = findDeviceType(kind);
  const name = `PlainTranslate-E2E-${kind}-${process.pid}`;
  const udid = runCmdOrThrow(
    ["xcrun", "simctl", "create", name, deviceType.identifier, runtime.identifier],
    `simctl create ${name}`,
  ).trim();
  ephemeralSimulators.add(udid);
  return { udid, name: `${deviceType.name} (${runtime.name})` };
}

function destroyEphemeralSimulator(udid: string) {
  ephemeralSimulators.delete(udid);
  runCmd(["xcrun", "simctl", "shutdown", udid]);
  runCmd(["xcrun", "simctl", "delete", udid]);
}

function describeUi(udid: string): UiNode[] {
  const res = runCmd(["axe", "describe-ui", "--udid", udid]);
  if (res.exitCode !== 0 || !res.stdout.trim()) return [];
  try {
    const parsed = JSON.parse(res.stdout) as UiNode | UiNode[];
    return Array.isArray(parsed) ? parsed : [parsed];
  } catch {
    return [];
  }
}

function flattenNodes(roots: UiNode[]): UiNode[] {
  const out: UiNode[] = [];
  const stack = [...roots];
  while (stack.length > 0) {
    const node = stack.shift()!;
    out.push(node);
    if (Array.isArray(node.children)) {
      stack.unshift(...node.children);
    }
  }
  return out;
}

function nodeText(node: UiNode): string {
  return String(node.AXLabel ?? node.title ?? node.AXValue ?? "").trim();
}

function hasUsableFrame(node: UiNode): node is UiNode & { frame: UiFrame } {
  return Boolean(node.frame && node.frame.width > 1 && node.frame.height > 1);
}

function findNode(udid: string, predicate: (node: UiNode) => boolean): (UiNode & { frame: UiFrame }) | null {
  const nodes = flattenNodes(describeUi(udid));
  for (const n of nodes) {
    if (hasUsableFrame(n) && predicate(n)) return n;
  }
  return null;
}

/**
 * Find the iOS WKWebView input-accessory toolbar's Done button by matching the
 * same horizontal row as the "Previous" and "Next" toolbar buttons (screen-height agnostic).
 */
function findKeyboardAccessoryDone(udid: string): (UiNode & { frame: UiFrame }) | null {
  const nodes = flattenNodes(describeUi(udid));
  const prevBtn = nodes.find((n) => hasUsableFrame(n) && n.type === "Button" && nodeText(n) === "Previous");
  const nextBtn = nodes.find((n) => hasUsableFrame(n) && n.type === "Button" && nodeText(n) === "Next");
  if (!prevBtn || !nextBtn || !hasUsableFrame(nextBtn)) return null;
  const rowY = nextBtn.frame.y;
  const doneBtn = nodes.find(
    (n) =>
      hasUsableFrame(n) &&
      n.type === "Button" &&
      nodeText(n) === "Done" &&
      Math.abs(n.frame.y - rowY) <= 12,
  );
  return doneBtn && hasUsableFrame(doneBtn) ? doneBtn : null;
}

function tapPoint(udid: string, x: number, y: number, label = "point") {
  runCmdOrThrow(
    ["axe", "tap", "-x", String(Math.round(x)), "-y", String(Math.round(y)), "--udid", udid],
    `axe tap ${label} (${Math.round(x)},${Math.round(y)})`,
  );
}

function tapNode(udid: string, node: { frame: UiFrame }, label = "node") {
  tapPoint(udid, node.frame.x + node.frame.width / 2, node.frame.y + node.frame.height / 2, label);
}

async function waitForStableNode(
  udid: string,
  predicate: (node: UiNode) => boolean,
  what: string,
  timeoutMs = 20_000,
): Promise<UiNode & { frame: UiFrame }> {
  let prevKey = "";
  return until(
    () => {
      const node = findNode(udid, predicate);
      if (!node) {
        prevKey = "";
        return null;
      }
      const key = `${Math.round(node.frame.x)},${Math.round(node.frame.y)},${Math.round(node.frame.width)},${Math.round(node.frame.height)}`;
      if (key === prevKey) return node;
      prevKey = key;
      return null;
    },
    `${what} (settled frame)`,
    timeoutMs,
    180,
  );
}

async function waitAndTap(
  udid: string,
  predicate: (node: UiNode) => boolean,
  what: string,
  timeoutMs = 20_000,
) {
  const node = await waitForStableNode(udid, predicate, what, timeoutMs);
  tapNode(udid, node, what);
  return node;
}

function getPopupMetrics(udid: string): PopupMetrics | null {
  const nodes = flattenNodes(describeUi(udid));
  const sheet = nodes.find(
    (n) => hasUsableFrame(n) && n.type === "Group" && n.AXLabel === "Plain Translate" && n.frame.height > 200,
  ) as (UiNode & { frame: UiFrame }) | undefined;
  if (!sheet) return null;

  const header =
    (nodes.find(
      (n) => hasUsableFrame(n) && n.type === "Group" && n.AXUniqueId === "Plain Translate" && n.frame.height < 120,
    ) as (UiNode & { frame: UiFrame }) | undefined) ??
    (nodes.find(
      (n) => hasUsableFrame(n) && n.type === "Heading" && n.AXLabel === "Plain Translate",
    ) as (UiNode & { frame: UiFrame }) | undefined);

  const headerFrame = header?.frame ?? {
    x: sheet.frame.x,
    y: sheet.frame.y,
    width: sheet.frame.width,
    height: 52,
  };
  const y0 = headerFrame.y + headerFrame.height;
  return {
    sheet: sheet.frame,
    header: headerFrame,
    x0: sheet.frame.x,
    y0,
    width: sheet.frame.width,
    height: sheet.frame.y + sheet.frame.height - y0,
  };
}

/** Minimum iPad popover width (App.svelte sets min-width: 360px; allow 8pt chrome/rounding tolerance) */
const IPAD_MIN_POPOVER_WIDTH_PT = 352;

async function waitForStablePopupMetrics(
  udid: string,
  timeoutMs = 15_000,
  requiredMatches = 2,
): Promise<PopupMetrics> {
  let prevKey = "";
  let streak = 0;
  return until(
    () => {
      const m = getPopupMetrics(udid);
      if (!m) {
        prevKey = "";
        streak = 0;
        return null;
      }
      const key = `${Math.round(m.sheet.x)},${Math.round(m.sheet.y)},${Math.round(m.sheet.width)},${Math.round(m.sheet.height)}`;
      if (key === prevKey) {
        streak += 1;
        if (streak >= requiredMatches) return m;
      } else {
        prevKey = key;
        streak = 1;
      }
      return null;
    },
    `Plain Translate popup sheet (${requiredMatches} consecutive settled frames)`,
    timeoutMs,
    180,
  );
}

function assertPopupSheetLayout(udid: string, deviceLabel: string, kind: "iphone" | "ipad"): PopupMetrics {
  const metrics = getPopupMetrics(udid);
  if (!metrics) {
    throw new Error(`[${deviceLabel}] Plain Translate popup sheet not found in accessibility tree`);
  }
  if (kind === "ipad" && metrics.width < IPAD_MIN_POPOVER_WIDTH_PT) {
    throw new Error(
      `[${deviceLabel}] iPad popover width ${metrics.width}pt is narrower than ${IPAD_MIN_POPOVER_WIDTH_PT}pt minimum (CSS min-width: 360px)`,
    );
  }
  const nodes = flattenNodes(describeUi(udid));
  const horizSliders = nodes.filter(
    (n) =>
      hasUsableFrame(n) &&
      n.type === "Slider" &&
      /Horizontal scroll bar/i.test(String(n.AXLabel ?? "")) &&
      n.frame.y >= metrics.sheet.y &&
      n.frame.y <= metrics.sheet.y + metrics.sheet.height,
  );
  for (const s of horizSliders) {
    const label = String(s.AXLabel ?? "");
    if (!/\b1 page\b/i.test(label)) {
      throw new Error(`[${deviceLabel}] Popup overflows horizontally: "${label}"`);
    }
  }
  const widthNote =
    kind === "ipad"
      ? `iPad popover width=${Math.round(metrics.width)}pt >= ${IPAD_MIN_POPOVER_WIDTH_PT}pt, no horizontal overflow`
      : `sheet width=${Math.round(metrics.width)}pt, no horizontal overflow`;
  console.log(`✓ [${deviceLabel}] Popup layout verified (${widthNote})`);
  return metrics;
}

function tapTab(udid: string, m: PopupMetrics, index: 0 | 1 | 2 | 3) {
  const usableWidth = m.width - POPUP_LAYOUT.tabBarSideInset * 2;
  const x = m.x0 + POPUP_LAYOUT.tabBarSideInset + usableWidth * ((index + 0.5) / 4);
  tapPoint(udid, x, m.y0 + POPUP_LAYOUT.tabBarCenterY, `tab[${index}]`);
}

function pasteText(udid: string, text: string) {
  const proc = Bun.spawnSync(["xcrun", "simctl", "pbcopy", udid], {
    stdin: new TextEncoder().encode(text),
    stdout: "pipe",
    stderr: "pipe",
  });
  if (proc.exitCode !== 0) {
    throw new Error(`simctl pbcopy failed: ${new TextDecoder().decode(proc.stderr)}`);
  }
  runCmd(["axe", "key-combo", "--modifiers", "227", "--key", "4", "--udid", udid]); // Cmd+A
  runCmd(["axe", "key-combo", "--modifiers", "227", "--key", "25", "--udid", udid]); // Cmd+V
}

function screenshot(udid: string, filename: string): string {
  mkdirSync(SCREENSHOT_DIR, { recursive: true });
  const out = join(SCREENSHOT_DIR, filename);
  runCmdOrThrow(["xcrun", "simctl", "io", udid, "screenshot", out], `screenshot ${filename}`);
  return out;
}

function dumpUiLabels(udid: string): string {
  return flattenNodes(describeUi(udid))
    .filter((n) => nodeText(n) || n.AXUniqueId)
    .slice(0, 60)
    .map(
      (n) =>
        `${n.type ?? "?"} label=${JSON.stringify(n.AXLabel ?? "")} title=${JSON.stringify(n.title ?? "")} val=${JSON.stringify(n.AXValue ?? "")} id=${JSON.stringify(n.AXUniqueId ?? "")} frame=${n.frame ? `${Math.round(n.frame.x)},${Math.round(n.frame.y)} ${Math.round(n.frame.width)}x${Math.round(n.frame.height)}` : "-"}`,
    )
    .join("\n");
}

function buildFixtureHtml(): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Plain Translate iOS E2E Fixture</title>
  <style>
    body { font-family: -apple-system, sans-serif; padding: 20px; line-height: 1.6; max-width: 680px; margin: 0 auto; }
    .grid-wrap { display: grid; grid-template-columns: 1fr; }
    code { background: #f2f2f2; padding: 2px 5px; border-radius: 4px; }
  </style>
</head>
<body>
  <article>
    <h1>Web Extension Architecture</h1>
    <p>Use <code>browser.scripting.executeScript</code> to inject scripts on demand without permanent overhead.</p>
    <span class="bare-article">
      Bare paragraph one without block tags for legacy HTML coverage.<br><br>
      Bare paragraph two separated only by double line breaks.
    </span>
    <div class="grid-wrap">
      <h2>Grid Section Heading</h2>
    </div>
  </article>
  <script>
    (function () {
      let lastKey = "";
      function snapshot() {
        const trans = Array.from(document.querySelectorAll("[data-pt-trans]"));
        const done = trans.filter((el) => el.getAttribute("data-pt-state") === "done");
        const err = trans.filter((el) => el.getAttribute("data-pt-state") === "error");
        return {
          loaded: true,
          stylePresent: Boolean(document.getElementById("pt-trans-style")),
          ptStyle: document.documentElement.getAttribute("data-pt-style"),
          totalTrans: trans.length,
          doneTrans: done.length,
          errorTrans: err.length,
          ptIds: document.querySelectorAll("[data-pt-id]").length,
          ptWraps: document.querySelectorAll("[data-pt-wrap]").length,
          inlineCodeCount: document.querySelectorAll("[data-pt-trans] code.pt-trans-code").length,
          texts: done.map((el) => el.textContent || ""),
          errorTexts: err.map((el) => el.textContent || ""),
        };
      }
      function send(force) {
        const s = snapshot();
        const key = JSON.stringify(s);
        if (!force && key === lastKey) return;
        lastKey = key;
        fetch("/__report", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: key,
        }).catch(() => {});
      }
      const mo = new MutationObserver(() => send(false));
      mo.observe(document.documentElement, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ["data-pt-style", "data-pt-state", "data-pt-trans", "data-pt-id", "data-pt-wrap"],
      });
      window.addEventListener("load", () => send(true));
      send(true);
    })();
  </script>
</body>
</html>`;
}

function startLocalTestServer() {
  let latestReport: FixtureReport | null = null;
  const reportWaiters: Array<{ predicate: (r: FixtureReport) => boolean; resolve: (r: FixtureReport) => void }> = [];
  const llmRequests: RecordedLlmRequest[] = [];
  const llmWaiters: Array<{ predicate: (r: RecordedLlmRequest) => boolean; resolve: (r: RecordedLlmRequest) => void }> =
    [];

  const fixtureHtml = buildFixtureHtml();
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 30,
    async fetch(req) {
      const url = new URL(req.url);
      if (req.method === "OPTIONS") {
        return new Response(null, {
          status: 204,
          headers: {
            "Access-Control-Allow-Origin": "*",
            "Access-Control-Allow-Headers": "*",
            "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
          },
        });
      }

      if (url.pathname === "/fixture.html") {
        return new Response(fixtureHtml, {
          headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" },
        });
      }

      if (url.pathname === "/__report" && req.method === "POST") {
        const report = (await req.json()) as FixtureReport;
        latestReport = report;
        for (let i = reportWaiters.length - 1; i >= 0; i--) {
          if (reportWaiters[i]!.predicate(report)) {
            reportWaiters.splice(i, 1)[0]!.resolve(report);
          }
        }
        return new Response("ok");
      }

      if (url.pathname === "/v1/chat/completions" && req.method === "POST") {
        const body = (await req.json()) as {
          model?: string;
          messages?: Array<{ role: string; content: string }>;
        };
        const userMsg = String(body.messages?.find((m) => m.role === "user")?.content ?? "");
        const isPing = userMsg.trim() === "ping";
        const translations: Record<string, string> = {};
        if (!isPing) {
          try {
            const parsedUser = JSON.parse(userMsg) as { paragraphs?: Record<string, string> };
            if (parsedUser.paragraphs && typeof parsedUser.paragraphs === "object") {
              for (const [id, text] of Object.entries(parsedUser.paragraphs)) {
                translations[id] = `【iOS译文】${text}`;
              }
            }
          } catch {
            // Keep empty
          }
        }

        const recorded: RecordedLlmRequest = {
          model: String(body.model ?? ""),
          blockCount: Object.keys(translations).length,
          isPing,
          authHeader: req.headers.get("authorization"),
        };
        llmRequests.push(recorded);
        for (let i = llmWaiters.length - 1; i >= 0; i--) {
          if (llmWaiters[i]!.predicate(recorded)) {
            llmWaiters.splice(i, 1)[0]!.resolve(recorded);
          }
        }

        const content = isPing ? JSON.stringify({ ok: true }) : JSON.stringify({ translations });
        return new Response(
          JSON.stringify({
            id: "chatcmpl-sim",
            choices: [{ message: { content } }],
          }),
          {
            status: 200,
            headers: {
              "Content-Type": "application/json",
              "Access-Control-Allow-Origin": "*",
            },
          },
        );
      }

      return new Response("Not found", { status: 404 });
    },
  });

  function waitForReport(
    predicate: (r: FixtureReport) => boolean,
    what: string,
    timeoutMs = 20_000,
  ): Promise<FixtureReport> {
    if (latestReport && predicate(latestReport)) {
      return Promise.resolve(latestReport);
    }
    return new Promise((resolve, reject) => {
      const entry = {
        predicate,
        resolve: (r: FixtureReport) => {
          clearTimeout(timer);
          resolve(r);
        },
      };
      const timer = setTimeout(() => {
        const idx = reportWaiters.indexOf(entry);
        if (idx >= 0) reportWaiters.splice(idx, 1);
        reject(
          new Error(
            `Timed out after ${timeoutMs}ms waiting for fixture state (${what}). Latest report: ${JSON.stringify(latestReport)}`,
          ),
        );
      }, timeoutMs);
      reportWaiters.push(entry);
    });
  }

  function waitForLlmRequest(
    predicate: (r: RecordedLlmRequest) => boolean,
    what: string,
    timeoutMs = 15_000,
    startIndex = 0,
  ): Promise<RecordedLlmRequest> {
    for (let i = startIndex; i < llmRequests.length; i++) {
      if (predicate(llmRequests[i]!)) return Promise.resolve(llmRequests[i]!);
    }
    return new Promise((resolve, reject) => {
      const entry = {
        predicate,
        resolve: (r: RecordedLlmRequest) => {
          clearTimeout(timer);
          resolve(r);
        },
      };
      const timer = setTimeout(() => {
        const idx = llmWaiters.indexOf(entry);
        if (idx >= 0) llmWaiters.splice(idx, 1);
        reject(new Error(`Timed out after ${timeoutMs}ms waiting for LLM request (${what})`));
      }, timeoutMs);
      llmWaiters.push(entry);
    });
  }

  activeServerStop = () => server.stop(true);
  return {
    port: server.port,
    baseUrl: `http://127.0.0.1:${server.port}`,
    llmRequests,
    getLatestReport: () => latestReport,
    waitForReport,
    waitForLlmRequest,
    stop: () => {
      activeServerStop = null;
      server.stop(true);
    },
  };
}

async function dismissSafariFirstRunIfAny(udid: string) {
  const dismissLabels = ["Continue", "Not Now", "Dismiss", "OK"];
  for (let i = 0; i < 3; i++) {
    const btn = findNode(udid, (n) => n.type === "Button" && dismissLabels.includes(nodeText(n)));
    if (!btn) break;
    tapNode(udid, btn, `dismiss ${nodeText(btn)}`);
    await until(
      () => !findNode(udid, (n) => n.type === "Button" && nodeText(n) === nodeText(btn)),
      `Safari onboarding button "${nodeText(btn)}" to dismiss`,
      5_000,
    );
  }
}

async function handleSafariPermissionAlertIfPresent(udid: string): Promise<boolean> {
  const btn = findNode(
    udid,
    (n) =>
      n.type === "Button" &&
      /Always Allow on Every Website|Always Allow on This Website|Always Allow|Allow/i.test(nodeText(n)),
  );
  if (!btn) return false;
  tapNode(udid, btn, `permission "${nodeText(btn)}"`);
  return true;
}

async function enableExtensionInManageSheet(udid: string) {
  await waitForStableNode(
    udid,
    (n) => /Plain Translate/i.test(nodeText(n)) && (n.type === "CheckBox" || n.type === "Switch"),
    "Plain Translate extension toggle",
  );
  // Wait for UIKit sheet presentation spring transition before interacting with the toggle
  await waitForNativeAnimation(450, "UIKit Manage Extensions modal presentation");

  const alreadyOn = findNode(
    udid,
    (n) =>
      /Plain Translate/i.test(nodeText(n)) &&
      (n.type === "CheckBox" || n.type === "Switch") &&
      n.AXValue === "1",
  );
  if (!alreadyOn) {
    // Per `axe tap --help`, `--tap-style automatic` sends a physical touch to switches when matched
    // by selector, whereas raw `-x -y` sends a simulator tap that iOS 27 UISwitch ignores.
    // Pass `--element-type CheckBox --tap-style physical` explicitly so it targets the switch directly.
    await until(
      () => {
        const cur = findNode(
          udid,
          (n) => /Plain Translate/i.test(nodeText(n)) && (n.type === "CheckBox" || n.type === "Switch"),
        );
        if (!cur) return false;
        if (cur.AXValue === "1") return true;
        runCmd([
          "axe",
          "tap",
          "--label",
          "Plain Translate",
          "--element-type",
          "CheckBox",
          "--tap-style",
          "physical",
          "--udid",
          udid,
        ]);
        const after = findNode(
          udid,
          (n) => /Plain Translate/i.test(nodeText(n)) && (n.type === "CheckBox" || n.type === "Switch"),
        );
        return after?.AXValue === "1";
      },
      "Plain Translate toggle enabled (AXValue=1)",
      10_000,
      300,
    );
  }

  await waitAndTap(
    udid,
    (n) => n.type === "Button" && (nodeText(n) === "Done" || n.AXUniqueId === "Done"),
    "Done button in Manage Extensions",
  );
  await until(
    () => !findNode(udid, (n) => n.AXUniqueId === "ManageWebExtensionsView"),
    "Manage Extensions sheet to dismiss",
    10_000,
  );
}

async function waitForPopupReady(udid: string): Promise<PopupMetrics> {
  await until(async () => {
    if (await handleSafariPermissionAlertIfPresent(udid)) return false;
    return Boolean(getPopupMetrics(udid));
  }, "Plain Translate popup sheet", 20_000);

  // Wait for initial presentation, then allow popup.html Svelte hydration & popover resize,
  // then require 3 consecutive identical frames so iPad popover width is settled before asserting.
  await waitForStablePopupMetrics(udid, 15_000, 2);
  await waitForNativeAnimation(450, "popup.html initial Svelte hydration & popover resize");
  return await waitForStablePopupMetrics(udid, 10_000, 3);
}

async function openPlainTranslateOnIphone(udid: string): Promise<PopupMetrics> {
  await waitAndTap(
    udid,
    (n) =>
      String(n.AXUniqueId ?? "").startsWith("MoreMenuButton") ||
      n.AXUniqueId === "PageFormatMenuButton" ||
      /Page Menu/i.test(nodeText(n)),
    "Safari page menu button",
  );

  const menuEntry = await waitForStableNode(
    udid,
    (n) => /Plain Translate|Manage Extensions/i.test(nodeText(n)),
    "Plain Translate or Manage Extensions in Safari page menu",
  );

  if (/Manage Extensions/i.test(nodeText(menuEntry))) {
    tapNode(udid, menuEntry, "Manage Extensions");
    await enableExtensionInManageSheet(udid);
    if (!findNode(udid, (n) => /Plain Translate/i.test(nodeText(n)))) {
      await waitAndTap(
        udid,
        (n) =>
          String(n.AXUniqueId ?? "").startsWith("MoreMenuButton") ||
          n.AXUniqueId === "PageFormatMenuButton" ||
          /Page Menu/i.test(nodeText(n)),
        "Safari page menu button (reopen after enabling)",
      );
    }
    await waitAndTap(
      udid,
      (n) => /Plain Translate/i.test(nodeText(n)),
      "Plain Translate in Safari page menu after enabling",
    );
  } else {
    tapNode(udid, menuEntry, "Plain Translate menu item");
  }

  return waitForPopupReady(udid);
}

/**
 * Open Plain Translate on a fresh ephemeral iPad simulator (Regular/wide Safari layout).
 * Assumes Plain Translate is the only installed extension and starts disabled.
 */
async function openPlainTranslateOnFreshIpad(udid: string): Promise<PopupMetrics> {
  await waitAndTap(
    udid,
    (n) => n.AXUniqueId === "MultipleExtensionsButton",
    "iPad toolbar Extensions button (to open Manage Extensions)",
  );
  await enableExtensionInManageSheet(udid);

  // Reopen toolbar Extensions button -> ShareSheet ActivityListView popover
  await waitAndTap(
    udid,
    (n) => n.AXUniqueId === "MultipleExtensionsButton",
    "iPad toolbar Extensions button (after enabling)",
  );
  const stableList = await waitForStableNode(
    udid,
    (n) => n.AXUniqueId === "ActivityListView",
    "iPad Extensions popover list",
  );
  await waitForNativeAnimation(350, "iPad Extensions popover presentation");
  // Row 1 inside ShareSheet.RemoteContainerView is Plain Translate (sole extension on fresh ephemeral iPad)
  tapPoint(
    udid,
    stableList.frame.x + stableList.frame.width / 2,
    stableList.frame.y + 36,
    "Plain Translate (Row 1 in iPad Extensions popover)",
  );

  return waitForPopupReady(udid);
}

async function dismissPopup(udid: string) {
  const m = getPopupMetrics(udid);
  const doneBtn = findNode(
    udid,
    (n) =>
      n.type === "Button" &&
      (nodeText(n) === "Done" || nodeText(n) === "Close") &&
      (!m || n.frame.y < m.y0 + 10),
  );
  if (doneBtn) {
    tapNode(udid, doneBtn, "Popup header Done button");
  } else {
    tapPoint(udid, 40, 120, "dimmed backdrop");
  }
  await until(() => !getPopupMetrics(udid), "Plain Translate popup to dismiss", 10_000);
}

async function dismissKeyboardToolbarIfPresent(udid: string) {
  const kbDone = findKeyboardAccessoryDone(udid);
  if (kbDone) {
    tapNode(udid, kbDone, "keyboard accessory Done button");
    await until(() => !findKeyboardAccessoryDone(udid), "keyboard accessory toolbar to dismiss", 5_000);
  }
}

async function configureMockProviderOnCleanApp(
  udid: string,
  m: PopupMetrics,
  server: ReturnType<typeof startLocalTestServer>,
) {
  // 1. Switch to Models tab (index 1) and tap "+ 添加"
  tapTab(udid, m, 1);
  await waitForNativeAnimation(200, "Svelte tab render (no WKWebView AX signal)");
  tapPoint(udid, m.x0 + m.width - POPUP_LAYOUT.modelsAddBtnRightOffset, m.y0 + POPUP_LAYOUT.modelsAddBtnY, "Models Add button");
  await waitForNativeAnimation(200, "Models form mount (no WKWebView AX signal)");

  // 2. Focus #m-name input, wait for iOS keyboard accessory toolbar ("Next") as focus signal
  tapPoint(udid, m.x0 + m.width * 0.4, m.y0 + POPUP_LAYOUT.modelsNameInputY, "#m-name input");
  await waitForStableNode(udid, (n) => n.type === "Button" && nodeText(n) === "Next", "#m-name input focus");
  pasteText(udid, MOCK_PROVIDER_NAME);

  // Advance to #m-url via keyboard accessory "Next"
  await waitAndTap(udid, (n) => n.type === "Button" && nodeText(n) === "Next", "Next -> #m-url");
  pasteText(udid, `${server.baseUrl}/v1`);

  // Advance to #m-key via keyboard accessory "Next" (#m-model defaults to gpt-4o-mini)
  await waitAndTap(udid, (n) => n.type === "Button" && nodeText(n) === "Next", "Next -> #m-key");
  pasteText(udid, MOCK_API_KEY);

  // Dismiss keyboard accessory toolbar so bottom form buttons are uncovered
  await dismissKeyboardToolbarIfPresent(udid);

  // 3. Scroll form to bottom (or full detent) using Vertical scroll bar as exact readiness signal
  const readPopupVSlider = (sheetY: number) =>
    flattenNodes(describeUi(udid)).find(
      (n) =>
        hasUsableFrame(n) &&
        n.type === "Slider" &&
        /Vertical scroll bar/i.test(String(n.AXLabel ?? "")) &&
        n.frame.y >= sheetY,
    );

  const scrolledState = await until(
    async () => {
      const cur = getPopupMetrics(udid) ?? m;
      const slider = readPopupVSlider(cur.sheet.y);
      if (slider && (/\b1 page\b/i.test(String(slider.AXLabel ?? "")) || slider.AXValue === "100%")) {
        return { metrics: cur, isFullDetent: /\b1 page\b/i.test(String(slider.AXLabel ?? "")) };
      }
      runCmd([
        "axe",
        "swipe",
        "--start-x",
        String(Math.round(cur.x0 + cur.width / 2)),
        "--start-y",
        String(Math.round(cur.y0 + cur.height - 40)),
        "--end-x",
        String(Math.round(cur.x0 + cur.width / 2)),
        "--end-y",
        String(Math.round(cur.y0 + 40)),
        "--udid",
        udid,
      ]);
      await waitForNativeAnimation(450, "WKWebView scroll deceleration");
      return null;
    },
    "Models form scrolled to 100% or expanded to 1 page",
    10_000,
    200,
  );

  // 4. Tap "测试连接" and verify real HTTP ping arrives at local server with expected auth & model
  const afterScroll = scrolledState.metrics;
  const actionY = scrolledState.isFullDetent
    ? afterScroll.y0 + POPUP_LAYOUT.modelsFormFullDetentActionY
    : afterScroll.y0 + afterScroll.height - POPUP_LAYOUT.modelsFormBottomActionOffset;
  const pingStartIdx = server.llmRequests.length;
  tapPoint(
    udid,
    afterScroll.x0 + afterScroll.width - POPUP_LAYOUT.modelsFormTestBtnRightOffset,
    actionY,
    "Test connection button",
  );
  const pingReq = await until(async () => {
    await handleSafariPermissionAlertIfPresent(udid);
    for (let i = pingStartIdx; i < server.llmRequests.length; i++) {
      if (server.llmRequests[i]!.isPing) return server.llmRequests[i]!;
    }
    return null;
  }, "Test Connection HTTP ping at mock server", 15_000);

  if (pingReq.authHeader !== `Bearer ${MOCK_API_KEY}`) {
    throw new Error(`Expected Authorization "Bearer ${MOCK_API_KEY}", got ${JSON.stringify(pingReq.authHeader)}`);
  }
  if (pingReq.model !== MOCK_MODEL) {
    throw new Error(`Expected model "${MOCK_MODEL}", got ${JSON.stringify(pingReq.model)}`);
  }
  console.log(`✓ ModelsTab "测试连接" reached mock server (model=${pingReq.model}, auth header verified)`);

  // After "测试连接" adds the 1-line status banner (~28pt), re-scroll to 100% (or adjust top-down Y in full detent)
  if (!scrolledState.isFullDetent) {
    await waitForNativeAnimation(250, "ModelsTab testFeedback banner layout");
    runCmd([
      "axe",
      "swipe",
      "--start-x",
      String(Math.round(afterScroll.x0 + afterScroll.width / 2)),
      "--start-y",
      String(Math.round(afterScroll.y0 + afterScroll.height - 40)),
      "--end-x",
      String(Math.round(afterScroll.x0 + afterScroll.width / 2)),
      "--end-y",
      String(Math.round(afterScroll.y0 + 40)),
      "--udid",
      udid,
    ]);
    await until(
      () => {
        const s = readPopupVSlider(afterScroll.sheet.y);
        return Boolean(s && (/\b1 page\b/i.test(String(s.AXLabel ?? "")) || s.AXValue === "100%"));
      },
      "Models form re-scrolled to 100% after feedback banner",
      5_000,
    );
    await waitForNativeAnimation(250, "WKWebView scroll settle");
  }
  const latestMetrics = getPopupMetrics(udid) ?? afterScroll;
  const latestSlider = readPopupVSlider(latestMetrics.sheet.y);
  const nowFullDetent = Boolean(latestSlider && /\b1 page\b/i.test(String(latestSlider.AXLabel ?? "")));
  const saveY = nowFullDetent
    ? latestMetrics.y0 + POPUP_LAYOUT.modelsFormFullDetentActionY + 28
    : latestMetrics.y0 + latestMetrics.height - POPUP_LAYOUT.modelsFormBottomActionOffset;

  // 5. Tap "保存" to persist provider into browser.storage.local
  tapPoint(
    udid,
    latestMetrics.x0 + latestMetrics.width - POPUP_LAYOUT.modelsFormSaveBtnRightOffset,
    saveY,
    "Save provider button",
  );
  await until(async () => {
    await handleSafariPermissionAlertIfPresent(udid);
    const slider = readPopupVSlider(afterScroll.sheet.y);
    return Boolean(
      slider && (/\b1 page\b/i.test(String(slider.AXLabel ?? "")) || slider.AXValue === "0%"),
    );
  }, "Models form to save and return to provider list", 10_000);

  const settled = getPopupMetrics(udid) ?? afterScroll;
  tapTab(udid, settled, 0);
  await waitForNativeAnimation(200, "Svelte tab switch to Translate");
}

async function runCoreIosSmoke(udid: string, deviceName: string, server: ReturnType<typeof startLocalTestServer>) {
  console.log(`Installing Plain Translate.app on ${deviceName} (${udid})...`);
  runCmdOrThrow(["xcrun", "simctl", "install", udid, APP_PATH], "simctl install");

  const fixtureUrl = `${server.baseUrl}/fixture.html`;
  console.log(`Opening ${fixtureUrl} in headless iOS Safari...`);
  runCmdOrThrow(["xcrun", "simctl", "openurl", udid, fixtureUrl], "simctl openurl");

  await dismissSafariFirstRunIfAny(udid);
  const initialReport = await server.waitForReport((r) => r.loaded, "fixture.html load report", 25_000);
  if (initialReport.totalTrans !== 0 || initialReport.stylePresent) {
    throw new Error(`Zero-injection invariant violated on initial load: ${JSON.stringify(initialReport)}`);
  }
  console.log("✓ Zero-injection verified on initial page load");

  let m = await openPlainTranslateOnIphone(udid);
  m = assertPopupSheetLayout(udid, deviceName, "iphone");

  await configureMockProviderOnCleanApp(udid, m, server);

  // Persistence check: dismiss popup, reopen it, and verify translation succeeds using persisted config
  await dismissPopup(udid);
  m = await openPlainTranslateOnIphone(udid);

  // 1. Trigger on-demand injection & bilingual translation
  const transReqStartIdx = server.llmRequests.length;
  tapPoint(udid, m.x0 + m.width / 2, m.y0 + POPUP_LAYOUT.translatePrimaryBtnY, "Translate current page button");

  const translatedReport = await until(async () => {
    await handleSafariPermissionAlertIfPresent(udid);
    const r = server.getLatestReport();
    if (r && r.errorTrans > 0) {
      throw new Error(`Translation failed on page (${r.errorTrans} errors): ${JSON.stringify(r.errorTexts)}`);
    }
    if (r && r.doneTrans >= 5) return r;
    return null;
  }, "all 5 fixture blocks translated to done state in real iOS Safari", 25_000);

  const transReq = server.llmRequests.slice(transReqStartIdx).find((r) => !r.isPing);
  if (!transReq) {
    throw new Error("Expected a translation POST /v1/chat/completions request after reopening popup");
  }
  if (transReq.authHeader !== `Bearer ${MOCK_API_KEY}`) {
    throw new Error(`Persisted auth header mismatch: expected Bearer ${MOCK_API_KEY}, got ${transReq.authHeader}`);
  }
  if (transReq.model !== MOCK_MODEL || transReq.blockCount < 5) {
    throw new Error(`Unexpected translation request payload: ${JSON.stringify(transReq)}`);
  }
  if (!translatedReport.stylePresent || translatedReport.inlineCodeCount < 1) {
    throw new Error(
      `Expected injected stylesheet and preserved inline <code> token, got: ${JSON.stringify(translatedReport)}`,
    );
  }
  console.log(
    `✓ Persistence & real iOS Safari translation verified (${translatedReport.doneTrans} blocks done, ${translatedReport.inlineCodeCount} inline <code> preserved, auth header & model matched)`,
  );

  // 2. Live style switch ("竖线" -> border): expand sheet to full detent so Row 4 is visible at fixed top-down offset
  m = getPopupMetrics(udid) ?? m;
  runCmdOrThrow(
    [
      "axe",
      "swipe",
      "--start-x",
      String(Math.round(m.x0 + m.width / 2)),
      "--start-y",
      String(Math.round(m.y0 + m.height - 60)),
      "--end-x",
      String(Math.round(m.x0 + m.width / 2)),
      "--end-y",
      String(Math.round(m.y0 + 100)),
      "--udid",
      udid,
    ],
    "expand TranslateTab sheet to full detent",
  );
  const mFull = await waitForStablePopupMetrics(udid);
  tapPoint(
    udid,
    mFull.x0 + mFull.width - POPUP_LAYOUT.translateStyleBorderRightOffset,
    mFull.y0 + POPUP_LAYOUT.translateStyleRowFullDetentY,
    "Style: border (竖线)",
  );
  const styledReport = await server.waitForReport((r) => r.ptStyle === "border", "data-pt-style=border update", 10_000);
  console.log(`✓ Live translation style switch verified (data-pt-style=${styledReport.ptStyle})`);

  // 3. Clean restore ("恢复原文") -> 0 leftover nodes/attrs/style
  tapPoint(udid, mFull.x0 + mFull.width / 2, mFull.y0 + POPUP_LAYOUT.translatePrimaryBtnY, "Restore original button");
  const restoredReport = await server.waitForReport(
    (r) => r.totalTrans === 0 && r.ptIds === 0 && r.ptWraps === 0 && !r.stylePresent,
    "clean DOM restore with zero leftover nodes",
  );
  console.log(
    `✓ Clean restore verified (0 trans, 0 pt-id, 0 pt-wrap, style removed=${!restoredReport.stylePresent})`,
  );

  // 4. Re-translate same page (H3 regression)
  tapPoint(udid, mFull.x0 + mFull.width / 2, mFull.y0 + POPUP_LAYOUT.translatePrimaryBtnY, "Re-translate button");
  const retranslatedReport = await server.waitForReport(
    (r) => r.doneTrans >= 5 && r.errorTrans === 0,
    "re-translation after restore (H3 regression)",
  );
  console.log(`✓ Re-translation after restore verified (${retranslatedReport.doneTrans} blocks done)`);

  // Leave page clean
  tapPoint(udid, mFull.x0 + mFull.width / 2, mFull.y0 + POPUP_LAYOUT.translatePrimaryBtnY, "Final restore button");
  await server.waitForReport((r) => r.totalTrans === 0 && !r.stylePresent, "final restore");

  // 5. Touch gesture UI, honest Safari permission state & Settings app-switch resilience
  // Note: iOS Simulator cannot perform physical multi-finger touches (`isTrusted === true`),
  // so gesture recognition & `isTrusted` enforcement are covered by Layer 1 unit tests, while
  // real multi-touch feel & iOS system-gesture coexistence require physical-device testing.
  tapTab(udid, mFull, 3);
  await waitForNativeAnimation(250, "Svelte tab switch to Sync");
  assertPopupSheetLayout(udid, `${deviceName} (SyncTab)`, "iphone");

  // Tap middle segment ("三指轻点") in full-width Segmented control
  const syncMetrics = getPopupMetrics(udid) ?? mFull;
  tapPoint(
    udid,
    syncMetrics.x0 + syncMetrics.width / 2,
    syncMetrics.y0 + POPUP_LAYOUT.syncTouchGestureFullDetentY,
    "Touch gesture: three-finger (三指轻点)",
  );
  await waitForNativeAnimation(350, "touch gesture permission check & dynamic registration");
  await handleSafariPermissionAlertIfPresent(udid);
  await waitForNativeAnimation(350, "touch gesture permission state refresh");
  assertPopupSheetLayout(udid, `${deviceName} (SyncTab enabled)`, "iphone");

  const syncShot = screenshot(udid, "iphone-sync-touch-gesture.png");
  console.log(`✓ Saved iPhone SyncTab touch gesture screenshot: ${syncShot}`);

  // Regression check: switching out to iOS Settings and back to Safari while popup was open,
  // then dismissing and reopening the popup, must render cleanly (never stuck on "加载中…")
  // and remain interactive.
  runCmdOrThrow(["xcrun", "simctl", "launch", udid, "com.apple.Preferences"], "launch Settings for app-switch regression");
  await waitForStableNode(
    udid,
    (n) => n.type === "Application" && /Settings/i.test(nodeText(n)),
    "iOS Settings foreground",
    10_000,
  );
  runCmdOrThrow(["xcrun", "simctl", "launch", udid, "com.apple.mobilesafari"], "return to Safari from Settings");
  await until(
    () =>
      Boolean(
        getPopupMetrics(udid) ||
          findNode(
            udid,
            (n) =>
              String(n.AXUniqueId ?? "").startsWith("MoreMenuButton") ||
              n.AXUniqueId === "PageFormatMenuButton",
          ),
      ),
    "Safari foreground after returning from Settings",
    10_000,
  );

  if (getPopupMetrics(udid)) {
    await dismissPopup(udid);
  }
  const reopened = await openPlainTranslateOnIphone(udid);
  assertPopupSheetLayout(udid, `${deviceName} (TranslateTab after Settings switch)`, "iphone");

  // Mechanical liveness check: trigger translation & restore from the reopened popup
  // (would time out if popup were stuck on "加载中…" or IPC were wedged)
  tapPoint(
    udid,
    reopened.x0 + reopened.width / 2,
    reopened.y0 + POPUP_LAYOUT.translatePrimaryBtnY,
    "Translate button after Settings switch",
  );
  await server.waitForReport(
    (r) => r.doneTrans >= 5 && r.errorTrans === 0,
    "translation triggered from reopened popup after Settings switch",
    20_000,
  );
  tapPoint(
    udid,
    reopened.x0 + reopened.width / 2,
    reopened.y0 + POPUP_LAYOUT.translatePrimaryBtnY,
    "Restore button after Settings switch",
  );
  await server.waitForReport(
    (r) => r.totalTrans === 0 && !r.stylePresent,
    "restore triggered from reopened popup after Settings switch",
    15_000,
  );

  // Expand TranslateTab sheet so bottom touch-gesture status hint is visible in layout screenshot
  runCmdOrThrow(
    [
      "axe",
      "swipe",
      "--start-x",
      String(Math.round(reopened.x0 + reopened.width / 2)),
      "--start-y",
      String(Math.round(reopened.y0 + reopened.height - 60)),
      "--end-x",
      String(Math.round(reopened.x0 + reopened.width / 2)),
      "--end-y",
      String(Math.round(reopened.y0 + 100)),
      "--udid",
      udid,
    ],
    "expand TranslateTab sheet to show touch gesture hint",
  );
  await waitForStablePopupMetrics(udid);
  console.log("✓ Popup reopened cleanly after Settings app-switch and remained interactive");
}

async function runIpadLayoutCheck(server: ReturnType<typeof startLocalTestServer>, keepDevice: boolean) {
  const ipad = createEphemeralSimulator("ipad");
  try {
    console.log(`Booting ephemeral iPad simulator: ${ipad.name} (${ipad.udid})...`);
    runCmdOrThrow(["xcrun", "simctl", "boot", ipad.udid], `boot ${ipad.name}`);
    runCmdOrThrow(["xcrun", "simctl", "bootstatus", ipad.udid, "-b"], `bootstatus ${ipad.name}`);
    runCmdOrThrow(["xcrun", "simctl", "install", ipad.udid, APP_PATH], `install on ${ipad.name}`);
    runCmdOrThrow(["xcrun", "simctl", "openurl", ipad.udid, `${server.baseUrl}/fixture.html`], "openurl iPad");
    await dismissSafariFirstRunIfAny(ipad.udid);
    await openPlainTranslateOnFreshIpad(ipad.udid);
    assertPopupSheetLayout(ipad.udid, ipad.name, "ipad");
    const lightShot = screenshot(ipad.udid, "ipad-popup-light.png");
    runCmdOrThrow(["xcrun", "simctl", "ui", ipad.udid, "appearance", "dark"], "iPad dark mode");
    await waitForNativeAnimation(700, "iOS dark appearance transition including Safari toolbar");
    const darkShot = screenshot(ipad.udid, "ipad-popup-dark.png");
    console.log(`✓ Saved iPad layout screenshots: ${lightShot}, ${darkShot}`);
  } catch (err) {
    try {
      const failShot = screenshot(ipad.udid, "failure-ipad.png");
      console.error(`Captured iPad failure screenshot: ${failShot}`);
      console.error("iPad accessibility tree snapshot:\n" + dumpUiLabels(ipad.udid));
    } catch {
      // Ignore diagnostic capture errors
    }
    throw err;
  } finally {
    if (!keepDevice) {
      destroyEphemeralSimulator(ipad.udid);
    }
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));

  if (!opts.skipBuild) {
    console.log("Running Layer 2 iOS build & bundle check first...");
    runCmdOrThrow(["bun", "scripts/verify-safari-bundle.ts", "--sync", "--ios-only"], "verify-safari-bundle");
  }
  if (!existsSync(APP_PATH)) {
    throw new Error(`Missing built simulator app at ${APP_PATH}. Run without --skip-build.`);
  }

  const ephemeral = !opts.udid;
  const wasAlreadyBooted = !ephemeral && isSimulatorBooted(opts.udid);
  const iphone = ephemeral
    ? createEphemeralSimulator("iphone")
    : { udid: opts.udid, name: `Simulator (${opts.udid})` };
  const server = startLocalTestServer();

  try {
    console.log(`Local E2E server listening at ${server.baseUrl}`);
    if (!wasAlreadyBooted) {
      console.log(`Booting headless simulator: ${iphone.name} (${iphone.udid})...`);
      runCmd(["xcrun", "simctl", "boot", iphone.udid]);
    }
    runCmdOrThrow(["xcrun", "simctl", "bootstatus", iphone.udid, "-b"], "simctl bootstatus");

    try {
      await runCoreIosSmoke(iphone.udid, iphone.name, server);
      if (opts.checkLayout) {
        const shot = screenshot(iphone.udid, "iphone-popup-light.png");
        console.log(`✓ Saved iPhone popup screenshot: ${shot}`);
      }
    } catch (err) {
      try {
        const failShot = screenshot(iphone.udid, "failure-iphone.png");
        console.error(`Captured iPhone failure screenshot: ${failShot}`);
        console.error("iPhone accessibility tree snapshot:\n" + dumpUiLabels(iphone.udid));
      } catch {
        // Ignore diagnostic capture errors
      }
      throw err;
    }

    if (opts.checkLayout) {
      await runIpadLayoutCheck(server, opts.keepDevice);
    }

    console.log("\niOS Safari E2E smoke test PASSED.");
  } finally {
    server.stop();
    if (!opts.keepDevice) {
      if (ephemeral) {
        destroyEphemeralSimulator(iphone.udid);
      } else if (!wasAlreadyBooted) {
        runCmd(["xcrun", "simctl", "shutdown", iphone.udid]);
      }
    }
  }
}

main().catch((err) => {
  console.error("\niOS Safari E2E smoke test FAILED:", err instanceof Error ? err.message : err);
  process.exit(1);
});
