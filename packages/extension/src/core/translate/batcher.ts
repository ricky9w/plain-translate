import type {
  PromptItem,
  TranslateBatchItem,
  TranslationContext,
} from "@plain-translate/shared";
import { renderSystemPrompt } from "../prompts/parser.js";

export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export function packBatches(
  items: TranslateBatchItem[],
  maxBatchChars = 2000,
  maxItems = 15,
): TranslateBatchItem[][] {
  const batches: TranslateBatchItem[][] = [];
  let current: TranslateBatchItem[] = [];
  let currentChars = 0;

  for (const item of items) {
    const len = item.text.length;
    if (
      current.length > 0 &&
      (current.length >= maxItems || currentChars + len > maxBatchChars)
    ) {
      batches.push(current);
      current = [];
      currentChars = 0;
    }
    current.push(item);
    currentChars += len;
  }

  if (current.length > 0) {
    batches.push(current);
  }
  return batches;
}

export function buildChatMessages(
  prompt: PromptItem,
  ctx: TranslationContext,
  batch: TranslateBatchItem[],
): ChatMessage[] {
  const system = renderSystemPrompt(prompt, ctx);
  const inputMap: Record<string, string> = {};
  for (const item of batch) {
    inputMap[item.id] = item.text;
  }
  const user = JSON.stringify({ paragraphs: inputMap });
  return [
    { role: "system", content: system },
    { role: "user", content: user },
  ];
}

function stripCodeFences(raw: string): string {
  const trimmed = raw.trim();
  const fenceMatch = /^```(?:json)?\s*\n?([\s\S]*?)\n?```$/i.exec(trimmed);
  return fenceMatch?.[1] ? fenceMatch[1].trim() : trimmed;
}

function tryExtractJsonObject(raw: string): Record<string, unknown> | null {
  const cleaned = stripCodeFences(raw);
  try {
    const parsed = JSON.parse(cleaned) as unknown;
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Fallback: locate first `{` and last `}`
  }

  const first = cleaned.indexOf("{");
  const last = cleaned.lastIndexOf("}");
  if (first >= 0 && last > first) {
    try {
      const parsed = JSON.parse(cleaned.slice(first, last + 1)) as unknown;
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return null;
    }
  }
  return null;
}

export function parseBatchTranslationResponse(
  rawContent: string,
  expectedIds: string[],
): Map<string, string> {
  const result = new Map<string, string>();
  const expectedSet = new Set(expectedIds);
  const obj = tryExtractJsonObject(rawContent);

  if (obj) {
    const candidate =
      typeof obj.translations === "object" &&
      obj.translations !== null &&
      !Array.isArray(obj.translations)
        ? (obj.translations as Record<string, unknown>)
        : obj;

    for (const [k, v] of Object.entries(candidate)) {
      if (expectedSet.has(k) && typeof v === "string" && v.trim().length > 0) {
        result.set(k, v.trim());
      }
    }
    if (result.size > 0) return result;
  }

  // Fallback for single-item responses where a model ignored JSON instructions
  if (!obj && expectedIds.length === 1 && rawContent.trim().length > 0) {
    result.set(expectedIds[0]!, stripCodeFences(rawContent).trim());
    return result;
  }

  // Fallback for numbered `[id] text` lines
  const lines = rawContent.split(/\n+/);
  for (const line of lines) {
    const m = /^\[([^\]]+)\]\s*(.+)$/.exec(line.trim());
    if (m?.[1] && m[2] && expectedSet.has(m[1])) {
      result.set(m[1], m[2].trim());
    }
  }

  return result;
}
