import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import type {
  GlossaryEntry,
  PageContextSnapshot,
  TranslateBatchItem,
} from "@plain-translate/shared";

export interface ItemAssertion {
  mustContain?: string[];
  mustContainRegex?: string[];
  mustNotContain?: string[];
}

export interface EvalCase {
  id: string;
  suite?: string;
  category: string;
  description: string;
  targetLang?: string;
  pageContext?: PageContextSnapshot;
  explicitGlossary?: GlossaryEntry[];
  reference?: Record<string, string>;
  items: TranslateBatchItem[];
  assertions?: Record<string, ItemAssertion>;
}

export const ALL_PUBLIC_SUITES = [
  "wmt24pp",
  "wmt25-terminology",
  "wmt25-general-mt",
] as const;

export type PublicSuiteName = (typeof ALL_PUBLIC_SUITES)[number];

export function isPublicSuiteName(value: string): value is PublicSuiteName {
  return (ALL_PUBLIC_SUITES as readonly string[]).includes(value);
}

const USER_AGENT = "plain-translate-eval/1.0";

function escapeRegex(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function truncateTitle(text: string, maxLen = 120): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen - 1).trimEnd()}…`;
}

function containsTermInsensitive(haystack: string, term: string): boolean {
  const escaped = escapeRegex(term.trim());
  if (!escaped) return false;
  const startsWord = /^[A-Za-z0-9]/.test(term);
  const endsWord = /[A-Za-z0-9]$/.test(term);
  const pattern = `${startsWord ? "\\b" : ""}${escaped}${endsWord ? "\\b" : ""}`;
  return new RegExp(pattern, "i").test(haystack);
}

interface HfRow {
  row: {
    lp?: string;
    domain?: string;
    document_id?: string;
    segment_id?: number;
    is_bad_source?: boolean;
    source?: string;
    target?: string;
  };
}

/**
 * Fetches coherent multi-paragraph documents from `google/wmt24pp` (en-zh_CN)
 * via Hugging Face Datasets Server (`news` and `social`, excluding `is_bad_source`).
 */
export async function fetchWmt24ppCases(maxSegmentsPerDoc = 6): Promise<EvalCase[]> {
  const cases: EvalCase[] = [];

  for (const domain of ["news", "social"] as const) {
    const where = encodeURIComponent(`"domain"='${domain}'`);
    const url = `https://datasets-server.huggingface.co/filter?dataset=google%2Fwmt24pp&config=en-zh_CN&split=train&where=${where}&offset=0&length=80`;
    const res = await fetch(url, { headers: { "User-Agent": USER_AGENT } });
    if (!res.ok) {
      throw new Error(`Failed to fetch google/wmt24pp (${domain}): HTTP ${res.status}`);
    }

    const data = (await res.json()) as { rows?: HfRow[] };
    const byDoc = new Map<string, Array<{ source: string; target: string }>>();

    for (const { row } of data.rows ?? []) {
      if (row.is_bad_source) continue;
      const source = row.source?.trim();
      const target = row.target?.trim();
      const docId = row.document_id?.trim();
      if (!source || !target || !docId) continue;
      const list = byDoc.get(docId) ?? [];
      list.push({ source, target });
      byDoc.set(docId, list);
    }

    const selected = Array.from(byDoc.entries()).find(([, segs]) => segs.length >= 3);
    if (!selected) {
      throw new Error(`No multi-segment ${domain} document found in google/wmt24pp sample.`);
    }

    const [docId, segs] = selected;
    const slice = segs.slice(0, maxSegmentsPerDoc);
    cases.push({
      id: `wmt24pp-${domain}`,
      suite: "wmt24pp",
      category: `public-wmt24pp-${domain}`,
      description: `Coherent ${slice.length}-segment ${domain} document from google/wmt24pp (en-zh_CN, doc=${docId}).`,
      targetLang: "zh-CN",
      pageContext: {
        title: truncateTitle(slice[0]!.source),
        description: `WMT24++ ${domain} article (${docId})`,
      },
      items: slice.map((s, idx) => ({ id: `b${idx + 1}`, text: s.source })),
      reference: Object.fromEntries(slice.map((s, idx) => [`b${idx + 1}`, s.target])),
    });
  }

  return cases;
}

interface Wmt25TermDoc {
  en?: string;
  terms?: Record<string, string[]>;
}

