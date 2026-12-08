import type { PageContextSnapshot } from "@plain-translate/shared";

const MAX_TITLE_CHARS = 160;
const MAX_DESCRIPTION_CHARS = 240;
const MAX_HEADING_CHARS = 80;
const MAX_OUTLINE_ITEMS = 15;
const MAX_OUTLINE_TOTAL_CHARS = 650;
const MAX_LEXICAL_TEXT_CHARS = 200_000;

const CHROME_ANCESTOR_TAGS = new Set(["NAV", "ASIDE", "FOOTER", "HEADER"]);

function normalizeSpace(raw: string): string {
  return raw.replace(/\s+/g, " ").trim();
}

function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars - 1).trimEnd()}…`;
}

function extractOwnHeadingText(el: HTMLElement): string {
  let out = "";
  const walk = (node: Node) => {
    if (node.nodeType === 3) {
      out += node.textContent ?? "";
      return;
    }
    if (node.nodeType !== 1) return;
    const child = node as HTMLElement;
    if (
      child.tagName === "SCRIPT" ||
      child.tagName === "STYLE" ||
      child.tagName === "SVG" ||
      child.hasAttribute("data-pt-trans") ||
      child.hidden ||
      child.getAttribute("aria-hidden") === "true"
    ) {
      return;
    }
    for (let grand = child.firstChild; grand; grand = grand.nextSibling) {
      walk(grand);
    }
  };
  walk(el);
  return normalizeSpace(out);
}

function isHeadingHiddenOrChrome(el: HTMLElement, stopAt: Element | null, win: (Window & typeof globalThis) | null): boolean {
  let curr: HTMLElement | null = el;
  while (curr && curr !== stopAt) {
    if (
      curr.hidden ||
      curr.getAttribute("aria-hidden") === "true" ||
      curr.hasAttribute("data-pt-trans") ||
      CHROME_ANCESTOR_TAGS.has(curr.tagName)
    ) {
      return true;
    }
    curr = curr.parentElement;
  }
  if (win) {
    const style = win.getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden") return true;
  }
  return false;
}

function collectHeadingsFromRoot(
  root: ParentNode,
  win: (Window & typeof globalThis) | null,
  stopAt: Element | null,
  titleLower: string,
): string[] {
  const nodes = root.querySelectorAll("h1, h2, h3");
  const outline: string[] = [];
  const seen = new Set<string>();
  let totalChars = 0;

  for (const node of nodes) {
    if (!(node instanceof HTMLElement)) continue;
    if (isHeadingHiddenOrChrome(node, stopAt, win)) continue;

    const rawText = extractOwnHeadingText(node);
    if (rawText.length < 2) continue;

    const lower = rawText.toLowerCase();
    if (seen.has(lower)) continue;
    if (titleLower && lower === titleLower && outline.length === 0) {
      // Avoid repeating exact page title as the sole H1 line
      seen.add(lower);
      continue;
    }

    const level = node.tagName === "H1" ? "#" : node.tagName === "H2" ? "##" : "###";
    const line = `${level} ${truncateText(rawText, MAX_HEADING_CHARS)}`;
    if (outline.length > 0 && totalChars + line.length > MAX_OUTLINE_TOTAL_CHARS) {
      break;
    }

    seen.add(lower);
    outline.push(line);
    totalChars += line.length + 1;
    if (outline.length >= MAX_OUTLINE_ITEMS) break;
  }

  return outline;
}

/**
 * Extracts lightweight, denoised page metadata once at session start:
 * - document title
 * - <meta name="description"> or <meta property="og:description">
 * - H1–H3 outline preferring <main>/<article> and skipping chrome/hidden headings
 */
export function extractPageContext(doc: Document): PageContextSnapshot {
  const title = truncateText(normalizeSpace(doc.title || ""), MAX_TITLE_CHARS);
  const titleLower = title.toLowerCase();

  let description = "";
  const metaDesc =
    doc.querySelector<HTMLMetaElement>('meta[name="description"]') ??
    doc.querySelector<HTMLMetaElement>('meta[property="og:description"]');
  if (metaDesc?.content) {
    const cleaned = normalizeSpace(metaDesc.content);
    const cleanedLower = cleaned.toLowerCase();
    if (cleaned.length >= 4 && (!titleLower || (cleanedLower !== titleLower && !titleLower.includes(cleanedLower)))) {
      description = truncateText(cleaned, MAX_DESCRIPTION_CHARS);
    }
  }

  let outline: string[] = [];
  const win = doc.defaultView;
  if (doc.body) {
    const primary = doc.querySelector("main, article");
    if (primary) {
      outline = collectHeadingsFromRoot(primary, win, primary.parentElement, titleLower);
    }
    if (outline.length === 0) {
      outline = collectHeadingsFromRoot(doc.body, win, doc.documentElement, titleLower);
    }
  }

  return {
    ...(title ? { title } : {}),
    ...(description ? { description } : {}),
    ...(outline.length > 0 ? { outline } : {}),
  };
}

/**
 * Builds a bounded plain-text corpus from page context + scanned elements for one-shot
 * page-level glossary lexical matching at session start.
 */
export function collectPageLexicalText(
  elements: Iterable<{ el: HTMLElement }>,
  pageContext: PageContextSnapshot,
): string {
  const chunks: string[] = [];
  let length = 0;

  const push = (raw: string | null | undefined) => {
    if (!raw || length >= MAX_LEXICAL_TEXT_CHARS) return;
    const remain = MAX_LEXICAL_TEXT_CHARS - length;
    const slice = raw.length > remain ? raw.slice(0, remain) : raw;
    chunks.push(slice);
    length += slice.length + 1;
  };

  push(pageContext.title);
  push(pageContext.description);
  if (pageContext.outline) {
    for (const line of pageContext.outline) push(line);
  }
  for (const item of elements) {
    push(item.el.textContent);
    if (length >= MAX_LEXICAL_TEXT_CHARS) break;
  }

  return chunks.join("\n");
}
