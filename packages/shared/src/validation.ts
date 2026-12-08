import type {
  PromptItem,
  PromptSourceConfig,
  ProviderConfig,
  SyncPayload,
  TranslationStyle,
} from "./types.js";

const VALID_STYLES = new Set<TranslationStyle>(["muted", "border", "dashed"]);

export function isValidHttpUrl(raw: string): boolean {
  try {
    const u = new URL(raw.trim());
    return u.protocol === "https:" || u.protocol === "http:";
  } catch {
    return false;
  }
}

export function normalizeOrigin(raw: string): string | null {
  try {
    const u = new URL(raw.trim());
    if (u.protocol !== "https:" && u.protocol !== "http:") return null;
    return u.origin;
  } catch {
    return null;
  }
}

export function isLoopbackHostname(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]";
}

export function normalizeSyncOrigin(raw: string): string | null {
  try {
    const u = new URL(raw.trim());
    if (u.protocol === "https:") return u.origin;
    if (u.protocol === "http:" && isLoopbackHostname(u.hostname)) return u.origin;
    return null;
  } catch {
    return null;
  }
}

const GITHUB_NAME_RE = /^[A-Za-z0-9._-]+$/;
const MAX_PROVIDERS = 50;
const MAX_PROMPT_SOURCES = 20;
const MAX_LOCAL_PROMPTS = 100;
const MAX_CUSTOM_HEADERS = 20;
const MAX_PROMPT_BODY_CHARS = 64_000;
const MAX_GLOSSARY_CHARS = 200_000;

function isSafeGithubName(value: string): boolean {
  return value.length > 0 && value.length <= 100 && value !== "." && value !== ".." && GITHUB_NAME_RE.test(value);
}

function isSafeGithubBranch(value: string): boolean {
  return (
    value.length > 0 &&
    value.length <= 200 &&
    !/[\s?#\\]/.test(value) &&
    !value.split("/").some((seg) => seg === "." || seg === "..")
  );
}

function isSafePathPrefix(value: string): boolean {
  if (!value) return true;
  if (value.length > 300 || /[?#\\]/.test(value)) return false;
  return !value.split("/").some((seg) => seg === "." || seg === "..");
}

export function normalizeBaseUrl(raw: string): string {
  return raw.trim().replace(/\/+$/, "");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asNonEmptyString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value.trim() : fallback;
}

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.round(value)));
}

export function sanitizeProviderConfig(input: unknown): ProviderConfig | null {
  if (!isRecord(input)) return null;
  const id = asNonEmptyString(input.id);
  const name = asNonEmptyString(input.name);
  const baseUrl = normalizeBaseUrl(asNonEmptyString(input.baseUrl));
  const model = asNonEmptyString(input.model);
  if (!id || !name || !isValidHttpUrl(baseUrl) || !model) return null;

  const apiKey = typeof input.apiKey === "string" ? input.apiKey.trim() : "";
  const temperature =
    typeof input.temperature === "number" &&
    Number.isFinite(input.temperature) &&
    input.temperature >= 0 &&
    input.temperature <= 2
      ? input.temperature
      : undefined;

  let customHeaders: Record<string, string> | undefined;
  if (isRecord(input.customHeaders)) {
    const entries = Object.entries(input.customHeaders)
      .filter(([k, v]) => k.trim().length > 0 && typeof v === "string")
      .slice(0, MAX_CUSTOM_HEADERS) as Array<[string, string]>;
    if (entries.length > 0) {
      customHeaders = Object.fromEntries(entries.map(([k, v]) => [k.trim(), v.slice(0, 2000)]));
    }
  }

  return {
    id,
    name,
    baseUrl,
    apiKey,
    model,
    ...(temperature !== undefined ? { temperature } : {}),
    maxConcurrency: clampInt(input.maxConcurrency, 1, 10, 3),
    maxBatchChars: clampInt(input.maxBatchChars, 300, 12000, 2000),
    ...(customHeaders ? { customHeaders } : {}),
  };
}

