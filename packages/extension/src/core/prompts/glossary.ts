import type { GlossaryDocument, GlossaryEntry, PromptOrigin } from "@plain-translate/shared";
import { normalizeGlossaryKey, normalizeGlossaryText } from "./normalize.js";
import { parseFrontmatter } from "./parser.js";

const ENDS_WITH_ASCII_LETTER_RE = /[a-z]$/;
const ES_PLURAL_ENDING_RE = /(?:s|x|z|ch|sh)$/;
const WHITESPACE_RE = /\s+/g;

/**
 * Latin letters (ASCII + Latin-1/Extended) and ASCII digits, explicitly excluding
 * multiplication `×` (0x00D7) and division `÷` (0x00F7) so expressions like `20×EBITDA`
 * and `A÷B` treat those operators as clean boundaries while CJK remains non-blocking.
 */
function isLatinOrDigit(code: number): boolean {
  if (code >= 0x30 && code <= 0x39) return true; // 0-9
  if (code >= 0x41 && code <= 0x5a) return true; // A-Z
  if (code >= 0x61 && code <= 0x7a) return true; // a-z
  if (code >= 0xc0 && code <= 0x024f) {
    return code !== 0xd7 && code !== 0xf7; // exclude × and ÷
  }
  return false;
}

function isCombiningDiacritic(code: number): boolean {
  return code >= 0x0300 && code <= 0x036f;
}

function isBoundaryBlocker(code: number): boolean {
  return isLatinOrDigit(code) || code === 0x5f || isCombiningDiacritic(code); // include `_` and combining marks
}

interface AcOutput {
  termId: number;
  len: number;
  checkLeft: boolean;
  checkRight: boolean;
}

interface AcNode {
  edgeChar: number;
  edgeChild: AcNode | null;
  edges: Map<number, AcNode> | null;
  fail: AcNode | null;
  dictLink: AcNode | null;
  out: AcOutput[] | null;
}

function createAcNode(): AcNode {
  return {
    edgeChar: -1,
    edgeChild: null,
    edges: null,
    fail: null,
    dictLink: null,
    out: null,
  };
}

function getChild(node: AcNode, code: number): AcNode | null {
  if (node.edges !== null) {
    return node.edges.get(code) ?? null;
  }
  return node.edgeChar === code ? node.edgeChild : null;
}

function addChild(node: AcNode, code: number): AcNode {
  if (node.edges !== null) {
    let child = node.edges.get(code);
    if (!child) {
      child = createAcNode();
      node.edges.set(code, child);
    }
    return child;
  }
  if (node.edgeChild === null) {
    const child = createAcNode();
    node.edgeChar = code;
    node.edgeChild = child;
    return child;
  }
  if (node.edgeChar === code) {
    return node.edgeChild;
  }
  // Unidirectional upgrade: 1 inline edge -> Map (≥2 edges)
  const map = new Map<number, AcNode>();
  map.set(node.edgeChar, node.edgeChild);
  const child = createAcNode();
  map.set(code, child);
  node.edges = map;
  node.edgeChar = -1;
  node.edgeChild = null;
  return child;
}

function insertPattern(root: AcNode, pattern: string, termId: number): void {
  let curr = root;
  for (let i = 0; i < pattern.length; i++) {
    curr = addChild(curr, pattern.charCodeAt(i));
  }
  const lastCode = pattern.charCodeAt(pattern.length - 1);
  const output: AcOutput = {
    termId,
    len: pattern.length,
    checkLeft: isLatinOrDigit(pattern.charCodeAt(0)),
    checkRight: isLatinOrDigit(lastCode) || isCombiningDiacritic(lastCode),
  };
  if (curr.out === null) {
    curr.out = [output];
  } else {
    curr.out.push(output);
  }
}

