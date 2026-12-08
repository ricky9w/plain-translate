import { browser } from "wxt/browser";
import {
  areDraftStatesEqual,
  createEmptyDraftState,
  isEmptyDraftState,
  parseUiSessionDraftState,
  type UiSessionDraftState,
} from "../core/ui/draft-machine.js";

export const SESSION_DRAFT_KEY = "pt_ui_drafts";

export interface SessionStorageAreaLike {
  get: (key: string) => Promise<Record<string, unknown>>;
  set: (items: Record<string, unknown>) => Promise<void>;
  remove: (key: string) => Promise<void>;
}

function getDefaultSessionStorageArea(): SessionStorageAreaLike | undefined {
  try {
    return (browser.storage as unknown as { session?: SessionStorageAreaLike }).session;
  } catch {
    return undefined;
  }
}

export async function loadSessionDrafts(
  now = Date.now(),
  storageArea: SessionStorageAreaLike | null | undefined = undefined,
): Promise<UiSessionDraftState> {
  const area = storageArea === undefined ? getDefaultSessionStorageArea() : storageArea;
  if (!area) return createEmptyDraftState();

  try {
    const res = await area.get(SESSION_DRAFT_KEY);
    const raw = res?.[SESSION_DRAFT_KEY];
    if (raw === undefined) {
      return createEmptyDraftState();
    }
    const parsed = parseUiSessionDraftState(raw, now);
    if (!areDraftStatesEqual(parsed, raw as UiSessionDraftState)) {
      await saveSessionDrafts(parsed, area);
    }
    return parsed;
  } catch {
    return createEmptyDraftState();
  }
}

export async function saveSessionDrafts(
  state: UiSessionDraftState,
  storageArea: SessionStorageAreaLike | null | undefined = undefined,
): Promise<void> {
  const area = storageArea === undefined ? getDefaultSessionStorageArea() : storageArea;
  if (!area) return;

  try {
    if (isEmptyDraftState(state)) {
      await area.remove(SESSION_DRAFT_KEY);
    } else {
      await area.set({ [SESSION_DRAFT_KEY]: state });
    }
  } catch {
    // Ignore storage session failure in unsupported contexts
  }
}
