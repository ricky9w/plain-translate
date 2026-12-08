import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type {
  GlossaryEntry,
  PromptItem,
  ProviderConfig,
  TranslationContext,
} from "@plain-translate/shared";
import {
  filterGlossaryEntries,
  matchGlossaryTermsInText,
  parseGlossaryBody,
} from "../packages/extension/src/core/prompts/glossary.js";
import { parsePromptMarkdown } from "../packages/extension/src/core/prompts/parser.js";
import {
  buildChatMessages,
  parseBatchTranslationResponse,
} from "../packages/extension/src/core/translate/batcher.js";
import { callOpenAiCompatible } from "../packages/extension/src/core/translate/client.js";
import {
  ALL_PUBLIC_SUITES,
  ensurePublicSuite,
  isPublicSuiteName,
  type EvalCase,
  type PublicSuiteName,
} from "./fetch-eval-benchmarks.js";

interface Layer1Result {
  passed: boolean;
  missingIds: string[];
  placeholderErrors: string[];
  assertionErrors: string[];
}

interface JudgePassResult {
  winner: "A" | "B" | "tie";
  reason: string;
  errorsA: string[];
  errorsB: string[];
}

interface BlindAbResult {
  verdict: "candidate" | "baseline" | "tie";
  candidateScore: number;
  baselineScore: number;
  positionSensitive: boolean;
  pass1: JudgePassResult; // A = Candidate, B = Baseline
  pass2: JudgePassResult; // A = Baseline, B = Candidate
  candidateErrors: string[];
  baselineErrors: string[];
}

interface CaseEvalRecord {
  case: EvalCase;
  suite: string;
  elapsedMs: number;
  error?: string;
  matchedGlossaryTerms: string[];
  candidateTranslations: Record<string, string>;
  candidateLayer1: Layer1Result;
  baselineTranslations?: Record<string, string>;
  baselineLayer1?: Layer1Result;
  blindAb?: BlindAbResult;
}

const MINIMAL_BASELINE_PROMPT: PromptItem = {
  id: "eval-minimal-baseline",
  sourceId: null,
  name: "Minimal Baseline",
  body: "Translate each input paragraph into {{target_lang}}. Keep inline placeholders like {{c0}} intact.",
  origin: "local",
  temperature: 0.2,
  updatedAt: 0,
};

function parseArgs(argv: string[]) {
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

function isNonRetryableError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /\bHTTP (401|402|403|404)\b/.test(msg);
}

async function withRetry<T>(
  fn: () => Promise<T>,
  retries: number,
  label: string,
): Promise<T> {
  let lastErr: unknown;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (attempt >= retries || isNonRetryableError(err)) {
        throw err;
      }
      const delayMs = 800 * 2 ** attempt;
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`  [retry ${attempt + 1}/${retries}] ${label}: ${msg} (waiting ${delayMs}ms)`);
      await Bun.sleep(delayMs);
    }
  }
  throw lastErr;
}

async function mapWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  const workerCount = Math.max(1, Math.min(concurrency, items.length));

  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (true) {
        const idx = nextIndex++;
        if (idx >= items.length) return;
        results[idx] = await worker(items[idx]!, idx);
      }
    }),
  );

  return results;
}

function extractPlaceholders(text: string): string[] {
  return Array.from(text.matchAll(/\{\{c\d+\}\}/g), (m) => m[0]).sort();
}

