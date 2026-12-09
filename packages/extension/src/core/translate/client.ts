import type { ProviderConfig } from "@plain-translate/shared";
import type { ChatMessage } from "./batcher.js";

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

const MAX_NO_JSON_FORMAT_CACHE = 64;
const noJsonFormatEndpoints = new Set<string>();

function rememberNoJsonFormat(endpointKey: string): void {
  if (noJsonFormatEndpoints.has(endpointKey)) return;
  if (noJsonFormatEndpoints.size >= MAX_NO_JSON_FORMAT_CACHE) {
    const oldest = noJsonFormatEndpoints.values().next().value;
    if (oldest !== undefined) noJsonFormatEndpoints.delete(oldest);
  }
  noJsonFormatEndpoints.add(endpointKey);
}

export function resolveChatCompletionsUrl(baseUrl: string): string {
  const clean = baseUrl.trim().replace(/\/+$/, "");
  if (clean.endsWith("/chat/completions")) return clean;
  if (/\/v\d+$/.test(clean)) return `${clean}/chat/completions`;
  return `${clean}/v1/chat/completions`;
}

function sanitizeApiKey(raw: string): string {
  return raw
    .replace(/[\u200B-\u200D\uFEFF]/g, "")
    .trim()
    .replace(/^Bearer\s+/i, "")
    .trim();
}

const DEFAULT_LLM_TIMEOUT_MS = 60_000;
const TEST_CONNECTION_TIMEOUT_MS = 20_000;

function createTimeoutController(
  parentSignal: AbortSignal | undefined,
  timeoutMs: number,
): { signal: AbortSignal; cleanup: () => void; didTimeout: () => boolean } {
  const controller = new AbortController();
  let timedOut = false;

  const onParentAbort = () => {
    controller.abort(parentSignal?.reason);
  };
  if (parentSignal) {
    if (parentSignal.aborted) {
      controller.abort(parentSignal.reason);
    } else {
      parentSignal.addEventListener("abort", onParentAbort, { once: true });
    }
  }

  const timer =
    timeoutMs > 0
      ? setTimeout(() => {
          timedOut = true;
          controller.abort(new DOMException("The operation timed out", "TimeoutError"));
        }, timeoutMs)
      : null;

  return {
    signal: controller.signal,
    didTimeout: () => timedOut,
    cleanup: () => {
      if (timer !== null) clearTimeout(timer);
      parentSignal?.removeEventListener("abort", onParentAbort);
    },
  };
}

function buildHeaders(provider: ProviderConfig): Record<string, string> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  const key = sanitizeApiKey(provider.apiKey);
  if (provider.customHeaders) {
    for (const [k, v] of Object.entries(provider.customHeaders)) {
      if (key && k.toLowerCase() === "authorization") continue;
      headers[k] = v;
    }
  }
  if (key) {
    headers.Authorization = `Bearer ${key}`;
  }
  return headers;
}

interface ChatCompletionResponse {
  choices?: Array<{
    finish_reason?: string | null;
    message?: {
      content?: string | Array<{ type?: string; text?: string }>;
    };
  }>;
  error?: string | { message?: string };
  message?: string;
  detail?: string | Array<{ msg?: string }>;
}

const HTML_BODY_RE = /^\s*<(?:!doctype|html|head|body|title)\b/i;
const HTML_TITLE_RE = /<title[^>]*>([\s\S]*?)<\/title>/i;

function extractHttpErrorDetail(status: number, rawBody: string): string {
  const trimmed = rawBody.trim();
  if (!trimmed) return "";

  let detail = "";
  try {
    const parsed = JSON.parse(trimmed) as ChatCompletionResponse;
    if (parsed && typeof parsed === "object") {
      if (typeof parsed.error === "string" && parsed.error.trim()) {
        detail = parsed.error;
      } else if (
        parsed.error &&
        typeof parsed.error === "object" &&
        typeof parsed.error.message === "string" &&
        parsed.error.message.trim()
      ) {
        detail = parsed.error.message;
      } else if (typeof parsed.message === "string" && parsed.message.trim()) {
        detail = parsed.message;
      } else if (typeof parsed.detail === "string" && parsed.detail.trim()) {
        detail = parsed.detail;
      } else if (Array.isArray(parsed.detail) && typeof parsed.detail[0]?.msg === "string") {
        detail = parsed.detail[0].msg;
      }
    }
  } catch {
    // Non-JSON error body
  }

  if (!detail) {
    if (HTML_BODY_RE.test(trimmed)) {
      const titleMatch = HTML_TITLE_RE.exec(trimmed);
      if (titleMatch?.[1]) {
        const cleanedTitle = titleMatch[1].replace(/\s+/g, " ").trim();
        // Avoid duplicating status code like "HTTP 502: 502 Bad Gateway"
        detail = cleanedTitle.replace(new RegExp(`^${status}\\s*[-:|]?\\s*`), "").trim();
      }
    } else {
      detail = trimmed;
    }
  }

  return detail.replace(/\s+/g, " ").trim().slice(0, 300);
}

