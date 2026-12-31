const BLOCK_TAGS = new Set([
  "P",
  "H1",
  "H2",
  "H3",
  "H4",
  "H5",
  "H6",
  "LI",
  "BLOCKQUOTE",
  "DT",
  "DD",
  "TD",
  "TH",
  "FIGCAPTION",
  "SUMMARY",
]);

const LEAF_CONTAINER_TAGS = new Set([
  "DIV",
  "ARTICLE",
  "SECTION",
  "MAIN",
  "ASIDE",
  "HEADER",
  "FOOTER",
]);

export const NESTED_BLOCK_BOUNDARY_TAGS = new Set([
  ...BLOCK_TAGS,
  ...LEAF_CONTAINER_TAGS,
  "UL",
  "OL",
  "MENU",
  "DL",
  "TABLE",
  "THEAD",
  "TBODY",
  "TFOOT",
  "TR",
  "FIGURE",
  "DETAILS",
  "FORM",
  "NAV",
]);

const INLINE_PROTECTED_TAGS = new Set(["CODE", "KBD", "SAMP", "VAR"]);

const SKIP_TAGS = new Set([
  "SCRIPT",
  "STYLE",
  "NOSCRIPT",
  "TEMPLATE",
  "CODE",
  "PRE",
  "KBD",
  "SAMP",
  "VAR",
  "SVG",
  "MATH",
  "CANVAS",
  "IFRAME",
  "OBJECT",
  "EMBED",
  "TEXTAREA",
  "INPUT",
  "SELECT",
  "OPTION",
  "BUTTON",
]);

const HARD_BREAK_SKIP_TAGS = new Set(
  Array.from(SKIP_TAGS).filter((tag) => !INLINE_PROTECTED_TAGS.has(tag)),
);

const LOOSE_TEXT_CONTAINER_TAGS = new Set(["BODY", "DIV", "ARTICLE", "SECTION", "MAIN", "CENTER"]);
const NON_PROSE_INLINE_TAGS = new Set(["A", "LABEL", "ABBR", "TIME", "SUP", "SUB"]);
const CHROME_LANDMARK_TAGS = new Set(["HEADER", "FOOTER", "ASIDE", "NAV"]);
const MIN_MIXED_PROSE_CHARS = 40;

const NON_WORD_ONLY_RE = /^[\d\s.,:;!?'"()[\]{}<>/\\|@#$%^&*_+=~`-]+$/;
const URL_OR_EMAIL_RE = /^(https?:\/\/\S+|mailto:\S+|\S+@\S+\.\S+)$/i;
const HAS_LETTER_RE = /[\p{L}]/u;
const HAS_NON_WS_RE = /\S/;
const CLIP_ZERO_RE = /^rect\(\s*0(?:px)?[\s,]+0(?:px)?[\s,]+0(?:px)?[\s,]+0(?:px)?\s*\)$/i;
const CLIP_PATH_HIDDEN_RE =
  /^(?:circle\(\s*0(?:px|%)?(?:\s+at\s+[^)]+)?\)|inset\(\s*(?:50%|100%)\s*\)|polygon\(\s*0(?:px|%)?\s+0(?:px|%)?(?:\s*,\s*0(?:px|%)?\s+0(?:px|%)?)*\s*\))$/i;
const UNCLIP_SKIP_TAGS = new Set(["HTML", "BODY", "HEADER", "FOOTER", "NAV", "ASIDE"]);

// Bottom-up DFS summary bitmask flags
const FLAG_HAS_PT = 1;
const FLAG_HAS_BLOCK_OR_LEAF = 2;
const FLAG_HAS_VISIBLE_TEXT_BLOCK = 4;
const FLAG_HAS_COVERED = 8;

export type HostLayoutKind = "normal" | "flex-row" | "grid";
export type TrackedBlockKind = "none" | "block" | "split";

export interface ScannedBlock {
  el: HTMLElement;
  isSplit: boolean;
  hostLayout: HostLayoutKind;
  unclipAncestors?: HTMLElement[];
}

export interface CollectBlocksOptions {
  isTracked?: (el: HTMLElement) => TrackedBlockKind;
}

interface PendingLooseWrap {
  container: HTMLElement;
  runs: Node[][];
  unclipAncestors?: HTMLElement[];
}

