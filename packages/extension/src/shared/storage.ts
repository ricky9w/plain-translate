import {
  createDefaultSyncPayload,
  validateSyncPayload,
  type GlossaryDocument,
  type PromptItem,
  type SyncPayload,
  type TouchGestureMode,
} from "@plain-translate/shared";
import { browser } from "wxt/browser";
import { BUILTIN_GLOSSARY, BUILTIN_PROMPT, BUILTIN_PROMPTS } from "../core/prompts/builtins.js";
import { TOUCH_GESTURE_STORAGE_KEY, normalizeTouchGestureMode } from "../core/touch/gesture.js";

export { normalizeTouchGestureMode };

export interface SyncMeta {
  workerUrl: string;
  deviceId: string | null;
  deviceName: string;
  deviceToken: string | null;
  revision: number;
  lastSyncAt: number | null;
  lastError: string | null;
}

export interface PendingPairState {
  workerUrl: string;
  pairId: string;
  userCode: string;
  verifyUrl: string;
  expiresAt: number;
}

export type ThemeMode = "system" | "light" | "dark";

export const STORAGE_KEYS = {
  config: "pt_config",
  remotePrompts: "pt_remote_prompts",
  remotePromptsFetchedAt: "pt_remote_prompts_fetched_at",
  remoteGlossary: "pt_remote_glossary",
  syncMeta: "pt_sync_meta",
  pendingPair: "pt_pending_pair",
  themeMode: "pt_theme_mode",
  touchGestureMode: TOUCH_GESTURE_STORAGE_KEY,
} as const;

export const DEFAULT_SYNC_META: SyncMeta = {
  workerUrl: "",
  deviceId: null,
  deviceName: "",
  deviceToken: null,
  revision: 0,
  lastSyncAt: null,
  lastError: null,
};

export async function getConfig(): Promise<SyncPayload> {
  const res = await browser.storage.local.get(STORAGE_KEYS.config);
  const validated = validateSyncPayload(res[STORAGE_KEYS.config]);
  return validated ?? createDefaultSyncPayload();
}

export async function setConfig(config: SyncPayload): Promise<void> {
  await browser.storage.local.set({ [STORAGE_KEYS.config]: config });
}

export async function getRemotePrompts(): Promise<{ prompts: PromptItem[]; fetchedAt: number | null }> {
  const res = await browser.storage.local.get([
    STORAGE_KEYS.remotePrompts,
    STORAGE_KEYS.remotePromptsFetchedAt,
  ]);
  const raw = res[STORAGE_KEYS.remotePrompts];
  const prompts = Array.isArray(raw) ? (raw as PromptItem[]) : [];
  const fetchedAt =
    typeof res[STORAGE_KEYS.remotePromptsFetchedAt] === "number"
      ? (res[STORAGE_KEYS.remotePromptsFetchedAt] as number)
      : null;
  return { prompts, fetchedAt };
}

export async function setRemotePrompts(prompts: PromptItem[], fetchedAt: number): Promise<void> {
  await browser.storage.local.set({
    [STORAGE_KEYS.remotePrompts]: prompts,
    [STORAGE_KEYS.remotePromptsFetchedAt]: fetchedAt,
  });
}

export async function getRemoteGlossary(): Promise<GlossaryDocument | null> {
  const res = await browser.storage.local.get(STORAGE_KEYS.remoteGlossary);
  const raw = res[STORAGE_KEYS.remoteGlossary] as Partial<GlossaryDocument> | undefined;
  if (!raw || typeof raw !== "object" || typeof raw.raw !== "string") {
    return null;
  }
  return {
    id: typeof raw.id === "string" && raw.id ? raw.id : "remote-glossary",
    sourceId: typeof raw.sourceId === "string" ? raw.sourceId : null,
    ...(typeof raw.filePath === "string" ? { filePath: raw.filePath } : {}),
    name: typeof raw.name === "string" && raw.name ? raw.name : "仓库术语表",
    ...(typeof raw.description === "string" ? { description: raw.description } : {}),
    raw: raw.raw,
    origin: "remote",
    updatedAt: typeof raw.updatedAt === "number" ? raw.updatedAt : Date.now(),
  };
}

export async function setRemoteGlossary(glossary: GlossaryDocument | null): Promise<void> {
  if (!glossary) {
    await browser.storage.local.remove(STORAGE_KEYS.remoteGlossary);
  } else {
    await browser.storage.local.set({ [STORAGE_KEYS.remoteGlossary]: glossary });
  }
}

export async function getSyncMeta(): Promise<SyncMeta> {
  const res = await browser.storage.local.get(STORAGE_KEYS.syncMeta);
  const raw = res[STORAGE_KEYS.syncMeta] as Partial<SyncMeta> | undefined;
  return {
    ...DEFAULT_SYNC_META,
    ...(raw ?? {}),
  };
}

export async function setSyncMeta(meta: SyncMeta): Promise<void> {
  await browser.storage.local.set({ [STORAGE_KEYS.syncMeta]: meta });
}

export async function getPendingPair(): Promise<PendingPairState | null> {
  const res = await browser.storage.local.get(STORAGE_KEYS.pendingPair);
  const raw = res[STORAGE_KEYS.pendingPair] as PendingPairState | undefined;
  if (!raw || !raw.pairId || raw.expiresAt <= Date.now()) {
    return null;
  }
  return raw;
}

export async function setPendingPair(state: PendingPairState | null): Promise<void> {
  if (!state) {
    await browser.storage.local.remove(STORAGE_KEYS.pendingPair);
  } else {
    await browser.storage.local.set({ [STORAGE_KEYS.pendingPair]: state });
  }
}

export async function getThemeMode(): Promise<ThemeMode> {
  const res = await browser.storage.local.get(STORAGE_KEYS.themeMode);
  const v = res[STORAGE_KEYS.themeMode];
  if (v === "light" || v === "dark") return v;
  return "system";
}

export async function setThemeModeStorage(mode: ThemeMode): Promise<void> {
  await browser.storage.local.set({ [STORAGE_KEYS.themeMode]: mode });
}

export async function getTouchGestureMode(): Promise<TouchGestureMode> {
  const res = await browser.storage.local.get(STORAGE_KEYS.touchGestureMode);
  return normalizeTouchGestureMode(res[STORAGE_KEYS.touchGestureMode]);
}

export async function setTouchGestureModeStorage(mode: TouchGestureMode): Promise<void> {
  await browser.storage.local.set({ [STORAGE_KEYS.touchGestureMode]: mode });
}

export function resolveAllPrompts(config: SyncPayload, remotePrompts: PromptItem[]): PromptItem[] {
  return [...BUILTIN_PROMPTS, ...remotePrompts, ...config.localPrompts];
}

export function resolveActivePrompt(config: SyncPayload, remotePrompts: PromptItem[]): PromptItem {
  const all = resolveAllPrompts(config, remotePrompts);
  return all.find((p) => p.id === config.activePromptId) ?? BUILTIN_PROMPT;
}

export function resolveBaseGlossary(remoteGlossary: GlossaryDocument | null): GlossaryDocument {
  return remoteGlossary ?? BUILTIN_GLOSSARY;
}

export function resolveActiveGlossary(
  config: SyncPayload,
  remoteGlossary: GlossaryDocument | null,
): GlossaryDocument {
  if (typeof config.localGlossary === "string") {
    return {
      id: "local-glossary",
      sourceId: null,
      name: "本地术语表",
      raw: config.localGlossary,
      origin: "local",
      updatedAt: Date.now(),
    };
  }
  return resolveBaseGlossary(remoteGlossary);
}