function splitMarkdownDoc(raw: string): {
  title: string;
  outline: string[];
  paragraphs: string[];
} {
  const blocks = raw
    .split(/\n\n+/)
    .map((b) => b.trim())
    .filter(Boolean);
  const outline: string[] = [];
  const paragraphs: string[] = [];

  for (const block of blocks) {
    if (block.startsWith("#")) {
      outline.push(block);
    } else if (block.length >= 80) {
      paragraphs.push(block);
    }
  }

  const title = outline[0]?.replace(/^#+\s*/, "").trim() || "WMT25 Financial Terminology Document";
  return { title, outline: outline.slice(0, 6), paragraphs };
}

/**
 * Fetches financial documents + curated terminology from `wmt-conference/wmt25-terminology`
 * (Track 2, 2023 en->zh HKMA dataset). Produces:
 * 1) `wmt25-terminology-proper`: matched domain terms injected as explicitGlossary + regex checks.
 * 2) `wmt25-terminology-distractor`: unrelated terms from another doc to test resistance to false injection.
 */
export async function fetchWmt25TerminologyCases(maxParagraphs = 3): Promise<EvalCase[]> {
  const url =
    "https://raw.githubusercontent.com/wmt-conference/wmt25-terminology/main/additional_metrics/fsp/data/test_data_filtered_terms/track2/2023.enzh.proper.jsonl";
  const res = await fetch(url, { headers: { "User-Agent": USER_AGENT } });
  if (!res.ok) {
    throw new Error(`Failed to fetch wmt25-terminology: HTTP ${res.status}`);
  }

  const docs = (await res.text())
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Wmt25TermDoc)
    .filter((d) => typeof d.en === "string" && d.terms && Object.keys(d.terms).length > 0);

  if (docs.length < 2) {
    throw new Error("Insufficient documents in wmt25-terminology dataset.");
  }

  const docA = splitMarkdownDoc(docs[0]!.en!);
  const parasA = docA.paragraphs.slice(0, maxParagraphs);
  const corpusA = parasA.join("\n");
  const matchedTermsA: Array<{ term: string; targets: string[] }> = [];

  for (const [term, targets] of Object.entries(docs[0]!.terms!)) {
    const cleanTargets = targets.map((t) => t.trim()).filter(Boolean);
    if (cleanTargets.length === 0) continue;
    if (containsTermInsensitive(corpusA, term)) {
      matchedTermsA.push({ term, targets: cleanTargets });
    }
  }

  const selectedProper = matchedTermsA.slice(0, 12);
  const properGlossary: GlossaryEntry[] = selectedProper.map(({ term, targets }) => ({
    term,
    target: targets[0]!,
    note: "金融監管語境",
  }));

  const properAssertions: Record<string, ItemAssertion> = {};
  for (let idx = 0; idx < parasA.length; idx++) {
    const para = parasA[idx]!;
    const itemId = `b${idx + 1}`;
    const paraRegexes: string[] = [];
    const seenRegex = new Set<string>();
    for (const { term, targets } of selectedProper) {
      if (containsTermInsensitive(para, term)) {
        const pattern = targets.map(escapeRegex).join("|");
        if (seenRegex.has(pattern)) continue;
        seenRegex.add(pattern);
        paraRegexes.push(pattern);
        if (paraRegexes.length >= 3) break;
      }
    }
    if (paraRegexes.length > 0) {
      properAssertions[itemId] = { mustContainRegex: paraRegexes };
    }
  }

  // Distractor case: take document 1 paragraphs + unrelated terms from document 0
  const docB = splitMarkdownDoc(docs[1]!.en!);
  const parasB = docB.paragraphs.slice(0, maxParagraphs);
  const corpusB = `${docB.title}\n${parasB.join("\n")}`;
  const distractors: GlossaryEntry[] = [];
  const forbiddenTargets: string[] = [];
  const seenTargets = new Set<string>();

  for (const [term, targets] of Object.entries(docs[0]!.terms!)) {
    const firstTarget = targets[0]?.trim();
    if (!firstTarget || firstTarget.length < 3) continue;
    if (firstTarget === term || seenTargets.has(firstTarget)) continue;
    // Skip if the term or any significant word (>= 5 chars) overlaps with docB to avoid false positives
    const contentWords = term.split(/[^A-Za-z0-9]+/).filter((w) => w.length >= 5);
    const overlapsDocB =
      containsTermInsensitive(corpusB, term) ||
      contentWords.some((w) => containsTermInsensitive(corpusB, w));
    if (!overlapsDocB) {
      seenTargets.add(firstTarget);
      distractors.push({ term, target: firstTarget, note: "金融監管語境" });
      forbiddenTargets.push(firstTarget);
      if (distractors.length >= 6) break;
    }
  }

  const distractorAssertions: Record<string, ItemAssertion> = {};
  for (let idx = 0; idx < parasB.length; idx++) {
    distractorAssertions[`b${idx + 1}`] = {
      mustNotContain: forbiddenTargets,
    };
  }

  return [
    {
      id: "wmt25-terminology-proper",
      suite: "wmt25-terminology",
      category: "public-wmt25-terminology-proper",
      description: `WMT25 Terminology (HKMA 2023 en->zh-HK): ${parasA.length} finance paragraphs with ${properGlossary.length} matched proper terms.`,
      targetLang: "zh-HK",
      pageContext: {
        title: docA.title,
        description: "HKMA Annual Report 2023 financial terminology benchmark (proper mode).",
        outline: docA.outline,
      },
      explicitGlossary: properGlossary,
      items: parasA.map((text, idx) => ({ id: `b${idx + 1}`, text })),
      assertions: properAssertions,
    },
    {
      id: "wmt25-terminology-distractor",
      suite: "wmt25-terminology",
      category: "public-wmt25-terminology-distractor",
      description: `WMT25 Terminology distractor test (HKMA 2023 en->zh-HK): ${distractors.length} unrelated glossary terms must not leak into translation.`,
      targetLang: "zh-HK",
      pageContext: {
        title: docB.title,
        description: "HKMA Annual Report 2023 financial terminology benchmark (distractor resistance).",
        outline: docB.outline,
      },
      explicitGlossary: distractors,
      items: parasB.map((text, idx) => ({ id: `b${idx + 1}`, text })),
      assertions: distractorAssertions,
    },
  ];
}

