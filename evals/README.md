# Prompt Evaluation Harness

Lightweight, repository-native prompt evaluation scaffold for **Plain Translate**. It invokes the exact production prompt pipeline (`renderSystemPrompt`, `parseGlossaryBody`, `matchGlossaryTermsInText`, `buildChatMessages`, `parseBatchTranslationResponse`) so evaluation results match extension runtime behavior 1:1.

No third-party benchmark data is committed to this repository. External benchmarks are fetched at runtime into a gitignored working directory (`evals/.work/` by default).

## Architecture

1. **Plugin Regression Suite (`evals/cases/plugin-regression.json`)** — 12 curated cases checked into the repo covering plugin-specific requirements:
   - `{{c0}}` / `{{c1}}` inline code placeholder fidelity
   - `<page_context>` disambiguation & prompt-injection resistance
   - Cross-domain polysemy (`margin`, `yield`, `alpha`, `spread`, `token`, `leverage`) across Tech, Finance, and Tech×Finance hybrid articles
   - Financial magnitude & shorthand accuracy (`billion` vs `million`, `bps`, `YoY`, `EV/EBITDA`)
   - Keep-untranslated English terms (`Harness`, `Agent`, `LLM`, `EBITDA`)
   - 10-paragraph JSON batch protocol integrity & distractor glossary resistance
2. **Public Benchmarks (Fetched at Runtime into `evals/.work/datasets/`)**:
   - `wmt24pp`: `google/wmt24pp` (`en-zh_CN`, coherent multi-paragraph `news` + `social` documents, excluding `is_bad_source`)
   - `wmt25-terminology`: `wmt-conference/wmt25-terminology` (`2023.enzh.proper.jsonl`, financial terminology proper + distractor modes)
   - `wmt25-general-mt`: `wmt-conference/wmt25-general-mt` (`en->zh_CN`, document-level multi-paragraph `news` + `social` articles with human references)

## Three-Layer Scoring

- **Layer 1 (Deterministic Hard Assertions, 0 cost)**: JSON validity, 100% ID coverage, exact `{{cN}}` preservation, regex `mustContain` / `mustContainRegex` / `mustNotContain` guards (magnitudes, terms, anti-injection, distractor resistance).
- **Layer 2 (LLM-as-a-Judge, optional)**: MQM error spans (`Accuracy`, `Terminology`, `Fluency`) + **swapped-order blind Pairwise A/B** (`candidate` vs `baseline`, eliminating position bias).
- **Layer 3 (Human Diff)**: Writes both Markdown (`evals/.work/reports/latest.md`) and structured JSON (`evals/.work/reports/latest.json`) with per-suite breakdowns, both judge passes, MQM error spans, and source/candidate/baseline/reference diffs.

## Work Directory

All fetched datasets and generated reports live under `evals/.work/` (gitignored; override via `--work-dir` or `EVAL_WORK_DIR`):

```text
evals/.work/
├── datasets/
│   ├── public-wmt24pp.json
│   ├── public-wmt25-terminology.json
│   └── public-wmt25-general-mt.json
└── reports/
    ├── latest.md
    └── latest.json
```

## Quick Start

1. Copy `.env.example` to `.env` (gitignored) and fill in your API key and models:

```bash
cp .env.example .env
```

Example `.env` for OpenRouter:

```dotenv
EVAL_BASE_URL=https://openrouter.ai/api/v1
EVAL_API_KEY=sk-or-v1-...
EVAL_MODEL=anthropic/claude-haiku-5.5
EVAL_JUDGE_MODEL=anthropic/claude-opus-5.5
```

2. Run dry-run locally (no API key needed; fetches public benchmarks into `evals/.work/datasets/` and verifies XML prompt assembly + glossary matching):

```bash
bun run eval -- --dry-run
```

3. Run full evaluation with blind A/B + MQM Judge across plugin regression + all public benchmarks:

```bash
bun run eval -- --ab
```

## Useful Flags

```bash
# Run only the local plugin regression suite (no network dataset fetch)
bun run eval -- --suites plugin --ab

# Run specific suites and refresh cached public datasets
bun run eval -- --suites plugin,wmt24pp --refresh --ab

# Compare a new prompt file against an archived baseline prompt
bun run eval -- --ab --prompt prompts/default.md --baseline evals/.work/prev-default.md

# Pre-fetch / refresh external datasets without running evaluation
bun run eval:fetch-public -- --refresh

# Tune parallelism and retries
bun run eval -- --ab --concurrency 3 --retries 2
```