export function isSkipTag(tagName: string): boolean {
  return SKIP_TAGS.has(tagName);
}

export function isBlockOrContainerTag(tagName: string): boolean {
  return NESTED_BLOCK_BOUNDARY_TAGS.has(tagName);
}

export function readHostLayoutKind(el: HTMLElement): HostLayoutKind {
  const win = el.ownerDocument?.defaultView;
  if (!win) return "normal";
  const computed = win.getComputedStyle(el);
  return classifyHostLayout(computed.display, computed.flexDirection);
}

function classifyHostLayout(display: string, flexDirection: string): HostLayoutKind {
  if (display === "flex" || display === "inline-flex") {
    if (!flexDirection || flexDirection.startsWith("row")) {
      return "flex-row";
    }
    return "normal";
  }
  if (display === "grid" || display === "inline-grid") {
    return "grid";
  }
  return "normal";
}

function isFlexOrGridDisplay(display: string): boolean {
  return (
    display === "flex" ||
    display === "inline-flex" ||
    display === "grid" ||
    display === "inline-grid"
  );
}

export function isVisuallyHiddenStyle(style: CSSStyleDeclaration): boolean {
  // Per CSS spec, opacity: 0 hides the entire element subtree (cannot be undone by descendants)
  if (style.opacity === "0") return true;
  const clipPath = style.clipPath;
  if (clipPath && clipPath !== "none" && CLIP_PATH_HIDDEN_RE.test(clipPath.trim())) {
    return true;
  }
  const clip = style.clip;
  if (clip && clip !== "auto" && CLIP_ZERO_RE.test(clip.trim())) {
    return true;
  }
  const overflow = style.overflow;
  const overflowHidden =
    overflow === "hidden" ||
    overflow === "clip" ||
    ((style.overflowX === "hidden" || style.overflowX === "clip") &&
      (style.overflowY === "hidden" || style.overflowY === "clip"));
  if (overflowHidden && (style.position === "absolute" || style.position === "fixed")) {
    const w = Number.parseFloat(style.width);
    const h = Number.parseFloat(style.height);
    if (Number.isFinite(w) && Number.isFinite(h) && w <= 1 && h <= 1) {
      return true;
    }
  }
  return false;
}

function parsePositivePx(raw: string): number {
  if (!raw || raw === "none" || raw === "auto") return Number.NaN;
  const trimmed = raw.trim();
  if (!trimmed.endsWith("px")) return Number.NaN;
  return Number.parseFloat(trimmed);
}

function shouldUnclipContainer(
  el: HTMLElement,
  style: CSSStyleDeclaration,
  insideChrome: boolean,
): boolean {
  if (insideChrome || UNCLIP_SKIP_TAGS.has(el.tagName)) return false;
  const pos = style.position;
  if (pos === "fixed" || pos === "sticky") return false;
  const oy = style.overflowY || style.overflow;
  if (oy === "auto" || oy === "scroll") return false;

  const clipsOverflow = oy === "hidden" || oy === "clip";
  const inlineHeightPx = parsePositivePx(el.style.height);
  const hasInlineFixedHeight = Number.isFinite(inlineHeightPx) && inlineHeightPx > 1;
  const computedMaxH = parsePositivePx(style.maxHeight);
  const maxHeightPx = Number.isFinite(computedMaxH)
    ? computedMaxH
    : parsePositivePx(el.style.maxHeight);
  const hasMaxHeightCap = Number.isFinite(maxHeightPx) && maxHeightPx > 1;

  if (!((clipsOverflow && hasInlineFixedHeight) || hasMaxHeightCap)) {
    return false;
  }

  // Keep intentionally collapsed containers (e.g. "Read more" teasers where scrollHeight > clientHeight
  // before translation, or 0px collapsed drawers) untouched.
  const ch = el.clientHeight;
  const sh = el.scrollHeight;
  if (ch > 0 && sh > ch + 2) {
    return false;
  }
  if (ch === 0 && sh > 0) {
    return false;
  }
  return true;
}

function isSkippedAttributeOrTag(el: HTMLElement): boolean {
  if (SKIP_TAGS.has(el.tagName)) return true;
  if (el.hidden) return true;
  if (el.getAttribute("aria-hidden") === "true") return true;
  if (el.getAttribute("translate") === "no") return true;
  if (el.classList.contains("notranslate")) return true;
  const ce = el.getAttribute("contenteditable");
  if (ce === "" || ce === "true") return true;
  return false;
}