interface Wmt25GenMtRow {
  doc_id?: string;
  domain?: string;
  src_lang?: string;
  tgt_lang?: string;
  src_text?: string;
  refs?: Record<string, string | { ref?: string; text?: string }>;
}

function extractWmt25RefText(refs?: Wmt25GenMtRow["refs"]): string {
  const refA = refs?.refA;
  if (typeof refA === "string") return refA.trim();
  if (refA && typeof refA === "object") {
    if (typeof refA.ref === "string") return refA.ref.trim();
    if (typeof refA.text === "string") return refA.text.trim();
  }
  return "";
}

/**
 * Fetches document-level multi-paragraph web articles (`news` and `social`, en -> zh_CN)
 * with human references from `wmt-conference/wmt25-general-mt`.
 */
export async function fetchWmt25GeneralMtCases(maxParagraphs = 6): Promise<EvalCase[]> {
  const url =
    "https://raw.githubusercontent.com/wmt-conference/wmt25-general-mt/main/data/wmt25-genmt.jsonl";
  const res = await fetch(url, { headers: { "User-Agent": USER_AGENT } });
  if (!res.ok) {
    throw new Error(`Failed to fetch wmt25-general-mt: HTTP ${res.status}`);
  }

  const raw = await res.text();
  const picked = new Map<"news" | "social", { docId: string; src: string[]; ref: string[] }>();

  for (const line of raw.split("\n")) {
    if (picked.size === 2) break;
    if (!line.includes('"en"') || !line.includes('"zh_CN"')) continue;

    let row: Wmt25GenMtRow;
    try {
      row = JSON.parse(line) as Wmt25GenMtRow;
    } catch {
      continue;
    }

    if (row.src_lang !== "en" || row.tgt_lang !== "zh_CN") continue;
    if (row.domain !== "news" && row.domain !== "social") continue;
    if (picked.has(row.domain)) continue;

    const srcText = row.src_text?.trim();
    const refText = extractWmt25RefText(row.refs);
    if (!srcText || !refText) continue;

    const srcParas = srcText
      .split(/\n\n+/)
      .map((p) => p.trim())
      .filter(Boolean);
    const refParas = refText
      .split(/\n\n+/)
      .map((p) => p.trim())
      .filter(Boolean);

    if (srcParas.length < 3 || srcParas.length !== refParas.length) continue;

    picked.set(row.domain, {
      docId: row.doc_id ?? `wmt25-${row.domain}`,
      src: srcParas.slice(0, maxParagraphs),
      ref: refParas.slice(0, maxParagraphs),
    });
  }

  const cases: EvalCase[] = [];
  for (const domain of ["news", "social"] as const) {
    const entry = picked.get(domain);
    if (!entry) {
      throw new Error(`No paragraph-aligned ${domain} en->zh_CN document found in wmt25-general-mt.`);
    }
    cases.push({
      id: `wmt25-genmt-${domain}`,
      suite: "wmt25-general-mt",
      category: `public-wmt25-genmt-${domain}`,
      description: `Document-level ${entry.src.length}-paragraph ${domain} article from wmt25-general-mt (en->zh_CN, doc=${entry.docId}).`,
      targetLang: "zh-CN",
      pageContext: {
        title: truncateTitle(entry.src[0]!),
        description: `WMT25 General MT ${domain} document (${entry.docId})`,
      },
      items: entry.src.map((text, idx) => ({ id: `b${idx + 1}`, text })),
      reference: Object.fromEntries(entry.ref.map((text, idx) => [`b${idx + 1}`, text])),
    });
  }

  return cases;
}