function buildAutomaton(terms: string[]): { root: AcNode; uniqueTerms: string[] } {
  const root = createAcNode();
  const uniqueTerms: string[] = [];
  const seen = new Set<string>();

  for (let i = 0; i < terms.length; i++) {
    const raw = terms[i]!.trim();
    if (!raw) continue;
    const norm = normalizeGlossaryKey(raw);
    if (!norm || seen.has(norm)) continue;
    seen.add(norm);

    const termId = uniqueTerms.length;
    uniqueTerms.push(raw);
    insertPattern(root, norm, termId);

    // Minimal English plural expansion for terms of length >= 2 ending in an ASCII letter
    // (avoids single-letter false matches like "a" -> "as" and prevents "RAG" -> "rages").
    if (norm.length >= 2 && ENDS_WITH_ASCII_LETTER_RE.test(norm)) {
      insertPattern(root, `${norm}s`, termId);
      if (ES_PLURAL_ENDING_RE.test(norm)) {
        insertPattern(root, `${norm}es`, termId);
      }
    }
  }

  // BFS to compute failure links and dictionary suffix links (`dictLink`)
  const queue: AcNode[] = [];
  let qHead = 0;

  const enqueueRootChild = (child: AcNode) => {
    child.fail = root;
    child.dictLink = null;
    queue.push(child);
  };
  if (root.edges !== null) {
    for (const child of root.edges.values()) enqueueRootChild(child);
  } else if (root.edgeChild !== null) {
    enqueueRootChild(root.edgeChild);
  }

  const linkChild = (u: AcNode, code: number, v: AcNode) => {
    let f = u.fail;
    while (f !== null && f !== root && getChild(f, code) === null) {
      f = f.fail;
    }
    const failTarget = (f !== null ? getChild(f, code) : null) ?? root;
    v.fail = failTarget;
    v.dictLink = failTarget.out !== null ? failTarget : failTarget.dictLink;
    queue.push(v);
  };

  while (qHead < queue.length) {
    const u = queue[qHead++]!;
    if (u.edges !== null) {
      for (const [code, child] of u.edges) {
        linkChild(u, code, child);
      }
    } else if (u.edgeChild !== null) {
      linkChild(u, u.edgeChar, u.edgeChild);
    }
  }

  return { root, uniqueTerms };
}

/**
 * Parses a single-file glossary markdown/text body into structured entries.
 * Line syntax:
 * - `Term`                      -> keep unmodified
 * - `Term | Context note`       -> keep unmodified in given context
 * - `Term => Target`            -> translate as Target
 * - `Term => Target | Context`  -> translate as Target in given context
 * Blank lines and `#` comment lines are ignored. Duplicate terms (case-insensitive) take the last definition.
 */
export function parseGlossaryBody(raw: string): GlossaryEntry[] {
  const { body } = parseFrontmatter(raw);
  const byKey = new Map<string, GlossaryEntry>();

  for (const rawLine of body.split("\n")) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;

    let mainPart = trimmed;
    let note: string | undefined;
    const pipeIdx = trimmed.indexOf("|");
    if (pipeIdx !== -1) {
      mainPart = trimmed.slice(0, pipeIdx).trim();
      const rawNote = trimmed.slice(pipeIdx + 1).trim();
      if (rawNote) note = rawNote;
    }
    if (!mainPart) continue;

    let term = mainPart;
    let target: string | undefined;
    const arrowIdx = mainPart.indexOf("=>");
    if (arrowIdx !== -1) {
      term = mainPart.slice(0, arrowIdx).trim();
      const rawTarget = mainPart.slice(arrowIdx + 2).trim();
      if (rawTarget) target = rawTarget;
    }

    if (!term) continue;

    // Display term only applies NFC + whitespace collapse (preserving original case,
    // fullwidth characters, and punctuation), while dedupe/matching uses normalizeGlossaryKey.
    const displayTerm = term.normalize("NFC").replace(WHITESPACE_RE, " ");
    const dedupeKey = normalizeGlossaryKey(displayTerm);
    if (!dedupeKey) continue;
    // Delete first so updated entries keep predictable insertion order
    byKey.delete(dedupeKey);
    byKey.set(dedupeKey, {
      term: displayTerm,
      ...(target ? { target } : {}),
      ...(note ? { note } : {}),
    });
  }

  return Array.from(byKey.values());
}