interface AncestorScanContext {
  blocked: boolean;
  insideChrome: boolean;
  unclipAncestors: HTMLElement[];
}

function inspectAncestors(
  rootEl: HTMLElement,
  win: (Window & typeof globalThis) | null,
  isTracked?: (el: HTMLElement) => TrackedBlockKind,
): AncestorScanContext {
  const chain: HTMLElement[] = [];
  let parent = rootEl.parentElement;
  while (parent) {
    chain.push(parent);
    parent = parent.parentElement;
  }

  let insideChrome = false;
  const unclipAncestors: HTMLElement[] = [];
  // Walk top-down so insideChrome propagates to descendants
  for (let i = chain.length - 1; i >= 0; i--) {
    const anc = chain[i]!;
    if (isSkippedAttributeOrTag(anc)) return { blocked: true, insideChrome, unclipAncestors: [] };
    if (anc.hasAttribute("data-pt-trans") || anc.hasAttribute("data-pt-wrap")) {
      return { blocked: true, insideChrome, unclipAncestors: [] };
    }
    if (anc.hasAttribute("data-pt-id") && !anc.hasAttribute("data-pt-split")) {
      return { blocked: true, insideChrome, unclipAncestors: [] };
    }
    if (isTracked && isTracked(anc) === "block") {
      return { blocked: true, insideChrome, unclipAncestors: [] };
    }
    if (CHROME_LANDMARK_TAGS.has(anc.tagName)) {
      insideChrome = true;
    }
    if (win) {
      const style = win.getComputedStyle(anc);
      if (style.display === "none" || isVisuallyHiddenStyle(style)) {
        return { blocked: true, insideChrome, unclipAncestors: [] };
      }
      if (shouldUnclipContainer(anc, style, insideChrome)) {
        unclipAncestors.push(anc);
      }
    }
  }
  return { blocked: false, insideChrome, unclipAncestors };
}

export function isSubstantiveText(raw: string): boolean {
  if (raw.length < 2) return false;
  if (!HAS_LETTER_RE.test(raw)) return false;
  const text = raw.replace(/\s+/g, " ").trim();
  if (text.length < 2) return false;
  // Skip pure numbers, punctuation, symbols, whitespace
  if (NON_WORD_ONLY_RE.test(text)) return false;
  // Skip standalone URLs or emails
  if (URL_OR_EMAIL_RE.test(text)) return false;
  return true;
}

function isInlineChildExcludedFromText(
  child: HTMLElement,
  prunedElements?: Set<HTMLElement>,
): boolean {
  if (prunedElements?.has(child)) return true;
  if (SKIP_TAGS.has(child.tagName)) return true;
  if (child.hasAttribute("data-pt-trans")) return true;
  if (child.hidden || child.getAttribute("aria-hidden") === "true") return true;
  if (child.getAttribute("translate") === "no" || child.classList.contains("notranslate")) {
    return true;
  }
  return false;
}

function getOwnInlineTextExcludingTrans(
  el: HTMLElement,
  prunedElements?: Set<HTMLElement>,
  visibilityHiddenElements?: Set<HTMLElement>,
): string {
  let out = "";
  const walk = (node: Node, visHidden: boolean) => {
    if (node.nodeType === 3) {
      if (!visHidden) {
        out += node.textContent ?? "";
      }
      return;
    }
    if (node.nodeType !== 1) return;
    const child = node as HTMLElement;
    if (NESTED_BLOCK_BOUNDARY_TAGS.has(child.tagName)) return;
    if (isInlineChildExcludedFromText(child, prunedElements)) return;
    const childVisHidden = visibilityHiddenElements?.has(child) ?? false;
    for (let grand = child.firstChild; grand; grand = grand.nextSibling) {
      walk(grand, childVisHidden);
    }
  };
  const rootVisHidden = visibilityHiddenElements?.has(el) ?? false;
  for (let child = el.firstChild; child; child = child.nextSibling) {
    walk(child, rootVisHidden);
  }
  return out;
}