function extractMessageContent(data: ChatCompletionResponse): string {
  const raw = data.choices?.[0]?.message?.content;
  if (typeof raw === "string") return raw;
  if (Array.isArray(raw)) {
    return raw
      .map((part) => (typeof part?.text === "string" ? part.text : ""))
      .join("")
      .trim();
  }
  return "";
}

export async function callOpenAiCompatible(
  provider: ProviderConfig,
  messages: ChatMessage[],
  options?: {
    temperature?: number;
    maxTokens?: number;
    signal?: AbortSignal;
    timeoutMs?: number;
    fetchImpl?: FetchLike;
    responseFormatJson?: boolean;
  },
): Promise<string> {
  const url = resolveChatCompletionsUrl(provider.baseUrl);
  const defaultFetch: FetchLike = (input, init) => globalThis.fetch(input, init);
  const fetchImpl =
    !options?.fetchImpl || options.fetchImpl === globalThis.fetch
      ? defaultFetch
      : options.fetchImpl;
  const endpointKey = `${url}\0${provider.model}`;
  const headers = buildHeaders(provider);
  const timeoutMs = options?.timeoutMs ?? DEFAULT_LLM_TIMEOUT_MS;

  const body: Record<string, unknown> = {
    model: provider.model,
    messages,
    temperature: options?.temperature ?? provider.temperature ?? 0.2,
  };
  if (typeof options?.maxTokens === "number" && options.maxTokens > 0) {
    body.max_tokens = options.maxTokens;
  }
  if (options?.responseFormatJson !== false && !noJsonFormatEndpoints.has(endpointKey)) {
    body.response_format = { type: "json_object" };
  }

  const doFetch = async (): Promise<Response> => {
    const t = createTimeoutController(options?.signal, timeoutMs);
    try {
      return await fetchImpl(url, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal: t.signal,
      });
    } catch (err) {
      if (t.didTimeout()) {
        throw new Error("请求超时");
      }
      throw err;
    } finally {
      t.cleanup();
    }
  };

  let res = await doFetch();

  // Some OpenAI-compatible gateways reject response_format: { type: "json_object" }
  if (!res.ok && (res.status === 400 || res.status === 422) && body.response_format) {
    delete body.response_format;
    res = await doFetch();
    if (res.ok) {
      rememberNoJsonFormat(endpointKey);
    }
  }

  if (!res.ok) {
    const errBody = await res.text().catch(() => "");
    const detail = extractHttpErrorDetail(res.status, errBody);
    throw new Error(`HTTP ${res.status}${detail ? `: ${detail}` : ""}`);
  }

  let data: ChatCompletionResponse;
  try {
    data = (await res.json()) as ChatCompletionResponse;
  } catch {
    throw new Error("接口返回非 JSON 内容");
  }
  const content = extractMessageContent(data);
  if (!content) {
    const finishReason = data.choices?.[0]?.finish_reason;
    if (finishReason === "content_filter") {
      throw new Error("内容被安全策略过滤");
    }
    if (finishReason === "length") {
      throw new Error("输出超出长度限制");
    }
    throw new Error("模型返回内容为空");
  }
  return content;
}

export async function testProviderConnection(
  provider: ProviderConfig,
  fetchImpl?: FetchLike,
): Promise<{ ok: true; latencyMs: number; model: string } | { ok: false; error: string }> {
  const start = Date.now();
  try {
    const content = await callOpenAiCompatible(
      provider,
      [
        { role: "system", content: "Reply with valid JSON: {\"ok\":true}" },
        { role: "user", content: "ping" },
      ],
      { temperature: 0, timeoutMs: TEST_CONNECTION_TIMEOUT_MS, fetchImpl },
    );
    if (!content.trim()) {
      return { ok: false, error: "Empty response" };
    }
    return {
      ok: true,
      latencyMs: Date.now() - start,
      model: provider.model,
    };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
