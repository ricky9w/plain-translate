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
}

export interface CollectBlocksOptions {
  isTracked?: (el: HTMLElement) => TrackedBlockKind;
}

interface PendingLooseWrap {
  container: HTMLElement;
  runs: Node[][];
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

function isAncestorBlocked(
  rootEl: HTMLElement,
  win: (Window & typeof globalThis) | null,
  isTracked?: (el: HTMLElement) => TrackedBlockKind,
): boolean {
  let parent = rootEl.parentElement;
  while (parent) {
    if (isSkippedAttributeOrTag(parent)) return true;
    if (parent.hasAttribute("data-pt-trans") || parent.hasAttribute("data-pt-wrap")) return true;
    if (parent.hasAttribute("data-pt-id") && !parent.hasAttribute("data-pt-split")) return true;
    if (isTracked && isTracked(parent) === "block") return true;
    if (win && win.getComputedStyle(parent).display === "none") return true;
    parent = parent.parentElement;
  }
  return false;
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

function getOwnInlineTextExcludingTrans(el: HTMLElement): string {
  let out = "";
  const walk = (node: Node) => {
    if (node.nodeType === 3) {
      out += node.textContent ?? "";
      return;
    }
    if (node.nodeType !== 1) return;
    const child = node as HTMLElement;
    if (SKIP_TAGS.has(child.tagName)) return;
    if (NESTED_BLOCK_BOUNDARY_TAGS.has(child.tagName)) return;
    if (child.hasAttribute("data-pt-trans")) return;
    if (child.getAttribute("translate") === "no" || child.classList.contains("notranslate")) return;
    for (let grand = child.firstChild; grand; grand = grand.nextSibling) {
      walk(grand);
    }
  };
  for (let child = el.firstChild; child; child = child.nextSibling) {
    walk(child);
  }
  return out;
}

export function findNestedBlockBoundary(el: HTMLElement): HTMLElement | null {
  for (let child = el.firstElementChild; child; child = child.nextElementSibling) {
    if (!(child instanceof HTMLElement)) continue;
    if (child.hasAttribute("data-pt-trans")) continue;
    if (NESTED_BLOCK_BOUNDARY_TAGS.has(child.tagName)) {
      return child;
    }
  }
  return null;
}

function getVisibleTextExcludingTrans(el: HTMLElement): string {
  let out = "";
  const walk = (node: Node) => {
    if (node.nodeType === 3) {
      out += node.textContent ?? "";
      return;
    }
    if (node.nodeType !== 1) return;
    const child = node as HTMLElement;
    if (SKIP_TAGS.has(child.tagName)) return;
    if (child.hasAttribute("data-pt-trans")) return;
    if (child.getAttribute("translate") === "no" || child.classList.contains("notranslate")) return;
    for (let grand = child.firstChild; grand; grand = grand.nextSibling) {
      walk(grand);
    }
  };
  walk(el);
  return out;
}

function isWhitespaceTextNode(node: Node | undefined): boolean {
  return Boolean(node && node.nodeType === 3 && !HAS_NON_WS_RE.test(node.textContent ?? ""));
}

function isBrElement(node: Node | undefined): boolean {
  return Boolean(node && node.nodeType === 1 && (node as HTMLElement).tagName === "BR");
}

function isLooseRunBoundary(node: Node, childFlagsByNode: Map<Node, number>): boolean {
  if (node.nodeType !== 1) return false;
  if (!(node instanceof HTMLElement)) return true;
  const tag = node.tagName;
  if (tag === "HR") return true;
  if (NESTED_BLOCK_BOUNDARY_TAGS.has(tag)) return true;
  if (HARD_BREAK_SKIP_TAGS.has(tag)) return true;
  const flags = childFlagsByNode.get(node) ?? 0;
  if ((flags & (FLAG_HAS_PT | FLAG_HAS_COVERED)) !== 0) return true;
  return false;
}

function getRunVisibleText(nodes: Node[], start: number, end: number): string {
  let out = "";
  for (let i = start; i < end; i++) {
    const node = nodes[i]!;
    if (node.nodeType === 3) {
      out += node.textContent ?? "";
    } else if (node.nodeType === 1) {
      const el = node as HTMLElement;
      if (SKIP_TAGS.has(el.tagName)) continue;
      if (el.hasAttribute("data-pt-trans")) continue;
      if (el.getAttribute("translate") === "no" || el.classList.contains("notranslate")) continue;
      out += getVisibleTextExcludingTrans(el);
    }
  }
  return out;
}

function hasLetterDirectTextNode(container: HTMLElement): boolean {
  for (let node = container.firstChild; node; node = node.nextSibling) {
    if (node.nodeType === 3 && HAS_LETTER_RE.test(node.textContent ?? "")) {
      return true;
    }
  }
  return false;
}

function hasLetterDirectTextInSlice(nodes: Node[], start: number, end: number): boolean {
  for (let i = start; i < end; i++) {
    const node = nodes[i]!;
    if (node.nodeType === 3 && HAS_LETTER_RE.test(node.textContent ?? "")) {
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
    if (end > start && hasLetterDirectTextInSlice(current, start, end)) {
      const visibleText = getRunVisibleText(current, start, end);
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
    if (isLooseRunBoundary(node, childFlagsByNode)) {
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

  // Single O(D) ancestor guard for subtree roots (e.g. MutationObserver nodes)
  if (rootEl !== doc.body && isAncestorBlocked(rootEl, win, isTracked)) {
    return [];
  }

  // Reserve slots in pre-order so post-order candidate decisions stay in document order in O(1)
  const slots: Array<ScannedBlock | null> = [];
  const nonSplitCandidates = new Set<HTMLElement>();
  const pendingLooseWraps: PendingLooseWrap[] = [];

  const visit = (el: HTMLElement): number => {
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
    if (isSkippedAttributeOrTag(el)) {
      return selfBlockOrLeafFlag;
    }

    // 4. Single computed-style read per visited element (pure read phase, zero DOM writes)
    let display = "";
    let visibility = "";
    let flexDirection = "";
    if (win) {
      const style = win.getComputedStyle(el);
      display = style.display;
      visibility = style.visibility;
      if (display === "flex" || display === "inline-flex") {
        flexDirection = style.flexDirection;
      }
    }

    // Per CSS spec, `display: none` unconditionally hides the entire subtree -> safe to prune
    if (display === "none") {
      return selfBlockOrLeafFlag;
    }

    // `visibility: hidden` may be overridden by a `visibility: visible` descendant -> do not prune
    const isVisible = visibility !== "hidden";
    const isSplitAlreadyTracked = hasPtSplit || trackedKind === "split";
    const canBeCandidate = isVisible && !isSplitAlreadyTracked;

    // Reserve pre-order slot for BLOCK_TAGS before visiting children
    const slotIndex = canBeCandidate && isBlock ? slots.length : -1;
    if (slotIndex !== -1) {
      slots.push(null);
    }

    // Only allocate a per-child flag map for containers that actually have direct letter text
    const checkLoose =
      canBeCandidate &&
      !NON_PROSE_INLINE_TAGS.has(tag) &&
      !CHROME_LANDMARK_TAGS.has(tag) &&
      !isFlexOrGridDisplay(display) &&
      hasLetterDirectTextNode(el);
    const childFlagsByNode = checkLoose ? new Map<Node, number>() : null;

    let childFlags = 0;
    for (let child = el.firstElementChild; child; child = child.nextElementSibling) {
      if (!(child instanceof HTMLElement)) continue;
      const cf = visit(child);
      childFlags |= cf;
      if (childFlagsByNode) {
        childFlagsByNode.set(child, cf);
      }
    }

    let selfFlags = selfBlockOrLeafFlag | childFlags;
    if (isSplitAlreadyTracked) {
      selfFlags |= FLAG_HAS_PT | FLAG_HAS_COVERED;
      return selfFlags;
    }

    const childHasPt = (childFlags & FLAG_HAS_PT) !== 0;
    let selectedAsCandidate = false;

    if (canBeCandidate && !childHasPt) {
      if (isBlock) {
        const childHasVisibleTextBlock = (childFlags & FLAG_HAS_VISIBLE_TEXT_BLOCK) !== 0;
        if (childHasVisibleTextBlock) {
          // Compound block with its own inline text + nested blocks (e.g. <li>Item<ul>...</ul></li>)
          if (isSubstantiveText(getOwnInlineTextExcludingTrans(el))) {
            slots[slotIndex] = {
              el,
              isSplit: true,
              hostLayout: classifyHostLayout(display, flexDirection),
            };
            selectedAsCandidate = true;
            selfFlags |= FLAG_HAS_VISIBLE_TEXT_BLOCK | FLAG_HAS_COVERED;
          }
        } else if (isSubstantiveText(getVisibleTextExcludingTrans(el))) {
          slots[slotIndex] = {
            el,
            isSplit: false,
            hostLayout: classifyHostLayout(display, flexDirection),
          };
          nonSplitCandidates.add(el);
          selectedAsCandidate = true;
          selfFlags |= FLAG_HAS_VISIBLE_TEXT_BLOCK | FLAG_HAS_COVERED;
        }
      } else if (isLeafContainer) {
        const childHasBlockOrLeaf = (childFlags & FLAG_HAS_BLOCK_OR_LEAF) !== 0;
        if (!childHasBlockOrLeaf && isSubstantiveText(getVisibleTextExcludingTrans(el))) {
          slots.push({
            el,
            isSplit: false,
            hostLayout: classifyHostLayout(display, flexDirection),
          });
          nonSplitCandidates.add(el);
          selectedAsCandidate = true;
          selfFlags |= FLAG_HAS_VISIBLE_TEXT_BLOCK | FLAG_HAS_COVERED;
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
        const runs = collectLooseRunsInContainer(el, childFlagsByNode, hasDoubleBr);
        if (runs.length > 0) {
          pendingLooseWraps.push({ container: el, runs });
          selfFlags |= FLAG_HAS_COVERED;
        }
      }
    }

    return selfFlags;
  };

  visit(rootEl);

  const results: ScannedBlock[] = [];
  for (let i = 0; i < slots.length; i++) {
    const entry = slots[i];
    if (entry !== null && entry !== undefined) {
      results.push(entry);
    }
  }

  // Phase 2 (pure write): wrap substantive loose text runs now that all getComputedStyle reads are done
  let wrappedAny = false;
  for (const { container, runs } of pendingLooseWraps) {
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
      const wrapper = doc.createElement("span");
      wrapper.setAttribute("data-pt-wrap", "1");
      container.insertBefore(wrapper, first);
      for (const node of run) {
        if (node.parentNode === container) {
          wrapper.appendChild(node);
        }
      }
      wrappedAny = true;
      results.push({ el: wrapper, isSplit: false, hostLayout: "normal" });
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