export function findNestedBlockBoundary(el: HTMLElement): HTMLElement | null {
  let seenInlineContent = false;
  let firstBoundary: HTMLElement | null = null;
  for (let child = el.firstChild; child; child = child.nextSibling) {
    if (child.nodeType === 3) {
      if (HAS_NON_WS_RE.test(child.textContent ?? "")) {
        seenInlineContent = true;
      }
      continue;
    }
    if (!(child instanceof HTMLElement)) continue;
    if (child.hasAttribute("data-pt-trans")) continue;
    if (NESTED_BLOCK_BOUNDARY_TAGS.has(child.tagName)) {
      if (!firstBoundary) firstBoundary = child;
      if (seenInlineContent) {
        return child;
      }
      continue;
    }
    if (!SKIP_TAGS.has(child.tagName)) {
      seenInlineContent = true;
    }
  }
  return seenInlineContent ? null : firstBoundary;
}

export function hasNestedBlockChild(el: HTMLElement): boolean {
  for (let child = el.firstElementChild; child; child = child.nextElementSibling) {
    if (!(child instanceof HTMLElement)) continue;
    if (child.hasAttribute("data-pt-trans")) continue;
    if (NESTED_BLOCK_BOUNDARY_TAGS.has(child.tagName)) {
      return true;
    }
  }
  return false;
}

function getVisibleTextExcludingTrans(
  el: HTMLElement,
  prunedElements?: Set<HTMLElement>,
  visibilityHiddenElements?: Set<HTMLElement>,
): string {
  let out = "";
  const walk = (node: Node, visHidden: boolean) => {
    if (node.nodeType === 3) {
      if (!visHidden) {
        out += node.textContent ?? "";
      }
      return;
    }
    if (node.nodeType !== 1) return;
    const child = node as HTMLElement;
    if (isInlineChildExcludedFromText(child, prunedElements)) return;
    const childVisHidden = visibilityHiddenElements?.has(child) ?? false;
    for (let grand = child.firstChild; grand; grand = grand.nextSibling) {
      walk(grand, childVisHidden);
    }
  };
  walk(el, visibilityHiddenElements?.has(el) ?? false);
  return out;
}

function isWhitespaceTextNode(node: Node | undefined): boolean {
  return Boolean(node && node.nodeType === 3 && !HAS_NON_WS_RE.test(node.textContent ?? ""));
}

function isBrElement(node: Node | undefined): boolean {
  return Boolean(node && node.nodeType === 1 && (node as HTMLElement).tagName === "BR");
}

function isLooseRunBoundary(
  node: Node,
  childFlagsByNode: Map<Node, number>,
  prunedElements: Set<HTMLElement>,
): boolean {
  if (node.nodeType !== 1) return false;
  if (!(node instanceof HTMLElement)) return true;
  if (prunedElements.has(node)) return true;
  const tag = node.tagName;
  if (tag === "HR") return true;
  if (NESTED_BLOCK_BOUNDARY_TAGS.has(tag)) return true;
  if (HARD_BREAK_SKIP_TAGS.has(tag)) return true;
  const flags = childFlagsByNode.get(node) ?? 0;
  if ((flags & (FLAG_HAS_PT | FLAG_HAS_COVERED | FLAG_HAS_BLOCK_OR_LEAF)) !== 0) return true;
  return false;
}

function getRunVisibleText(
  nodes: Node[],
  start: number,
  end: number,
  prunedElements: Set<HTMLElement>,
  visibilityHiddenElements: Set<HTMLElement>,
): string {
  let out = "";
  for (let i = start; i < end; i++) {
    const node = nodes[i]!;
    if (node.nodeType === 3) {
      out += node.textContent ?? "";
    } else if (node.nodeType === 1) {
      const el = node as HTMLElement;
      if (isInlineChildExcludedFromText(el, prunedElements)) continue;
      out += getVisibleTextExcludingTrans(el, prunedElements, visibilityHiddenElements);
    }
  }
  return out;
}

function hasPotentialLooseProseChild(container: HTMLElement, allowInlineProseWrapper: boolean): boolean {
  for (let node = container.firstChild; node; node = node.nextSibling) {
    if (node.nodeType === 3 && HAS_LETTER_RE.test(node.textContent ?? "")) {
      return true;
    }
    if (allowInlineProseWrapper && node.nodeType === 1 && node instanceof HTMLElement) {
      const tag = node.tagName;
      if (
        !NESTED_BLOCK_BOUNDARY_TAGS.has(tag) &&
        !SKIP_TAGS.has(tag) &&
        !NON_PROSE_INLINE_TAGS.has(tag) &&
        tag !== "BR" &&
        tag !== "HR"
      ) {
        return true;
      }
    }
  }
  return false;
}

