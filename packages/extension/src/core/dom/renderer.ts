import type { TranslationStyle } from "@plain-translate/shared";
import { renderProtectedText } from "./inline-protect.js";
import {
  findNestedBlockBoundary,
  hasNestedBlockChild,
  readHostLayoutKind,
  type HostLayoutKind,
} from "./walker.js";

const STYLE_ELEMENT_ID = "pt-trans-style";

const TRANSLATION_CSS = `
[data-pt-trans] {
  display: block;
  margin-top: 0.35em;
  font: inherit;
  line-height: inherit;
  letter-spacing: inherit;
  color: inherit;
  word-break: break-word;
  contain: style;
}
[data-pt-host-wrap="1"] {
  flex-wrap: wrap !important;
}
[data-pt-host-wrap="1"] > [data-pt-trans] {
  flex: 0 0 100%;
  width: 100%;
}
[data-pt-host-grid="1"] > [data-pt-trans] {
  grid-column: 1 / -1;
}
[data-pt-unclip="1"] {
  height: auto !important;
  max-height: none !important;
}
:where(:root[data-pt-style="muted"]) [data-pt-trans] {
  opacity: 0.82;
}
:where(:root[data-pt-style="border"]) [data-pt-trans] {
  opacity: 0.88;
  border-left: 2px solid color-mix(in srgb, currentColor 38%, transparent);
  padding-left: 0.65em;
}
:where(:root[data-pt-style="dashed"]) [data-pt-trans] {
  opacity: 0.9;
  text-decoration: underline dashed color-mix(in srgb, currentColor 35%, transparent) 1px;
  text-underline-offset: 4px;
}
[data-pt-trans][data-pt-state="pending"] {
  opacity: 0.45;
  font-size: 0.92em;
}
[data-pt-trans][data-pt-state="error"] {
  opacity: 0.78;
  font-size: 0.88em;
  color: #ba2623;
}
[data-pt-trans] [data-pt-retry] {
  all: unset;
  display: inline-block;
  box-sizing: border-box;
  font: inherit;
  font-size: 0.92em;
  line-height: 1.35;
  color: inherit;
  border: 1px solid color-mix(in srgb, currentColor 45%, transparent);
  border-radius: 4px;
  padding: 0.05em 0.45em;
  margin-left: 0.5em;
  cursor: pointer;
  vertical-align: baseline;
  text-decoration: none;
}
[data-pt-trans] [data-pt-retry]:hover {
  background: color-mix(in srgb, currentColor 10%, transparent);
}
[data-pt-trans] [data-pt-retry]:focus-visible {
  outline: 2px solid currentColor;
  outline-offset: 1px;
}
.pt-trans-code {
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 0.9em;
  padding: 0.05em 0.3em;
  border-radius: 4px;
  background: color-mix(in srgb, currentColor 9%, transparent);
}
`;

export function ensureStyleSheet(doc: Document, style?: TranslationStyle): void {
  if (style) {
    updateAllTranslationStyles(doc, style);
  }
  if (doc.getElementById(STYLE_ELEMENT_ID)) return;
  const styleEl = doc.createElement("style");
  styleEl.id = STYLE_ELEMENT_ID;
  styleEl.textContent = TRANSLATION_CSS;
  (doc.head ?? doc.documentElement).appendChild(styleEl);
}

export function removeStyleSheet(doc: Document): void {
  doc.getElementById(STYLE_ELEMENT_ID)?.remove();
  doc.documentElement?.removeAttribute("data-pt-style");
}

export function mountPendingTranslation(
  sourceEl: HTMLElement,
  blockId: string,
  style: TranslationStyle,
  hostLayout?: HostLayoutKind,
  unclipAncestors?: readonly HTMLElement[],
): HTMLElement {
  const doc = sourceEl.ownerDocument;
  // Read layout BEFORE mutating sourceEl attributes to avoid forced synchronous style recalc
  const layout = hostLayout ?? readHostLayoutKind(sourceEl);

  const rootEl = doc.documentElement;
  if (rootEl && rootEl.getAttribute("data-pt-style") !== style) {
    rootEl.setAttribute("data-pt-style", style);
  }

  sourceEl.setAttribute("data-pt-id", blockId);
  if (layout === "flex-row") {
    sourceEl.setAttribute("data-pt-host-wrap", "1");
  } else if (layout === "grid") {
    sourceEl.setAttribute("data-pt-host-grid", "1");
  }

  if (unclipAncestors) {
    for (const anc of unclipAncestors) {
      if (anc.isConnected && !anc.hasAttribute("data-pt-unclip")) {
        anc.setAttribute("data-pt-unclip", "1");
      }
    }
  }

  const transEl = doc.createElement("span");
  transEl.setAttribute("data-pt-trans", blockId);
  transEl.setAttribute("data-pt-state", "pending");
  transEl.setAttribute("translate", "no");
  transEl.className = "notranslate";
  transEl.textContent = "…";

  const nestedBoundary = findNestedBlockBoundary(sourceEl);
  if (nestedBoundary) {
    sourceEl.setAttribute("data-pt-split", "1");
    sourceEl.insertBefore(transEl, nestedBoundary);
  } else {
    if (hasNestedBlockChild(sourceEl)) {
      sourceEl.setAttribute("data-pt-split", "1");
    }
    sourceEl.appendChild(transEl);
  }
  return transEl;
}

export function applyTranslationResult(
  transEl: HTMLElement,
  translated: string,
  tokens: string[],
  targetLang: string,
): void {
  transEl.setAttribute("data-pt-state", "done");
  transEl.setAttribute("lang", targetLang);
  renderProtectedText(transEl, translated, tokens);
}