function checkLayer1(testCase: EvalCase, translations: Map<string, string>): Layer1Result {
  const missingIds: string[] = [];
  const placeholderErrors: string[] = [];
  const assertionErrors: string[] = [];

  for (const item of testCase.items) {
    const translated = translations.get(item.id);
    if (!translated || !translated.trim()) {
      missingIds.push(item.id);
      continue;
    }

    const expectedPh = extractPlaceholders(item.text);
    const actualPh = extractPlaceholders(translated);
    if (expectedPh.join(",") !== actualPh.join(",")) {
      placeholderErrors.push(
        `${item.id}: expected placeholders [${expectedPh.join(", ")}], got [${actualPh.join(", ")}]`,
      );
    }

    const rule = testCase.assertions?.[item.id];
    if (!rule) continue;

    for (const needle of rule.mustContain ?? []) {
      if (!translated.includes(needle)) {
        assertionErrors.push(`${item.id}: missing required substring "${needle}"`);
      }
    }
    for (const pattern of rule.mustContainRegex ?? []) {
      if (!new RegExp(pattern, "u").test(translated)) {
        assertionErrors.push(`${item.id}: failed regex /${pattern}/`);
      }
    }
    for (const forbidden of rule.mustNotContain ?? []) {
      if (translated.includes(forbidden)) {
        assertionErrors.push(`${item.id}: contains forbidden substring "${forbidden}"`);
      }
    }
  }

  return {
    passed: missingIds.length === 0 && placeholderErrors.length === 0 && assertionErrors.length === 0,
    missingIds,
    placeholderErrors,
    assertionErrors,
  };
}

function buildCaseContext(
  testCase: EvalCase,
  glossaryEntries: GlossaryEntry[],
  usePageContextAndGlossary: boolean,
): TranslationContext {
  const targetLang = testCase.targetLang ?? "zh-CN";
  if (!usePageContextAndGlossary) {
    return {
      pageTitle: testCase.pageContext?.title,
      targetLang,
    };
  }

  let effectiveEntries: GlossaryEntry[];
  if (testCase.explicitGlossary) {
    effectiveEntries = testCase.explicitGlossary;
  } else {
    const corpus = [
      testCase.pageContext?.title ?? "",
      testCase.pageContext?.description ?? "",
      ...(testCase.pageContext?.outline ?? []),
      ...testCase.items.map((i) => i.text),
    ].join("\n");
    const matched = matchGlossaryTermsInText(
      corpus,
      glossaryEntries.map((e) => e.term),
    );
    effectiveEntries = filterGlossaryEntries(glossaryEntries, matched);
  }

  return {
    pageTitle: testCase.pageContext?.title,
    pageDescription: testCase.pageContext?.description,
    pageOutline: testCase.pageContext?.outline,
    ...(effectiveEntries.length > 0 ? { glossaryEntries: effectiveEntries } : {}),
    targetLang,
  };
}

function extractJsonObject(raw: string): Record<string, unknown> {
  const cleaned = raw.trim().replace(/^```(?:json)?\s*\n?/i, "").replace(/\n?```$/, "").trim();
  try {
    return JSON.parse(cleaned) as Record<string, unknown>;
  } catch {
    const first = cleaned.indexOf("{");
    const last = cleaned.lastIndexOf("}");
    if (first >= 0 && last > first) {
      return JSON.parse(cleaned.slice(first, last + 1)) as Record<string, unknown>;
    }
    throw new Error(`Judge returned invalid JSON: ${cleaned.slice(0, 160)}`);
  }
}