function hasProseLetterInNode(
  node: Node,
  prunedElements: Set<HTMLElement>,
  visibilityHiddenElements: Set<HTMLElement>,
  visHidden: boolean,
): boolean {
  if (node.nodeType === 3) {
    return !visHidden && HAS_LETTER_RE.test(node.textContent ?? "");
  }
  if (node.nodeType !== 1 || !(node instanceof HTMLElement)) return false;
  const tag = node.tagName;
  if (NON_PROSE_INLINE_TAGS.has(tag) || NESTED_BLOCK_BOUNDARY_TAGS.has(tag)) return false;
  if (isInlineChildExcludedFromText(node, prunedElements)) return false;
  const childVisHidden = visibilityHiddenElements.has(node);
  for (let child = node.firstChild; child; child = child.nextSibling) {
    if (hasProseLetterInNode(child, prunedElements, visibilityHiddenElements, childVisHidden)) {
      return true;
    }
  }
  return false;
}

function hasProseTextInSlice(
  nodes: Node[],
  start: number,
  end: number,
  allowInlineProseWrapper: boolean,
  prunedElements: Set<HTMLElement>,
  visibilityHiddenElements: Set<HTMLElement>,
): boolean {
  for (let i = start; i < end; i++) {
    const node = nodes[i]!;
    if (node.nodeType === 3 && HAS_LETTER_RE.test(node.textContent ?? "")) {
      return true;
    }
    if (
      allowInlineProseWrapper &&
      node.nodeType === 1 &&
      hasProseLetterInNode(node, prunedElements, visibilityHiddenElements, false)
    ) {
      return true;
    }
  }
  return false;
}

function hasDoubleBrChild(el: HTMLElement): boolean {
  for (let node = el.firstChild; node; node = node.nextSibling) {
    if (!isBrElement(node)) continue;
    let next = node.nextSibling;
    while (next && isWhitespaceTextNode(next)) {
      next = next.nextSibling;
    }
    if (next && isBrElement(next)) return true;
  }
  return false;
}

function collectLooseRunsInContainer(
  container: HTMLElement,
  childFlagsByNode: Map<Node, number>,
  hasDoubleBr: boolean,
  allowInlineProseWrapper: boolean,
  prunedElements: Set<HTMLElement>,
  visibilityHiddenElements: Set<HTMLElement>,
): Node[][] {
  const children = Array.from(container.childNodes);
  const runs: Node[][] = [];
  let current: Node[] = [];

  const flushRun = () => {
    let start = 0;
    let end = current.length;
    while (start < end && (isWhitespaceTextNode(current[start]) || isBrElement(current[start]))) {
      start++;
    }
    while (end > start && (isWhitespaceTextNode(current[end - 1]) || isBrElement(current[end - 1]))) {
      end--;
    }
    if (
      end > start &&
      hasProseTextInSlice(
        current,
        start,
        end,
        allowInlineProseWrapper,
        prunedElements,
        visibilityHiddenElements,
      )
    ) {
      const visibleText = getRunVisibleText(
        current,
        start,
        end,
        prunedElements,
        visibilityHiddenElements,
      );
      const normalizedLen = visibleText.replace(/\s+/g, " ").trim().length;
      const meetsThreshold = hasDoubleBr || normalizedLen >= MIN_MIXED_PROSE_CHARS;
      if (meetsThreshold && isSubstantiveText(visibleText)) {
        runs.push(start === 0 && end === current.length ? current : current.slice(start, end));
      }
    }
    current = [];
  };

  for (let i = 0; i < children.length; i++) {
    const node = children[i]!;
    if (isLooseRunBoundary(node, childFlagsByNode, prunedElements)) {
      flushRun();
      continue;
    }

    // Treat consecutive <br> elements (separated only by whitespace, e.g. <br>\n<br>) as paragraph breaks
    if (isBrElement(node)) {
      let j = i + 1;
      while (j < children.length && isWhitespaceTextNode(children[j])) {
        j++;
      }
      if (j < children.length && isBrElement(children[j])) {
        flushRun();
        i = j;
        while (i + 1 < children.length) {
          let k = i + 1;
          while (k < children.length && isWhitespaceTextNode(children[k])) {
            k++;
          }
          if (k < children.length && isBrElement(children[k])) {
            i = k;
          } else {
            break;
          }
        }
        continue;
      }
    }

    current.push(node);
  }
  flushRun();
  return runs;
}