export function sanitizePromptSourceConfig(input: unknown): PromptSourceConfig | null {
  if (!isRecord(input)) return null;
  const id = asNonEmptyString(input.id);
  const name = asNonEmptyString(input.name);
  const owner = asNonEmptyString(input.owner);
  const repo = asNonEmptyString(input.repo);
  const branch = asNonEmptyString(input.branch, "main") || "main";
  const pathPrefix =
    typeof input.pathPrefix === "string"
      ? input.pathPrefix.trim().replace(/^\/+|\/+$/g, "")
      : "prompts";
  if (
    !id ||
    !isSafeGithubName(owner) ||
    !isSafeGithubName(repo) ||
    !isSafeGithubBranch(branch) ||
    !isSafePathPrefix(pathPrefix)
  ) {
    return null;
  }

  const token = typeof input.token === "string" && input.token.trim() ? input.token.trim() : undefined;
  return {
    id,
    name: name || `${owner}/${repo}`,
    owner,
    repo,
    branch,
    pathPrefix,
    ...(token ? { token } : {}),
  };
}

export function sanitizeLocalPrompt(input: unknown): PromptItem | null {
  if (!isRecord(input)) return null;
  const id = asNonEmptyString(input.id);
  const name = asNonEmptyString(input.name);
  const body = typeof input.body === "string" ? input.body.trim() : "";
  if (!id || !name || !body || body.length > MAX_PROMPT_BODY_CHARS) return null;

  const temperature =
    typeof input.temperature === "number" &&
    Number.isFinite(input.temperature) &&
    input.temperature >= 0 &&
    input.temperature <= 2
      ? input.temperature
      : undefined;

  return {
    id,
    sourceId: typeof input.sourceId === "string" ? input.sourceId : null,
    ...(typeof input.filePath === "string" ? { filePath: input.filePath } : {}),
    name,
    ...(typeof input.description === "string" && input.description.trim()
      ? { description: input.description.trim() }
      : {}),
    ...(typeof input.targetLang === "string" && input.targetLang.trim()
      ? { targetLang: input.targetLang.trim() }
      : {}),
    ...(temperature !== undefined ? { temperature } : {}),
    body,
    origin: "local",
    updatedAt: typeof input.updatedAt === "number" && Number.isFinite(input.updatedAt) ? input.updatedAt : Date.now(),
  };
}

export function validateSyncPayload(input: unknown): SyncPayload | null {
  if (!isRecord(input)) return null;
  if (input.schemaVersion !== 1) return null;
  if (!Array.isArray(input.providers) || !Array.isArray(input.promptSources) || !Array.isArray(input.localPrompts)) {
    return null;
  }
  if (
    input.providers.length > MAX_PROVIDERS ||
    input.promptSources.length > MAX_PROMPT_SOURCES ||
    input.localPrompts.length > MAX_LOCAL_PROMPTS
  ) {
    return null;
  }

  const providers: ProviderConfig[] = [];
  for (const p of input.providers) {
    const clean = sanitizeProviderConfig(p);
    if (!clean) return null;
    providers.push(clean);
  }

  const promptSources: PromptSourceConfig[] = [];
  for (const s of input.promptSources) {
    const clean = sanitizePromptSourceConfig(s);
    if (!clean) return null;
    promptSources.push(clean);
  }

  const localPrompts: PromptItem[] = [];
  for (const lp of input.localPrompts) {
    const clean = sanitizeLocalPrompt(lp);
    if (!clean) return null;
    localPrompts.push(clean);
  }

  if (typeof input.localGlossary === "string" && input.localGlossary.length > MAX_GLOSSARY_CHARS) {
    return null;
  }
  const localGlossary =
    typeof input.localGlossary === "string" ? input.localGlossary.replace(/\r\n/g, "\n") : null;

  const activeProviderId =
    typeof input.activeProviderId === "string" && input.activeProviderId.trim()
      ? input.activeProviderId.trim()
      : null;
  const activePromptId = asNonEmptyString(input.activePromptId, "builtin-bilingual") || "builtin-bilingual";
  const targetLang = asNonEmptyString(input.targetLang, "zh-CN") || "zh-CN";
  const translationStyle =
    typeof input.translationStyle === "string" && VALID_STYLES.has(input.translationStyle as TranslationStyle)
      ? (input.translationStyle as TranslationStyle)
      : "muted";

  return {
    schemaVersion: 1,
    providers,
    promptSources,
    localPrompts,
    localGlossary,
    activeProviderId,
    activePromptId,
    targetLang,
    translationStyle,
  };
}