export async function fetchPublicSuite(suite: PublicSuiteName): Promise<EvalCase[]> {
  switch (suite) {
    case "wmt24pp":
      return fetchWmt24ppCases();
    case "wmt25-terminology":
      return fetchWmt25TerminologyCases();
    case "wmt25-general-mt":
      return fetchWmt25GeneralMtCases();
  }
}

/**
 * Ensures a public benchmark suite exists in `<workDir>/datasets/public-<suite>.json`,
 * fetching from upstream on demand and caching locally inside the gitignored work directory.
 */
export async function ensurePublicSuite(
  suite: PublicSuiteName,
  workDir: string,
  options?: { refresh?: boolean },
): Promise<{ path: string; cases: EvalCase[]; cached: boolean }> {
  const datasetsDir = resolve(workDir, "datasets");
  const outPath = resolve(datasetsDir, `public-${suite}.json`);

  if (!options?.refresh && existsSync(outPath)) {
    const cases = JSON.parse(readFileSync(outPath, "utf8")) as EvalCase[];
    return { path: outPath, cases, cached: true };
  }

  mkdirSync(datasetsDir, { recursive: true });
  const cases = await fetchPublicSuite(suite);
  writeFileSync(outPath, `${JSON.stringify(cases, null, 2)}\n`, "utf8");
  return { path: outPath, cases, cached: false };
}

function parseCliArgs(argv: string[]) {
  const args: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    if (!token.startsWith("--")) continue;
    const key = token.slice(2);
    const next = argv[i + 1];
    if (!next || next.startsWith("--")) {
      args[key] = true;
    } else {
      args[key] = next;
      i++;
    }
  }
  return args;
}

async function runCli() {
  const args = parseCliArgs(process.argv.slice(2));
  const rootDir = resolve(import.meta.dir, "..");
  const workDir = resolve(
    rootDir,
    String(args["work-dir"] ?? process.env.EVAL_WORK_DIR ?? "evals/.work"),
  );
  const refresh = Boolean(args.refresh);
  const rawSuites = typeof args.suites === "string" ? args.suites : ALL_PUBLIC_SUITES.join(",");
  const suites = rawSuites
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  for (const s of suites) {
    if (!isPublicSuiteName(s)) {
      throw new Error(
        `Unknown public suite "${s}". Available: ${ALL_PUBLIC_SUITES.join(", ")}`,
      );
    }
  }

  console.log(`Work dir: ${workDir}`);
  for (const suite of suites as PublicSuiteName[]) {
    console.log(`Fetching public benchmark: ${suite}${refresh ? " (refresh)" : ""}...`);
    const res = await ensurePublicSuite(suite, workDir, { refresh });
    const totalParas = res.cases.reduce((sum, c) => sum + c.items.length, 0);
    console.log(
      `  -> ${res.cached ? "cached" : "saved"} ${res.cases.length} cases (${totalParas} paragraphs) at ${res.path}`,
    );
  }
}

if (import.meta.main) {
  void runCli().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