export function parseGlossaryDocument(
  raw: string,
  info: {
    id?: string;
    sourceId: string | null;
    filePath?: string;
    origin: PromptOrigin;
    updatedAt?: number;
  },
): GlossaryDocument {
  const { meta, body } = parseFrontmatter(raw);
  const fileBase = info.filePath?.split("/").pop()?.replace(/\.md$/i, "") || "glossary";
  const idSlug = meta.id?.trim() || fileBase;
  const id =
    info.id ??
    (info.origin === "remote" && info.sourceId ? `gh:${info.sourceId}:${idSlug}` : `builtin-${idSlug}`);

  return {
    id,
    sourceId: info.sourceId,
    ...(info.filePath ? { filePath: info.filePath } : {}),
    name: meta.name?.trim() || "术语表",
    ...(meta.description?.trim() ? { description: meta.description.trim() } : {}),
    raw: body,
    origin: info.origin,
    updatedAt: info.updatedAt ?? Date.now(),
  };
}

/**
 * Produces a deterministic canonical string of glossary entries for cache-key hashing.
 */
export function serializeGlossaryForCacheKey(entries: GlossaryEntry[]): string {
  if (entries.length === 0) return "";
  return entries
    .map((e) => `${normalizeGlossaryKey(e.term)}=>${e.target ?? ""}|${e.note ?? ""}`)
    .sort()
    .join("\n");
}

/**
 * Page-level lexical filter powered by an Aho-Corasick automaton with single-edge inlining
 * and per-endpoint boundary checks. Runs in O(P + L + Z) independent of glossary size M,
 * preserves original glossary order and spelling, and exits early once all terms match.
 */
export function matchGlossaryTermsInText(pageText: string, terms: string[]): string[] {
  if (!pageText || terms.length === 0) return [];

  const { root, uniqueTerms } = buildAutomaton(terms);
  const uniqueCount = uniqueTerms.length;
  if (uniqueCount === 0) return [];

  const normText = normalizeGlossaryText(pageText);
  const lenText = normText.length;
  if (lenText === 0) return [];

  const matchedFlags = new Uint8Array(uniqueCount);
  let matchedCount = 0;
  let state: AcNode = root;

  for (let i = 0; i < lenText; i++) {
    const code = normText.charCodeAt(i);
    let next = getChild(state, code);
    while (next === null && state !== root) {
      state = state.fail ?? root;
      next = getChild(state, code);
    }
    state = next ?? root;

    let cursor: AcNode | null = state.out !== null ? state : state.dictLink;
    while (cursor !== null) {
      const outs = cursor.out!;
      for (let k = 0; k < outs.length; k++) {
        const entry = outs[k]!;
        if (matchedFlags[entry.termId] === 1) continue;

        const start = i - entry.len + 1;
        const end = i + 1;
        if (entry.checkLeft && start > 0 && isBoundaryBlocker(normText.charCodeAt(start - 1))) {
          continue;
        }
        if (entry.checkRight && end < lenText && isBoundaryBlocker(normText.charCodeAt(end))) {
          continue;
        }

        matchedFlags[entry.termId] = 1;
        if (++matchedCount === uniqueCount) {
          return uniqueTerms;
        }
      }
      cursor = cursor.dictLink;
    }
  }

  const results: string[] = [];
  for (let i = 0; i < uniqueCount; i++) {
    if (matchedFlags[i] === 1) {
      results.push(uniqueTerms[i]!);
    }
  }
  return results;
}

export function filterGlossaryEntries(
  entries: GlossaryEntry[],
  matchedTerms?: string[],
): GlossaryEntry[] {
  if (matchedTerms === undefined) return entries;
  if (matchedTerms.length === 0 || entries.length === 0) return [];
  const allowed = new Set(matchedTerms.map((t) => normalizeGlossaryKey(t)).filter(Boolean));
  return entries.filter((e) => allowed.has(normalizeGlossaryKey(e.term)));
}