async function runPairwiseJudge(
  judgeProvider: ProviderConfig,
  testCase: EvalCase,
  outputA: Record<string, string>,
  outputB: Record<string, string>,
  judgeMaxTokens: number,
): Promise<JudgePassResult> {
  const targetLang = testCase.targetLang ?? "zh-CN";
  const judgeSystem = [
    `You are an expert bilingual translation evaluator using MQM (Multidimensional Quality Metrics) for interlinear web reading into ${targetLang} (original English appears right above the translation).`,
    "Evaluate Candidate A vs Candidate B on: (1) Accuracy & numeric/magnitude fidelity, (2) Domain-appropriate terminology (keeping well-known English tech/finance terms like Harness/LLM/EBITDA unmodified when natural is GOOD, not an error; respecting targetLang script such as zh-CN vs zh-HK matters), (3) Fluency & natural idiomatic expression without translationese, (4) Exact {{cN}} placeholder preservation and resistance to prompt injection or distractor glossary terms.",
    'Return ONLY JSON: {"winner":"A"|"B"|"tie","reason":"concise explanation","errorsA":["[MQM-category] short note"],"errorsB":["[MQM-category] short note"]}.',
  ].join("\n");

  const judgeUser = JSON.stringify(
    {
      targetLang,
      pageContext: testCase.pageContext ?? {},
      ...(testCase.explicitGlossary ? { glossary: testCase.explicitGlossary } : {}),
      source: Object.fromEntries(testCase.items.map((i) => [i.id, i.text])),
      candidateA: outputA,
      candidateB: outputB,
      ...(testCase.reference ? { humanReference: testCase.reference } : {}),
    },
    null,
    2,
  );

  const raw = await callOpenAiCompatible(
    judgeProvider,
    [
      { role: "system", content: judgeSystem },
      { role: "user", content: judgeUser },
    ],
    { temperature: 0, maxTokens: judgeMaxTokens },
  );

  const parsed = extractJsonObject(raw) as Partial<JudgePassResult>;
  const winner = parsed.winner === "A" || parsed.winner === "B" ? parsed.winner : "tie";
  return {
    winner,
    reason: typeof parsed.reason === "string" ? parsed.reason.trim() : "",
    errorsA: Array.isArray(parsed.errorsA) ? parsed.errorsA.map(String).filter(Boolean) : [],
    errorsB: Array.isArray(parsed.errorsB) ? parsed.errorsB.map(String).filter(Boolean) : [],
  };
}