const MAX_INLINE_ERROR_CHARS = 72;
const NETWORK_ERROR_RE = /^(?:TypeError:\s*)?(?:Failed to fetch|Load failed|NetworkError\b.*)$/i;
const TIMEOUT_ERROR_RE = /^(?:TimeoutError|DOMException:\s*.*timed?\s*out|The operation timed out)$/i;
const HTTP_ERROR_RE = /^HTTP\s+(\d{3})(?::\s*(.*))?$/i;

const HTTP_STATUS_HINTS: Record<number, string> = {
  401: "鉴权失败",
  403: "无访问权限",
  404: "接口或模型不存在",
  408: "请求超时",
  429: "请求过多",
  500: "服务端异常",
  502: "服务端异常",
  503: "服务端异常",
  504: "请求超时",
  524: "请求超时",
};

function truncateInline(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars - 1).trimEnd()}…`;
}

export function formatTranslationError(raw: string): { text: string; title: string } {
  const cleaned = raw.replace(/\s+/g, " ").trim();
  if (!cleaned) {
    return { text: "翻译失败：未知错误", title: "未知错误" };
  }

  let summary: string;
  const httpMatch = HTTP_ERROR_RE.exec(cleaned);
  if (httpMatch) {
    const status = Number(httpMatch[1]);
    const detail = (httpMatch[2] ?? "").trim();
    if (detail) {
      summary = truncateInline(`HTTP ${status} · ${detail}`, MAX_INLINE_ERROR_CHARS);
    } else {
      const hint = HTTP_STATUS_HINTS[status];
      summary = hint ? `HTTP ${status} ${hint}` : `HTTP ${status}`;
    }
  } else if (NETWORK_ERROR_RE.test(cleaned)) {
    summary = "网络请求失败";
  } else if (TIMEOUT_ERROR_RE.test(cleaned)) {
    summary = "请求超时";
  } else {
    summary = truncateInline(cleaned, MAX_INLINE_ERROR_CHARS);
  }

  return {
    text: `翻译失败：${summary}`,
    title: cleaned,
  };
}

export function resetTranslationPending(transEl: HTMLElement): void {
  transEl.setAttribute("data-pt-state", "pending");
  transEl.removeAttribute("lang");
  transEl.textContent = "…";
}

export function applyTranslationError(transEl: HTMLElement, message: string): void {
  const doc = transEl.ownerDocument;
  const { text, title } = formatTranslationError(message);

  transEl.setAttribute("data-pt-state", "error");
  transEl.removeAttribute("lang");

  const textEl = doc.createElement("span");
  textEl.setAttribute("data-pt-error-text", "1");
  textEl.setAttribute("title", title);
  textEl.textContent = text;

  const retryBtn = doc.createElement("button");
  retryBtn.type = "button";
  retryBtn.setAttribute("data-pt-retry", "1");
  retryBtn.className = "pt-trans-retry";
  retryBtn.textContent = "重试";

  transEl.replaceChildren(textEl, retryBtn);
}

export function updateAllTranslationStyles(doc: Document, style: TranslationStyle): void {
  doc.documentElement?.setAttribute("data-pt-style", style);
}

function nowMs(): number {
  return typeof performance !== "undefined" && typeof performance.now === "function"
    ? performance.now()
    : Date.now();
}

export async function batchDomUpdates(
  tasks: Array<() => void>,
  frameBudgetMs = 8,
  doc?: Document,
): Promise<void> {
  if (tasks.length === 0) return;

  const scheduleNext = (cb: () => void): void => {
    const canUseRaf =
      typeof globalThis.requestAnimationFrame === "function" && !(doc && doc.hidden);
    if (canUseRaf) {
      globalThis.requestAnimationFrame(() => cb());
    } else {
      setTimeout(cb, 0);
    }
  };

  let index = 0;
  while (index < tasks.length) {
    await new Promise<void>((resolve) => {
      scheduleNext(() => {
        const deadline = nowMs() + frameBudgetMs;
        let ran = 0;
        while (index < tasks.length) {
          tasks[index++]!();
          ran++;
          if (ran >= 1 && index < tasks.length && nowMs() >= deadline) {
            break;
          }
        }
        resolve();
      });
    });
  }
}

function unwrapNodes(nodes: Iterable<Element>): void {
  const parentsToNormalize = new Set<Node>();
  for (const node of nodes) {
    const parent = node.parentNode;
    if (parent) {
      while (node.firstChild) {
        parent.insertBefore(node.firstChild, node);
      }
      parentsToNormalize.add(parent);
    }
    node.remove();
  }
  for (const parent of parentsToNormalize) {
    parent.normalize();
  }
}

export function cleanupTranslations(doc: Document): void {
  const transNodes = doc.querySelectorAll("[data-pt-trans]");
  for (const node of transNodes) {
    node.remove();
  }
  const wrapNodes = doc.querySelectorAll("[data-pt-wrap]");
  if (wrapNodes.length > 0) {
    unwrapNodes(wrapNodes);
  }
  const markedNodes = doc.querySelectorAll(
    "[data-pt-id], [data-pt-split], [data-pt-host-wrap], [data-pt-host-grid], [data-pt-unclip]",
  );
  for (const node of markedNodes) {
    node.removeAttribute("data-pt-id");
    node.removeAttribute("data-pt-split");
    node.removeAttribute("data-pt-host-wrap");
    node.removeAttribute("data-pt-host-grid");
    node.removeAttribute("data-pt-unclip");
  }
  removeStyleSheet(doc);
}