export function scanTranslatableBlocks(
  root: ParentNode,
  options?: CollectBlocksOptions,
): ScannedBlock[] {
  const doc = root instanceof Document ? root : root.ownerDocument;
  if (!doc) return [];

  const rootEl = root instanceof Document ? root.body : root;
  if (!(rootEl instanceof HTMLElement)) return [];

  const win = doc.defaultView;
  const isTracked = options?.isTracked;

  // Single O(D) ancestor guard & unclip context for subtree roots (e.g. MutationObserver nodes)
  const ancCtx =
    rootEl !== doc.body
      ? inspectAncestors(rootEl, win, isTracked)
      : { blocked: false, insideChrome: false, unclipAncestors: [] };
  if (ancCtx.blocked) {
    return [];
  }

  // Reserve slots in pre-order so post-order candidate decisions stay in document order in O(1)
  const slots: Array<ScannedBlock | null> = [];
  const nonSplitCandidates = new Set<HTMLElement>();
  const pendingLooseWraps: PendingLooseWrap[] = [];
  const prunedElements = new Set<HTMLElement>();
  const visibilityHiddenElements = new Set<HTMLElement>();
  const activeUnclipAncestors: HTMLElement[] = ancCtx.unclipAncestors.slice();

  const snapshotUnclipAncestors = (): HTMLElement[] | undefined =>
    activeUnclipAncestors.length > 0 ? activeUnclipAncestors.slice() : undefined;

  const visit = (el: HTMLElement, insideChrome: boolean): number => {
    const tag = el.tagName;
    const isBlock = BLOCK_TAGS.has(tag);
    const isLeafContainer = !isBlock && LEAF_CONTAINER_TAGS.has(tag);
    const selfBlockOrLeafFlag = isBlock || isLeafContainer ? FLAG_HAS_BLOCK_OR_LEAF : 0;

    // 1. Prune already-translated translation/wrapper nodes immediately
    if (el.hasAttribute("data-pt-trans") || el.hasAttribute("data-pt-wrap")) {
      return FLAG_HAS_PT | FLAG_HAS_COVERED;
    }

    // 2. Check existing tracking (DOM attribute or controller WeakMap for lazy-mounted blocks)
    const hasPtId = el.hasAttribute("data-pt-id");
    const hasPtSplit = hasPtId && el.hasAttribute("data-pt-split");
    const trackedKind = isTracked ? isTracked(el) : "none";

    // Non-split tracked block: prune entire subtree in O(1)
    if ((hasPtId && !hasPtSplit) || trackedKind === "block") {
      return FLAG_HAS_PT | FLAG_HAS_COVERED | selfBlockOrLeafFlag;
    }

    // 3. Prune skipped tags/attributes (never descend into <pre>, <code>, <svg>, [hidden], etc.)
    // Return 0 so hidden/skipped/notranslate child blocks do not sabotage visible parent leaf containers.
    if (isSkippedAttributeOrTag(el)) {
      prunedElements.add(el);
      return 0;
    }

    // 4. Single computed-style read per visited element (pure read phase, zero DOM writes)
    let display = "";
    let visibility = "";
    let flexDirection = "";
    let pushedUnclip = false;
    const nextInsideChrome = insideChrome || CHROME_LANDMARK_TAGS.has(tag);
    if (win) {
      const style = win.getComputedStyle(el);
      display = style.display;
      visibility = style.visibility;

      // Per CSS spec, display:none and opacity:0 / zero-clip / 1x1 sr-only hide the entire subtree
      if (display === "none" || isVisuallyHiddenStyle(style)) {
        prunedElements.add(el);
        return 0;
      }

      if (display === "flex" || display === "inline-flex") {
        flexDirection = style.flexDirection;
      }

      if (shouldUnclipContainer(el, style, nextInsideChrome)) {
        activeUnclipAncestors.push(el);
        pushedUnclip = true;
      }
    }

    // `visibility: hidden` may be overridden by a `visibility: visible` descendant -> do not prune
    const isVisible = visibility !== "hidden";
    if (!isVisible) {
      visibilityHiddenElements.add(el);
    }
    const isSplitAlreadyTracked = hasPtSplit || trackedKind === "split";
    const canBeCandidate = isVisible && !isSplitAlreadyTracked;

    // Reserve pre-order slot for BLOCK_TAGS before visiting children
    const slotIndex = canBeCandidate && isBlock ? slots.length : -1;
    if (slotIndex !== -1) {
      slots.push(null);
    }

    const allowInlineProseWrapper = LOOSE_TEXT_CONTAINER_TAGS.has(tag);
    const checkLoose =
      canBeCandidate &&
      !NON_PROSE_INLINE_TAGS.has(tag) &&
      !CHROME_LANDMARK_TAGS.has(tag) &&
      !isFlexOrGridDisplay(display) &&
      hasPotentialLooseProseChild(el, allowInlineProseWrapper);
    const childFlagsByNode = checkLoose ? new Map<Node, number>() : null;

    let childFlags = 0;
    let hasVisibleElementChild = false;
    for (let child = el.firstElementChild; child; child = child.nextElementSibling) {
      if (!(child instanceof HTMLElement)) continue;
      const cf = visit(child, nextInsideChrome);
      childFlags |= cf;
      if (!prunedElements.has(child)) {
        hasVisibleElementChild = true;
      }
      if (childFlagsByNode) {
        childFlagsByNode.set(child, cf);
      }
    }

    let selfFlags = selfBlockOrLeafFlag | childFlags;
    if (isSplitAlreadyTracked) {
      if (pushedUnclip) activeUnclipAncestors.pop();
      selfFlags |= FLAG_HAS_PT | FLAG_HAS_COVERED;
      return selfFlags;
    }

    const childHasPt = (childFlags & FLAG_HAS_PT) !== 0;
    let selectedAsCandidate = false;
    let hasVisibleText = false;

    if (canBeCandidate && !childHasPt) {
      if (isBlock) {
        const childHasVisibleTextBlock = (childFlags & FLAG_HAS_VISIBLE_TEXT_BLOCK) !== 0;
        if (childHasVisibleTextBlock) {
          // Compound block with its own inline text + nested blocks (e.g. <li>Item<ul>...</ul></li>)
          const ownText = getOwnInlineTextExcludingTrans(
            el,
            prunedElements,
            visibilityHiddenElements,
          );
          if (isSubstantiveText(ownText)) {
            const unclip = snapshotUnclipAncestors();
            slots[slotIndex] = {
              el,
              isSplit: true,
              hostLayout: classifyHostLayout(display, flexDirection),
              ...(unclip ? { unclipAncestors: unclip } : {}),
            };
            selectedAsCandidate = true;
            hasVisibleText = true;
            selfFlags |= FLAG_HAS_VISIBLE_TEXT_BLOCK | FLAG_HAS_COVERED;
          }
        } else {
          const visText = getVisibleTextExcludingTrans(
            el,
            prunedElements,
            visibilityHiddenElements,
          );
          if (HAS_NON_WS_RE.test(visText)) hasVisibleText = true;
          if (isSubstantiveText(visText)) {
            const unclip = snapshotUnclipAncestors();
            slots[slotIndex] = {
              el,
              isSplit: false,
              hostLayout: classifyHostLayout(display, flexDirection),
              ...(unclip ? { unclipAncestors: unclip } : {}),
            };
            nonSplitCandidates.add(el);
            selectedAsCandidate = true;
            selfFlags |= FLAG_HAS_VISIBLE_TEXT_BLOCK | FLAG_HAS_COVERED;
          }
        }
      } else if (isLeafContainer) {
        const childHasBlockOrLeaf = (childFlags & FLAG_HAS_BLOCK_OR_LEAF) !== 0;
        if (!childHasBlockOrLeaf) {
          const visText = getVisibleTextExcludingTrans(
            el,
            prunedElements,
            visibilityHiddenElements,
          );
          if (HAS_NON_WS_RE.test(visText)) hasVisibleText = true;
          if (isSubstantiveText(visText)) {
            const unclip = snapshotUnclipAncestors();
            slots.push({
              el,
              isSplit: false,
              hostLayout: classifyHostLayout(display, flexDirection),
              ...(unclip ? { unclipAncestors: unclip } : {}),
            });
            nonSplitCandidates.add(el);
            selectedAsCandidate = true;
            selfFlags |= FLAG_HAS_VISIBLE_TEXT_BLOCK | FLAG_HAS_COVERED;
          }
        }
      }
    }

    // Collect loose text runs (pure read; DOM wrapping happens in Phase 2 after all style reads)
    if (checkLoose && !selectedAsCandidate && childFlagsByNode) {
      const hasDoubleBr = hasDoubleBrChild(el);
      const childHasBlockOrLeaf = (childFlags & FLAG_HAS_BLOCK_OR_LEAF) !== 0;
      const eligible =
        LOOSE_TEXT_CONTAINER_TAGS.has(tag) || hasDoubleBr || childHasBlockOrLeaf;
      if (eligible) {
        const runs = collectLooseRunsInContainer(
          el,
          childFlagsByNode,
          hasDoubleBr,
          allowInlineProseWrapper,
          prunedElements,
          visibilityHiddenElements,
        );
        if (runs.length > 0) {
          const unclip = snapshotUnclipAncestors();
          pendingLooseWraps.push({
            container: el,
            runs,
            ...(unclip ? { unclipAncestors: unclip } : {}),
          });
          selfFlags |= FLAG_HAS_COVERED;
        }
      }
    }

    if (pushedUnclip) {
      activeUnclipAncestors.pop();
    }

    // An empty/script-only leaf container (no visible children, no visible text) should not block its parent
    if (isLeafContainer && !selectedAsCandidate && childFlags === 0 && !hasVisibleElementChild && !hasVisibleText) {
      return 0;
    }

    return selfFlags;
  };

  visit(rootEl, ancCtx.insideChrome);

  const results: ScannedBlock[] = [];
  for (let i = 0; i < slots.length; i++) {
    const entry = slots[i];
    if (entry !== null && entry !== undefined) {
      results.push(entry);
    }
  }

  // Phase 2 (pure write): wrap substantive loose text runs now that all getComputedStyle reads are done
  let wrappedAny = false;
  for (const { container, runs, unclipAncestors } of pendingLooseWraps) {
    if (!container.isConnected) continue;

    // Skip if any ancestor was selected as a non-split candidate
    let parent = container.parentElement;
    let insideCovered = false;
    while (parent) {
      if (nonSplitCandidates.has(parent)) {
        insideCovered = true;
        break;
      }
      if (parent === rootEl) break;
      parent = parent.parentElement;
    }
    if (insideCovered) continue;

    for (const run of runs) {
      const first = run[0];
      if (!first || first.parentNode !== container) continue;
      // Fast path: a single standalone <span> prose run can be translated directly without DOM wrapping
      if (
        run.length === 1 &&
        first instanceof HTMLElement &&
        first.tagName === "SPAN" &&
        !first.hasAttribute("data-pt-id") &&
        !first.hasAttribute("data-pt-wrap")
      ) {
        wrappedAny = true;
        results.push({
          el: first,
          isSplit: false,
          hostLayout: "normal",
          ...(unclipAncestors ? { unclipAncestors } : {}),
        });
        continue;
      }
      const wrapper = doc.createElement("span");
      wrapper.setAttribute("data-pt-wrap", "1");
      container.insertBefore(wrapper, first);
      for (const node of run) {
        if (node.parentNode === container) {
          wrapper.appendChild(node);
        }
      }
      wrappedAny = true;
      results.push({
        el: wrapper,
        isSplit: false,
        hostLayout: "normal",
        ...(unclipAncestors ? { unclipAncestors } : {}),
      });
    }
  }

  // Only re-sort into document order if loose wrappers were appended after the main pass
  if (wrappedAny && results.length > 1) {
    results.sort((a, b) => {
      if (a.el === b.el) return 0;
      const pos = a.el.compareDocumentPosition(b.el);
      return pos & 4 ? -1 : pos & 2 ? 1 : 0;
    });
  }

  return results;
}

export function collectTranslatableBlocks(
  root: ParentNode,
  options?: CollectBlocksOptions,
): HTMLElement[] {
  return scanTranslatableBlocks(root, options).map((b) => b.el);
}
