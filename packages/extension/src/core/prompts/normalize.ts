const COMPAT_FOLD_RE = /[\uFF01-\uFF5E\uFB00-\uFB04\u2018\u2019\u2010\u2011\u00AD]/g;
const WHITESPACE_RE = /\s+/g;

const LIGATURE_MAP: Record<number, string> = {
  0xfb00: "ff",
  0xfb01: "fi",
  0xfb02: "fl",
  0xfb03: "ffi",
  0xfb04: "ffl",
};

function foldCompatChar(ch: string): string {
  const code = ch.charCodeAt(0);
  if (code >= 0xff01 && code <= 0xff5e) {
    return String.fromCharCode(code - 0xfee0);
  }
  if (code >= 0xfb00 && code <= 0xfb04) {
    return LIGATURE_MAP[code]!;
  }
  if (code === 0x2018 || code === 0x2019) return "'";
  if (code === 0x2010 || code === 0x2011) return "-";
  if (code === 0x00ad) return "";
  return ch;
}

/**
 * Canonical normalization for glossary matching keys and page text:
 * 1. Fold fullwidth ASCII (\uFF01-\uFF5E) and Latin typographic ligatures (\uFB00-\uFB04)
 * 2. Fold curly apostrophes (\u2018/\u2019 -> '), Unicode hyphens (\u2010/\u2011 -> -),
 *    and strip soft hyphens (\u00AD) while intentionally preserving zero-width space (\u200B)
 * 3. Unicode NFC (runs after folding so fullwidth letter + combining mark composes cleanly,
 *    without NFKC's destructive decomposition of ™, ①, ¹, Ⅱ)
 * 4. Collapse whitespace (\s+ -> " ") and lowercase
 */
export function normalizeGlossaryText(input: string): string {
  return input
    .replace(COMPAT_FOLD_RE, foldCompatChar)
    .normalize("NFC")
    .replace(WHITESPACE_RE, " ")
    .toLowerCase();
}

/**
 * Canonical lookup/dedupe key for a single glossary term.
 */
export function normalizeGlossaryKey(term: string): string {
  return normalizeGlossaryText(term).trim();
}