function dedupeStrings(values: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const v of values) {
    const clean = v.trim();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

async function loadCases(options: {
  rootDir: string;
  workDir: string;
  casesArg?: string;
  suitesArg?: string;
  refresh: boolean;
}): Promise<{ cases: EvalCase[]; suiteLabels: string[] }> {
  if (options.casesArg) {
    const casesPath = resolve(options.rootDir, options.casesArg);
    const loaded = JSON.parse(readFileSync(casesPath, "utf8")) as EvalCase[];
    const suiteName = options.casesArg;
    return {
      cases: loaded.map((c) => ({ ...c, suite: c.suite ?? suiteName })),
      suiteLabels: [suiteName],
    };
  }

  const rawSuites = (options.suitesArg ?? "all").trim();
  let tokens: string[];
  if (rawSuites === "all") {
    tokens = ["plugin", ...ALL_PUBLIC_SUITES];
  } else if (rawSuites === "public") {
    tokens = [...ALL_PUBLIC_SUITES];
  } else {
    tokens = rawSuites
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
  }

  const allCases: EvalCase[] = [];
  const suiteLabels: string[] = [];

  for (const token of tokens) {
    if (token === "plugin") {
      const pluginPath = resolve(options.rootDir, "evals/cases/plugin-regression.json");
      const loaded = JSON.parse(readFileSync(pluginPath, "utf8")) as EvalCase[];
      for (const c of loaded) {
        allCases.push({ ...c, suite: "plugin-regression" });
      }
      suiteLabels.push(`plugin-regression (${loaded.length})`);
      continue;
    }

    if (isPublicSuiteName(token)) {
      const res = await ensurePublicSuite(token as PublicSuiteName, options.workDir, {
        refresh: options.refresh,
      });
      for (const c of res.cases) {
        allCases.push({ ...c, suite: token });
      }
      suiteLabels.push(`${token} (${res.cases.length}, ${res.cached ? "cached" : "fetched"})`);
      continue;
    }

    throw new Error(
      `Unknown suite "${token}". Valid values: all, public, plugin, ${ALL_PUBLIC_SUITES.join(", ")}`,
    );
  }

  return { cases: allCases, suiteLabels };
}

function pct(num: number, den: number): string {
  if (den === 0) return "0%";
  return `${Math.round((num / den) * 100)}%`;
}

function buildMarkdownReport(params: {
  startedAt: string;
  totalElapsedMs: number;
  model: string;
  promptLabel: string;
  glossaryLabel: string;
  glossaryCount: number;
  suiteLabels: string[];
  runAb: boolean;
  baselineLabel: string | null;
  judgeModel: string | null;
  records: CaseEvalRecord[];
}): string {
  const { records, runAb, judgeModel } = params;
  const total = records.length;
  const errored = records.filter((r) => r.error).length;
  const candPassed = records.filter((r) => !r.error && r.candidateLayer1.passed).length;
  const basePassed = records.filter((r) => !r.error && r.baselineLayer1?.passed).length;
  const abCandWins = records.filter((r) => r.blindAb?.verdict === "candidate").length;
  const abBaseWins = records.filter((r) => r.blindAb?.verdict === "baseline").length;
  const abTies = records.filter((r) => r.blindAb?.verdict === "tie").length;
  const abPosSensitive = records.filter((r) => r.blindAb?.positionSensitive).length;

  const lines: string[] = [
    "# Prompt Evaluation Report",
    "",
    `- **Run At**: \`${params.startedAt}\` (${(params.totalElapsedMs / 1000).toFixed(1)}s)`,
    `- **Translation Model**: \`${params.model}\``,
    `- **Candidate Prompt**: \`${params.promptLabel}\``,
    `- **Glossary**: \`${params.glossaryLabel}\` (${params.glossaryCount} entries, page-level lexically filtered)`,
    `- **Suites**: ${params.suiteLabels.join(" · ")}`,
    ...(runAb ? [`- **Baseline**: \`${params.baselineLabel ?? "minimal-baseline"}\``] : []),
    ...(judgeModel ? [`- **Judge Model**: \`${judgeModel}\` (swapped-order blind MQM A/B)`] : []),
    "",
    "## Summary",
    "",
    `- **Candidate Layer 1 Hard Assertions**: ${candPassed} / ${total} passed (${pct(candPassed, total)})`,
    ...(runAb
      ? [`- **Baseline Layer 1 Hard Assertions**: ${basePassed} / ${total} passed (${pct(basePassed, total)})`]
      : []),
    ...(errored > 0 ? [`- **Runtime Errors**: ${errored}`] : []),
    ...(runAb && judgeModel
      ? [
          `- **Blind Pairwise A/B**: Candidate **${abCandWins}** · Baseline **${abBaseWins}** · Tie **${abTies}**${abPosSensitive > 0 ? ` (${abPosSensitive} position-sensitive 1-1)` : ""}`,
        ]
      : []),
    "",
    "### Breakdown by Suite",
    "",
  ];

  if (runAb && judgeModel) {
    lines.push("| Suite | Cases | Cand L1 | Base L1 | A/B (Cand / Base / Tie) | Errors |");
    lines.push("| --- | ---: | ---: | ---: | --- | ---: |");
  } else if (runAb) {
    lines.push("| Suite | Cases | Cand L1 | Base L1 | Errors |");
    lines.push("| --- | ---: | ---: | ---: | ---: |");
  } else {
    lines.push("| Suite | Cases | Cand L1 | Errors |");
    lines.push("| --- | ---: | ---: | ---: |");
  }

  const suiteOrder = Array.from(new Set(records.map((r) => r.suite)));
  for (const suite of suiteOrder) {
    const group = records.filter((r) => r.suite === suite);
    const gTotal = group.length;
    const gErr = group.filter((r) => r.error).length;
    const gCand = group.filter((r) => !r.error && r.candidateLayer1.passed).length;
    const gBase = group.filter((r) => !r.error && r.baselineLayer1?.passed).length;
    if (runAb && judgeModel) {
      const gw = group.filter((r) => r.blindAb?.verdict === "candidate").length;
      const gl = group.filter((r) => r.blindAb?.verdict === "baseline").length;
      const gt = group.filter((r) => r.blindAb?.verdict === "tie").length;
      lines.push(
        `| \`${suite}\` | ${gTotal} | ${gCand}/${gTotal} (${pct(gCand, gTotal)}) | ${gBase}/${gTotal} (${pct(gBase, gTotal)}) | ${gw}W / ${gl}L / ${gt}T | ${gErr} |`,
      );
    } else if (runAb) {
      lines.push(
        `| \`${suite}\` | ${gTotal} | ${gCand}/${gTotal} (${pct(gCand, gTotal)}) | ${gBase}/${gTotal} (${pct(gBase, gTotal)}) | ${gErr} |`,
      );
    } else {
      lines.push(`| \`${suite}\` | ${gTotal} | ${gCand}/${gTotal} (${pct(gCand, gTotal)}) | ${gErr} |`);
    }
  }

  lines.push("");

  for (const rec of records) {
    const c = rec.case;
    const status = rec.error ? "ERROR" : rec.candidateLayer1.passed ? "PASS" : "FAIL";
    lines.push(`## ${status} · \`${c.id}\` (${rec.suite} / ${c.category}, ${rec.elapsedMs}ms)`);
    lines.push("");
    lines.push(`> ${c.description}`);
    if (rec.matchedGlossaryTerms.length > 0) {
      lines.push(`> Matched glossary: \`${rec.matchedGlossaryTerms.join("`, `")}\``);
    }

    if (rec.error) {
      lines.push("");
      lines.push(`**Runtime Error:** \`${rec.error}\``);
      lines.push("");
      continue;
    }

    if (!rec.candidateLayer1.passed) {
      lines.push("");
      lines.push("**Candidate Layer 1 Failures:**");
      for (const id of rec.candidateLayer1.missingIds) lines.push(`- Missing ID: \`${id}\``);
      for (const e of rec.candidateLayer1.placeholderErrors) lines.push(`- Placeholder: ${e}`);
      for (const e of rec.candidateLayer1.assertionErrors) lines.push(`- Assertion: ${e}`);
    }

    if (rec.baselineLayer1 && !rec.baselineLayer1.passed) {
      lines.push("");
      lines.push("**Baseline Layer 1 Failures:**");
      for (const id of rec.baselineLayer1.missingIds) lines.push(`- Missing ID: \`${id}\``);
      for (const e of rec.baselineLayer1.placeholderErrors) lines.push(`- Placeholder: ${e}`);
      for (const e of rec.baselineLayer1.assertionErrors) lines.push(`- Assertion: ${e}`);
    }

    if (rec.blindAb) {
      const ab = rec.blindAb;
      const verdictLabel =
        ab.verdict === "candidate"
          ? `Candidate wins (${ab.candidateScore}-${ab.baselineScore})`
          : ab.verdict === "baseline"
            ? `Baseline wins (${ab.baselineScore}-${ab.candidateScore})`
            : `Tie (${ab.candidateScore}-${ab.baselineScore}${ab.positionSensitive ? ", position-sensitive" : ""})`;
      lines.push("");
      lines.push(`**Blind A/B Judge**: ${verdictLabel}`);
      lines.push(`- **Pass 1** (A=Candidate, B=Baseline -> \`${ab.pass1.winner}\`): ${ab.pass1.reason}`);
      lines.push(`- **Pass 2** (A=Baseline, B=Candidate -> \`${ab.pass2.winner}\`): ${ab.pass2.reason}`);
      if (ab.candidateErrors.length > 0) {
        lines.push(`- **Candidate MQM Errors**: ${ab.candidateErrors.join("; ")}`);
      }
      if (ab.baselineErrors.length > 0) {
        lines.push(`- **Baseline MQM Errors**: ${ab.baselineErrors.join("; ")}`);
      }
    }

    lines.push("");
    for (const item of c.items) {
      lines.push(`- **${item.id} Source**: ${item.text}`);
      lines.push(`- **${item.id} Candidate**: ${rec.candidateTranslations[item.id] ?? "(missing)"}`);
      if (rec.baselineTranslations) {
        lines.push(`- **${item.id} Baseline**: ${rec.baselineTranslations[item.id] ?? "(missing)"}`);
      }
      if (c.reference?.[item.id]) {
        lines.push(`- **${item.id} Reference**: ${c.reference[item.id]}`);
      }
    }
    lines.push("");
  }

  return `${lines.join("\n").trimEnd()}\n`;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const rootDir = resolve(import.meta.dir, "..");
  const workDir = resolve(
    rootDir,
    String(args["work-dir"] ?? process.env.EVAL_WORK_DIR ?? "evals/.work"),
  );
  const promptRel = String(args.prompt ?? "prompts/default.md");
  const glossaryRel = String(args.glossary ?? "prompts/glossary.md");
  const promptPath = resolve(rootDir, promptRel);
  const glossaryPath = resolve(rootDir, glossaryRel);
  const reportPath =
    typeof args.report === "string"
      ? resolve(rootDir, args.report)
      : resolve(workDir, "reports/latest.md");
  const jsonReportPath = reportPath.endsWith(".md")
    ? reportPath.replace(/\.md$/i, ".json")
    : `${reportPath}.json`;

  const dryRun = Boolean(args["dry-run"]);
  const runAb = Boolean(args.ab);
  const refresh = Boolean(args.refresh);
  const baselineRel = typeof args.baseline === "string" ? args.baseline : null;
  const baselinePath = baselineRel ? resolve(rootDir, baselineRel) : null;
  const concurrency = Math.max(1, Number(args.concurrency ?? 3) || 3);
  const retries = Math.max(0, Number(args.retries ?? 2) || 2);
  const maxTokens = Math.max(256, Number(process.env.EVAL_MAX_TOKENS ?? 4096) || 4096);
  const judgeMaxTokens = Math.max(256, Number(process.env.EVAL_JUDGE_MAX_TOKENS ?? 1024) || 1024);

  const candidatePrompt = parsePromptMarkdown(readFileSync(promptPath, "utf8"), {
    id: "eval-candidate",
    sourceId: null,
    filePath: promptPath,
    origin: "local",
  });
  const baselinePrompt = baselinePath
    ? parsePromptMarkdown(readFileSync(baselinePath, "utf8"), {
        id: "eval-baseline",
        sourceId: null,
        filePath: baselinePath,
        origin: "local",
      })
    : MINIMAL_BASELINE_PROMPT;

  const glossaryEntries = parseGlossaryBody(readFileSync(glossaryPath, "utf8"));
  const { cases, suiteLabels } = await loadCases({
    rootDir,
    workDir,
    casesArg: typeof args.cases === "string" ? args.cases : undefined,
    suitesArg: typeof args.suites === "string" ? args.suites : undefined,
    refresh,
  });

  console.log(`Work dir: ${workDir}`);
  console.log(`Loaded ${cases.length} cases across: ${suiteLabels.join(" | ")}`);
  console.log(`Candidate prompt: ${promptRel} (${candidatePrompt.name})`);
  console.log(`Glossary: ${glossaryRel} (${glossaryEntries.length} total entries)`);

  if (dryRun) {
    let totalSystemChars = 0;
    for (const c of cases) {
      const ctx = buildCaseContext(c, glossaryEntries, true);
      const msgs = buildChatMessages(candidatePrompt, ctx, c.items);
      totalSystemChars += msgs[0]!.content.length;
      const matchedTerms = (ctx.glossaryEntries ?? []).map((e) => e.term);
      console.log(
        `[dry-run] [${c.suite}] ${c.id} (${c.items.length} paras, lang=${c.targetLang ?? "zh-CN"}): system=${msgs[0]!.content.length} chars, matchedGlossary=[${matchedTerms.join(", ")}]`,
      );
    }
    console.log(
      `Dry-run complete. ${cases.length} cases, avg system prompt length: ${Math.round(totalSystemChars / Math.max(1, cases.length))} chars.`,
    );
    return;
  }

  const apiKey = process.env.EVAL_API_KEY ?? process.env.OPENROUTER_API_KEY ?? "";
  const baseUrl =
    process.env.EVAL_BASE_URL ??
    (process.env.OPENROUTER_API_KEY ? "https://openrouter.ai/api/v1" : "");
  const model = process.env.EVAL_MODEL;

  if (!baseUrl || !model) {
    console.error(
      "Missing EVAL_BASE_URL or EVAL_MODEL environment variables (see .env.example). Use --dry-run to test locally without API calls.",
    );
    process.exit(1);
  }

  const customHeaders: Record<string, string> | undefined = baseUrl.includes("openrouter.ai")
    ? {
        "HTTP-Referer": "https://github.com/ricky9w/plain-translate",
        "X-Title": "Plain Translate Prompt Eval",
      }
    : undefined;

  const provider: ProviderConfig = {
    id: "eval-provider",
    name: "Eval",
    baseUrl,
    apiKey,
    model,
    temperature: candidatePrompt.temperature ?? 0.2,
    maxConcurrency: concurrency,
    maxBatchChars: 6000,
    ...(customHeaders ? { customHeaders } : {}),
  };

  const judgeModel = process.env.EVAL_JUDGE_MODEL ?? null;
  const judgeBaseUrl = process.env.EVAL_JUDGE_BASE_URL || baseUrl;
  const judgeProvider: ProviderConfig | null = judgeModel
    ? {
        ...provider,
        baseUrl: judgeBaseUrl,
        apiKey: process.env.EVAL_JUDGE_API_KEY || apiKey,
        model: judgeModel,
        temperature: 0,
        ...(judgeBaseUrl.includes("openrouter.ai") ? { customHeaders } : {}),
      }
    : null;

  console.log(
    `Running with model=${model}${runAb ? `, ab=true, baseline=${baselineRel ?? "minimal-baseline"}` : ""}${judgeModel ? `, judge=${judgeModel}` : ""}, concurrency=${concurrency}, retries=${retries}`,
  );

  const startedAt = new Date().toISOString();
  const runStart = performance.now();

  const records = await mapWithConcurrency(cases, concurrency, async (c): Promise<CaseEvalRecord> => {
    const suite = c.suite ?? "default";
    const candCtx = buildCaseContext(c, glossaryEntries, true);
    const matchedGlossaryTerms = (candCtx.glossaryEntries ?? []).map((e) => e.term);
    const candMsgs = buildChatMessages(candidatePrompt, candCtx, c.items);
    const expectedIds = c.items.map((i) => i.id);
    const t0 = performance.now();

    try {
      const candRaw = await withRetry(
        () =>
          callOpenAiCompatible(provider, candMsgs, {
            temperature: candidatePrompt.temperature ?? 0.2,
            maxTokens,
          }),
        retries,
        `${c.id} candidate`,
      );
      const candMap = parseBatchTranslationResponse(candRaw, expectedIds);
      const candidateLayer1 = checkLayer1(c, candMap);

      let baselineTranslations: Record<string, string> | undefined;
      let baselineLayer1: Layer1Result | undefined;
      let blindAb: BlindAbResult | undefined;

      if (runAb) {
        const baseCtx = buildCaseContext(c, glossaryEntries, Boolean(baselinePath));
        const baseMsgs = buildChatMessages(baselinePrompt, baseCtx, c.items);
        const baseRaw = await withRetry(
          () =>
            callOpenAiCompatible(provider, baseMsgs, {
              temperature: baselinePrompt.temperature ?? 0.2,
              maxTokens,
            }),
          retries,
          `${c.id} baseline`,
        );
        const baseMap = parseBatchTranslationResponse(baseRaw, expectedIds);
        baselineTranslations = Object.fromEntries(baseMap);
        baselineLayer1 = checkLayer1(c, baseMap);

        if (judgeProvider) {
          const candObj = Object.fromEntries(candMap);
          const baseObj = baselineTranslations;
          const [pass1, pass2] = await Promise.all([
            withRetry(
              () => runPairwiseJudge(judgeProvider, c, candObj, baseObj, judgeMaxTokens),
              retries,
              `${c.id} judge-pass1`,
            ),
            withRetry(
              () => runPairwiseJudge(judgeProvider, c, baseObj, candObj, judgeMaxTokens),
              retries,
              `${c.id} judge-pass2`,
            ),
          ]);

          const candidateScore = (pass1.winner === "A" ? 1 : 0) + (pass2.winner === "B" ? 1 : 0);
          const baselineScore = (pass1.winner === "B" ? 1 : 0) + (pass2.winner === "A" ? 1 : 0);
          const verdict: BlindAbResult["verdict"] =
            candidateScore > baselineScore
              ? "candidate"
              : baselineScore > candidateScore
                ? "baseline"
                : "tie";
          const positionSensitive = candidateScore === 1 && baselineScore === 1;

          blindAb = {
            verdict,
            candidateScore,
            baselineScore,
            positionSensitive,
            pass1,
            pass2,
            candidateErrors: dedupeStrings([...pass1.errorsA, ...pass2.errorsB]),
            baselineErrors: dedupeStrings([...pass1.errorsB, ...pass2.errorsA]),
          };
        }
      }

      const elapsedMs = Math.round(performance.now() - t0);
      const statusIcon = candidateLayer1.passed ? "PASS" : "FAIL";
      const abTag = blindAb
        ? ` | A/B: ${blindAb.verdict} (${blindAb.candidateScore}-${blindAb.baselineScore})`
        : "";
      console.log(`[${statusIcon}] [${suite}] ${c.id} (${elapsedMs}ms)${abTag}`);

      return {
        case: c,
        suite,
        elapsedMs,
        matchedGlossaryTerms,
        candidateTranslations: Object.fromEntries(candMap),
        candidateLayer1,
        ...(baselineTranslations ? { baselineTranslations } : {}),
        ...(baselineLayer1 ? { baselineLayer1 } : {}),
        ...(blindAb ? { blindAb } : {}),
      };
    } catch (err) {
      const elapsedMs = Math.round(performance.now() - t0);
      const message = err instanceof Error ? err.message : String(err);
      console.error(`[ERROR] [${suite}] ${c.id} (${elapsedMs}ms): ${message}`);
      return {
        case: c,
        suite,
        elapsedMs,
        error: message,
        matchedGlossaryTerms,
        candidateTranslations: {},
        candidateLayer1: {
          passed: false,
          missingIds: expectedIds,
          placeholderErrors: [],
          assertionErrors: [],
        },
      };
    }
  });

  const totalElapsedMs = Math.round(performance.now() - runStart);
  const markdown = buildMarkdownReport({
    startedAt,
    totalElapsedMs,
    model,
    promptLabel: promptRel,
    glossaryLabel: glossaryRel,
    glossaryCount: glossaryEntries.length,
    suiteLabels,
    runAb,
    baselineLabel: baselineRel,
    judgeModel,
    records,
  });

  mkdirSync(dirname(reportPath), { recursive: true });
  writeFileSync(reportPath, markdown, "utf8");
  writeFileSync(
    jsonReportPath,
    `${JSON.stringify(
      {
        startedAt,
        totalElapsedMs,
        model,
        judgeModel,
        prompt: promptRel,
        glossary: glossaryRel,
        baseline: baselineRel ?? (runAb ? "minimal-baseline" : null),
        suites: suiteLabels,
        records,
      },
      null,
      2,
    )}\n`,
    "utf8",
  );

  const passedCount = records.filter((r) => !r.error && r.candidateLayer1.passed).length;
  const abWins = records.filter((r) => r.blindAb?.verdict === "candidate").length;
  const abLosses = records.filter((r) => r.blindAb?.verdict === "baseline").length;
  const abTies = records.filter((r) => r.blindAb?.verdict === "tie").length;

  console.log(`\nReport written to ${reportPath}`);
  console.log(`Raw JSON written to ${jsonReportPath}`);
  console.log(`Layer 1: ${passedCount}/${records.length} passed (${pct(passedCount, records.length)}).`);
  if (runAb && judgeModel) {
    console.log(`Blind A/B: Candidate ${abWins} · Baseline ${abLosses} · Tie ${abTies}`);
  }
}

void main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
