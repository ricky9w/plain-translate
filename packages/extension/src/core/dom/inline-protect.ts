import { isSkipTag, isVisuallyHiddenStyle, NESTED_BLOCK_BOUNDARY_TAGS } from "./walker.js";

const PROTECTED_INLINE_TAGS = new Set(["CODE", "KBD", "SAMP", "VAR"]);
const ALL_WS_RE = /\s+/g;
const HORIZONTAL_WS_RE = /[ \t\r\f\v]+/g;
const SPACES_AROUND_NEWLINE_RE = / *\n */g;
const EXCESS_NEWLINE_RE = /\n{3,}/g;
const PLACEHOLDER_RE = /\{\{c(\d+)\}\}/g;
const PRESERVE_NEWLINE_WS = new Set(["pre", "pre-wrap", "pre-line", "break-spaces"]);

export interface ProtectedTextResult {
  text: string;
  tokens: string[];
}

export function extractProtectedText(el: HTMLElement): ProtectedTextResult {
  const tokens: string[] = [];
  let out = "";
  const win = el.ownerDocument?.defaultView ?? null;
  const rootWhiteSpace = win ? win.getComputedStyle(el).whiteSpace : "";
  const rootPreserveNewlines = PRESERVE_NEWLINE_WS.has(rootWhiteSpace);

  const walk = (node: Node, visHidden: boolean, preserveNewlines: boolean) => {
    if (node.nodeType === 3) {
      if (!visHidden) {
        const raw = node.textContent ?? "";
        out += preserveNewlines ? raw : raw.replace(ALL_WS_RE, " ");
      }
      return;
    }
    if (node.nodeType !== 1) return;
    const child = node as HTMLElement;
    if (child.hasAttribute("data-pt-trans")) return;
    const tag = child.tagName;
    if (tag === "BR") {
      if (!visHidden) {
        out += "\n";
      }
      return;
    }
    if (NESTED_BLOCK_BOUNDARY_TAGS.has(tag)) {
      return;
    }
    if (
      child.hidden ||
      child.getAttribute("aria-hidden") === "true" ||
      child.getAttribute("translate") === "no" ||
      child.classList.contains("notranslate")
    ) {
      return;
    }
    if (PROTECTED_INLINE_TAGS.has(tag)) {
      if (win) {
        const style = win.getComputedStyle(child);
        if (
          style.display === "none" ||
          style.visibility === "hidden" ||
          isVisuallyHiddenStyle(style)
        ) {
          return;
        }
      }
      const idx = tokens.length;
      tokens.push(child.textContent ?? "");
      out += `{{c${idx}}}`;
      return;
    }
    if (isSkipTag(tag)) {
      return;
    }

    let childVisHidden = visHidden;
    let childPreserveNewlines = preserveNewlines;
    if (win) {
      const style = win.getComputedStyle(child);
      if (style.display === "none" || isVisuallyHiddenStyle(style)) {
        return;
      }
      childVisHidden = style.visibility === "hidden";
      if (style.whiteSpace) {
        childPreserveNewlines = PRESERVE_NEWLINE_WS.has(style.whiteSpace);
      }
    }
    for (let grand = child.firstChild; grand; grand = grand.nextSibling) {
      walk(grand, childVisHidden, childPreserveNewlines);
    }
  };

  for (let child = el.firstChild; child; child = child.nextSibling) {
    walk(child, false, rootPreserveNewlines);
  }

  const normalized = out
    .replace(HORIZONTAL_WS_RE, " ")
    .replace(SPACES_AROUND_NEWLINE_RE, "\n")
    .replace(EXCESS_NEWLINE_RE, "\n\n")
    .trim();
  return { text: normalized, tokens };
}

/**
 * Safely renders translated text into `container` without innerHTML.
 * Restores `{{cN}}` placeholders as `<code class="pt-trans-code">` using `textContent`.
 */
export function renderProtectedText(
  container: HTMLElement,
  translated: string,
  tokens: string[],
): void {
  // Fast path: most prose paragraphs have no protected inline code tokens
  if (tokens.length === 0) {
    container.textContent = translated;
    return;
  }

  const doc = container.ownerDocument;
  const frag = doc.createDocumentFragment();

  PLACEHOLDER_RE.lastIndex = 0;
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = PLACEHOLDER_RE.exec(translated)) !== null) {
    if (match.index > lastIndex) {
      frag.appendChild(doc.createTextNode(translated.slice(lastIndex, match.index)));
    }
    const idx = Number(match[1]);
    const tokenText = tokens[idx];
    if (tokenText !== undefined) {
      const codeEl = doc.createElement("code");
      codeEl.className = "pt-trans-code";
      codeEl.textContent = tokenText;
      frag.appendChild(codeEl);
    } else {
      frag.appendChild(doc.createTextNode(match[0]));
    }
    lastIndex = PLACEHOLDER_RE.lastIndex;
  }

  if (lastIndex < translated.length) {
    frag.appendChild(doc.createTextNode(translated.slice(lastIndex)));
  }

  if (typeof container.replaceChildren === "function") {
    container.replaceChildren(frag);
  } else {
    container.textContent = "";
    container.appendChild(frag);
  }
}
