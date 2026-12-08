import { describe, expect, it } from "vitest";
import {
  filterGlossaryEntries,
  matchGlossaryTermsInText,
  parseGlossaryBody,
  serializeGlossaryForCacheKey,
} from "../src/core/prompts/glossary.js";
import { normalizeGlossaryKey, normalizeGlossaryText } from "../src/core/prompts/normalize.js";

describe("Aho-Corasick glossary matcher (matchGlossaryTermsInText)", () => {
  it("1. matches CJK+Latin text without spaces while rejecting substring stems", () => {
    expect(matchGlossaryTermsInText("用Harness评测LLM的效果", ["Harness", "LLM", "AI"])).toEqual([
      "Harness",
      "LLM",
    ]);
    // Must not falsely match inside English word stems or snake_case identifiers
    expect(
      matchGlossaryTermsInText("harnessed said main my_ai_helper café", ["Harness", "AI", "fe"]),
    ).toEqual([]);
  });

  it("2. treats multiplication (×) and division (÷) operators as clean boundaries", () => {
    expect(matchGlossaryTermsInText("Valuation is 20×EBITDA with ratio A÷B.", ["EBITDA", "A", "B"])).toEqual([
      "EBITDA",
      "A",
      "B",
    ]);
  });

  it("3. checks left and right boundaries independently for symbol-prefixed, symbol-suffixed, and CJK-mixed terms", () => {
    // $NVDA: checkLeft=false, checkRight=true
    expect(matchGlossaryTermsInText("Long $NVDA into earnings", ["$NVDA"])).toEqual(["$NVDA"]);
    expect(matchGlossaryTermsInText("Ticker $NVDAx is synthetic", ["$NVDA"])).toEqual([]);

    // C++: checkLeft=true, checkRight=false
    expect(matchGlossaryTermsInText("用C++开发高性能内核，支持C++20", ["C++"])).toEqual(["C++"]);
    expect(matchGlossaryTermsInText("Legacy ABC++ compiler", ["C++"])).toEqual([]);

    // A股: checkLeft=true, checkRight=false
    expect(matchGlossaryTermsInText("今日A股市场成交放量", ["A股"])).toEqual(["A股"]);
    expect(matchGlossaryTermsInText("非标准的BA股代码", ["A股"])).toEqual([]);

    // Pure CJK terms: neither side requires ASCII boundary
    expect(matchGlossaryTermsInText("美债收益率曲线倒挂引发回撤", ["收益率曲线", "回撤"])).toEqual([
      "收益率曲线",
      "回撤",
    ]);
  });

  it("4. applies conservative English plural rules (+s and s/x/z/ch/sh +es) without RAG -> rages false match", () => {
    expect(
      matchGlossaryTermsInText(
        "The APIs process batches, boxes, hashes, buses, and Harnesses.",
        ["API", "batch", "box", "hash", "bus", "Harness"],
      ),
    ).toEqual(["API", "batch", "box", "hash", "bus", "Harness"]);

    // RAG must match RAGs, NOT rages
    expect(matchGlossaryTermsInText("The storm rages across the coast.", ["RAG"])).toEqual([]);
    expect(matchGlossaryTermsInText("Production RAGs rely on clean retrieval.", ["RAG"])).toEqual(["RAG"]);
  });

  it("5. handles overlapping prefixes and suffix nesting via dictLink without shadowing", () => {
    expect(
      matchGlossaryTermsInText("Triggered a margin call during volatility.", ["margin", "margin call"]),
    ).toEqual(["margin", "margin call"]);

    expect(
      matchGlossaryTermsInText("AIGC tools and AI research evolve rapidly.", ["AI", "AIGC"]),
    ).toEqual(["AI", "AIGC"]);

    // Pure suffix nesting: "AI" is a suffix of "OpenAI" (blocked by left boundary) vs "GC" suffix inside "AIGC" (blocked),
    // whereas "EBITDA" inside "EV/EBITDA" has `/` boundary -> both match!
    expect(matchGlossaryTermsInText("Trades at 18x EV/EBITDA.", ["EBITDA", "EV/EBITDA"])).toEqual([
      "EBITDA",
      "EV/EBITDA",
    ]);
  });

  it("6. normalizes repeated whitespace and newlines in multi-word phrases", () => {
    expect(
      matchGlossaryTermsInText("Managing context\n   window and yield\t\ncurve shifts.", [
        "context window",
        "yield curve",
        "short squeeze",
      ]),
    ).toEqual(["context window", "yield curve"]);
  });

  it("7. handles empty inputs, duplicate terms, single-char terms, order preservation, and large glossaries", () => {
    expect(matchGlossaryTermsInText("", ["AI"])).toEqual([]);
    expect(matchGlossaryTermsInText("   \n\t  ", ["AI"])).toEqual([]);
    expect(matchGlossaryTermsInText("Hello AI", [])).toEqual([]);
    expect(matchGlossaryTermsInText("Hello AI", ["", "   "])).toEqual([]);

    // Deduplicates case-insensitively while preserving original order & first spelling
    expect(
      matchGlossaryTermsInText("LLM and Harness", ["Harness", "llm", "LLM", "harness"]),
    ).toEqual(["Harness", "llm"]);

    // Single-character terms do not get +s pluralized ("a" must not match "as")
    expect(matchGlossaryTermsInText("Work as expected.", ["A"])).toEqual([]);
    expect(matchGlossaryTermsInText("Grade A performance.", ["A"])).toEqual(["A"]);

    // Large glossary regression test (2,000 terms across ASCII, CJK, and multi-word phrases)
    const bigTerms = Array.from({ length: 2000 }, (_, i) =>
      i % 4 === 0 ? `金融术语词条${i}` : i % 3 === 0 ? `phrase term ${i}` : `metric_${i}`,
    );
    bigTerms.push("Harness", "EV/EBITDA");

    const bigText = `${"Ordinary prose without matching entries. ".repeat(1000)}用Harness评估20×EV/EBITDA以及金融术语词条1200和phrase   term   333。`;
    const matched = matchGlossaryTermsInText(bigText, bigTerms);
    expect(matched).toEqual(["phrase term 333", "金融术语词条1200", "Harness", "EV/EBITDA"]);

    // End-to-end parse + filter parity
    const entries = parseGlossaryBody("Harness\nEV/EBITDA\ndrawdown => 回撤");
    expect(filterGlossaryEntries(entries, matched).map((e) => e.term)).toEqual([
      "Harness",
      "EV/EBITDA",
    ]);
  });

  it("8. enforces consistent normalization across parseGlossaryBody, matcher, filter, and cache key", () => {
    // Last definition wins even when internal whitespace differs
    const entries = parseGlossaryBody("yield curve => A\nyield   curve => B");
    expect(entries).toEqual([{ term: "yield curve", target: "B" }]);

    const matched = matchGlossaryTermsInText(
      "Watch the yield\t\ncurve closely.",
      entries.map((e) => e.term),
    );
    expect(matched).toEqual(["yield curve"]);
    expect(filterGlossaryEntries(entries, matched)).toEqual([{ term: "yield curve", target: "B" }]);

    // filterGlossaryEntries still matches even if caller passes differently spaced/cased/fullwidth matchedTerms
    expect(filterGlossaryEntries(entries, ["Yield   Curve"])).toEqual([
      { term: "yield curve", target: "B" },
    ]);

    // Cache key uses canonical normalized term
    expect(
      serializeGlossaryForCacheKey([{ term: "Yield  Curve", target: "收益率曲线" }]),
    ).toBe(serializeGlossaryForCacheKey([{ term: "yield curve", target: "收益率曲线" }]));
    expect(normalizeGlossaryKey("  ＡＩ  ")).toBe("ai");
    expect(normalizeGlossaryText("Ａ\u0301")).toBe("á");
  });

  it("9. handles Unicode NFC, fullwidth ASCII, ligatures, typography punctuation, soft hyphen, and ZWSP", () => {
    // NFD café matches NFC café, does NOT falsely match cafe
    expect(matchGlossaryTermsInText("A quiet cafe\u0301 in Paris.", ["café", "cafe"])).toEqual([
      "café",
    ]);

    // Non-precomposable combining diacritic (U+0300-0x036F) blocks false partial match
    expect(matchGlossaryTermsInText("Compute max\u0302 value.", ["max"])).toEqual([]);
    expect(matchGlossaryTermsInText("用max\u0302计算", ["max\u0302"])).toEqual(["max\u0302"]);
    expect(matchGlossaryTermsInText("max\u0302a", ["max\u0302"])).toEqual([]);

    // Fullwidth ASCII & ligatures in page text
    expect(
      matchGlossaryTermsInText(
        "关于ＡＩ、Ｃ＋＋、＄ＮＶＤＡ、ＧＰＴ－４和ﬁne-tuning与workﬂow的评测。",
        ["AI", "C++", "$NVDA", "GPT-4", "fine-tuning", "workflow"],
      ),
    ).toEqual(["AI", "C++", "$NVDA", "GPT-4", "fine-tuning", "workflow"]);

    // Fullwidth letter + combining accent composes after folding (folding runs before NFC)
    expect(matchGlossaryTermsInText("Letter Ａ\u0301 accent.", ["á"])).toEqual(["á"]);

    // Curly apostrophe (U+2018/U+2019), Unicode hyphens (U+2010/U+2011), soft hyphen (U+00AD)
    expect(matchGlossaryTermsInText("Moore\u2019s law continues to hold.", ["Moore's law"])).toEqual([
      "Moore's law",
    ]);
    expect(matchGlossaryTermsInText("Model fine\u2011tuning takes hours.", ["fine-tuning"])).toEqual([
      "fine-tuning",
    ]);
    expect(
      matchGlossaryTermsInText("Handle back\u00ADpressure gracefully.", ["backpressure"]),
    ).toEqual(["backpressure"]);

    // Zero-width space (U+200B) is preserved as a non-blocking boundary
    expect(matchGlossaryTermsInText("AI\u200Btools are evolving.", ["AI"])).toEqual(["AI"]);

    // Regression guards against NFKC's destructive decompositions (™, ①, ¹, Ⅱ)
    expect(
      matchGlossaryTermsInText("①AI基础设施、②LLM推理、NVIDIA CUDA™、AI¹、ⅡAI", [
        "AI",
        "LLM",
        "CUDA",
      ]),
    ).toEqual(["AI", "LLM", "CUDA"]);
  });

  it("10. preserves fullwidth punctuation and characters in parseGlossaryBody display terms", () => {
    // Fullwidth ｜, ＝, ＞, ＃ must NOT be parsed as glossary syntax delimiters
    const raw = [
      "资产｜配置 => asset allocation",
      "营收（同比） => YoY revenue",
      "ＡＩ => 人工智能",
    ].join("\n");
    const entries = parseGlossaryBody(raw);

    expect(entries).toHaveLength(3);
    expect(entries[0]).toEqual({ term: "资产｜配置", target: "asset allocation" });
    expect(entries[1]).toEqual({ term: "营收（同比）", target: "YoY revenue" });
    expect(entries[2]).toEqual({ term: "ＡＩ", target: "人工智能" });

    // Fullwidth term in glossary matches ASCII text and passes filterGlossaryEntries
    const matched = matchGlossaryTermsInText(
      "AI drives modern workflows.",
      entries.map((e) => e.term),
    );
    expect(matched).toEqual(["ＡＩ"]);
    expect(filterGlossaryEntries(entries, matched)).toEqual([
      { term: "ＡＩ", target: "人工智能" },
    ]);
  });
});
