import type { SyncPayload } from "@plain-translate/shared";

export const DRAFT_SCHEMA_VERSION = 1 as const;
export const DRAFT_TTL_MS = 30 * 60 * 1000;
const PAIR_SESSION_TTL_MS = 5 * 60 * 1000;

export type UiTabId = "translate" | "models" | "prompts" | "sync";

export interface ModelDraftFields {
  name: string;
  baseUrl: string;
  apiKey: string;
  model: string;
  temperature: string;
  maxConcurrency: string;
  maxBatchChars: string;
}

export interface ModelDraft extends ModelDraftFields {
  mode: "create" | "edit";
  id: string;
  showAdvanced: boolean;
  baseline: ModelDraftFields;
  updatedAt: number;
}

export interface PromptSourceDraftFields {
  name: string;
  owner: string;
  repo: string;
  branch: string;
  pathPrefix: string;
  token: string;
}

export interface PromptSourceDraft extends PromptSourceDraftFields {
  kind: "source";
  mode: "create" | "edit";
  id: string;
  baseline: PromptSourceDraftFields;
  updatedAt: number;
}

export interface LocalPromptDraftFields {
  name: string;
  description: string;
  body: string;
}

export interface LocalPromptDraft extends LocalPromptDraftFields {
  kind: "localPrompt";
  mode: "create" | "edit";
  id: string;
  baseline: LocalPromptDraftFields;
  updatedAt: number;
}

export type PromptsTabDraft = PromptSourceDraft | LocalPromptDraft;

export interface SyncConnectDraftFields {
  workerUrl: string;
  deviceName: string;
}

export interface SyncConnectDraft extends SyncConnectDraftFields {
  baseline: SyncConnectDraftFields;
  updatedAt: number;
}

export interface UiSessionDraftState {
  schemaVersion: 1;
  models: ModelDraft | null;
  prompts: PromptsTabDraft | null;
  sync: SyncConnectDraft | null;
}

export type DraftEvent =
  | { type: "UPSERT_MODEL"; draft: Omit<ModelDraft, "updatedAt">; now: number }
  | { type: "CLEAR_MODEL" }
  | { type: "UPSERT_PROMPTS"; draft: Omit<PromptSourceDraft, "updatedAt"> | Omit<LocalPromptDraft, "updatedAt">; now: number }
  | { type: "CLEAR_PROMPTS" }
  | { type: "UPSERT_SYNC"; draft: Omit<SyncConnectDraft, "updatedAt">; now: number }
  | { type: "CLEAR_SYNC" }
  | {
      type: "RECONCILE";
      now: number;
      config: SyncPayload;
      isConnected: boolean;
      hasPendingPair: boolean;
    };

export function createEmptyDraftState(): UiSessionDraftState {
  return {
    schemaVersion: DRAFT_SCHEMA_VERSION,
    models: null,
    prompts: null,
    sync: null,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isString(value: unknown): value is string {
  return typeof value === "string";
}

function isExpired(updatedAt: number, now: number): boolean {
  return !Number.isFinite(updatedAt) || now - updatedAt > DRAFT_TTL_MS;
}

export function isModelDraftDirty(d: Omit<ModelDraft, "updatedAt"> | ModelDraft): boolean {
  const b = d.baseline;
  return (
    d.name !== b.name ||
    d.baseUrl !== b.baseUrl ||
    d.apiKey !== b.apiKey ||
    d.model !== b.model ||
    d.temperature !== b.temperature ||
    d.maxConcurrency !== b.maxConcurrency ||
    d.maxBatchChars !== b.maxBatchChars
  );
}

export function isPromptsDraftDirty(
  d: Omit<PromptSourceDraft, "updatedAt"> | Omit<LocalPromptDraft, "updatedAt"> | PromptsTabDraft,
): boolean {
  if (d.kind === "source") {
    const b = d.baseline;
    return (
      d.name !== b.name ||
      d.owner !== b.owner ||
      d.repo !== b.repo ||
      d.branch !== b.branch ||
      d.pathPrefix !== b.pathPrefix ||
      d.token !== b.token
    );
  }
  const b = d.baseline;
  return d.name !== b.name || d.description !== b.description || d.body !== b.body;
}

export function isSyncDraftDirty(d: Omit<SyncConnectDraft, "updatedAt"> | SyncConnectDraft): boolean {
  const b = d.baseline;
  const changed = d.workerUrl !== b.workerUrl || d.deviceName !== b.deviceName;
  if (!changed) return false;
  if (b.workerUrl === "" && b.deviceName === "") {
    return d.workerUrl.trim().length > 0 || d.deviceName.trim().length > 0;
  }
  return true;
}

function parseModelDraft(raw: unknown, now: number): ModelDraft | null {
  if (!isRecord(raw)) return null;
  if (raw.mode !== "create" && raw.mode !== "edit") return null;
  if (!isString(raw.id) || !raw.id) return null;
  if (typeof raw.updatedAt !== "number" || isExpired(raw.updatedAt, now)) return null;
  if (!isRecord(raw.baseline)) return null;

  const fields = ["name", "baseUrl", "apiKey", "model", "temperature", "maxConcurrency", "maxBatchChars"] as const;
  for (const k of fields) {
    if (!isString(raw[k]) || !isString(raw.baseline[k])) return null;
  }

  const parsed: ModelDraft = {
    mode: raw.mode,
    id: raw.id,
    name: raw.name as string,
    baseUrl: raw.baseUrl as string,
    apiKey: raw.apiKey as string,
    model: raw.model as string,
    temperature: raw.temperature as string,
    maxConcurrency: raw.maxConcurrency as string,
    maxBatchChars: raw.maxBatchChars as string,
    showAdvanced: Boolean(raw.showAdvanced),
    baseline: {
      name: raw.baseline.name as string,
      baseUrl: raw.baseline.baseUrl as string,
      apiKey: raw.baseline.apiKey as string,
      model: raw.baseline.model as string,
      temperature: raw.baseline.temperature as string,
      maxConcurrency: raw.baseline.maxConcurrency as string,
      maxBatchChars: raw.baseline.maxBatchChars as string,
    },
    updatedAt: raw.updatedAt,
  };

  return isModelDraftDirty(parsed) ? parsed : null;
}

function parsePromptsDraft(raw: unknown, now: number): PromptsTabDraft | null {
  if (!isRecord(raw)) return null;
  if (raw.mode !== "create" && raw.mode !== "edit") return null;
  if (!isString(raw.id) || !raw.id) return null;
  if (typeof raw.updatedAt !== "number" || isExpired(raw.updatedAt, now)) return null;
  if (!isRecord(raw.baseline)) return null;

  if (raw.kind === "source") {
    const fields = ["name", "owner", "repo", "branch", "pathPrefix", "token"] as const;
    for (const k of fields) {
      if (!isString(raw[k]) || !isString(raw.baseline[k])) return null;
    }
    const parsed: PromptSourceDraft = {
      kind: "source",
      mode: raw.mode,
      id: raw.id,
      name: raw.name as string,
      owner: raw.owner as string,
      repo: raw.repo as string,
      branch: raw.branch as string,
      pathPrefix: raw.pathPrefix as string,
      token: raw.token as string,
      baseline: {
        name: raw.baseline.name as string,
        owner: raw.baseline.owner as string,
        repo: raw.baseline.repo as string,
        branch: raw.baseline.branch as string,
        pathPrefix: raw.baseline.pathPrefix as string,
        token: raw.baseline.token as string,
      },
      updatedAt: raw.updatedAt,
    };
    return isPromptsDraftDirty(parsed) ? parsed : null;
  }

  if (raw.kind === "localPrompt") {
    const fields = ["name", "description", "body"] as const;
    for (const k of fields) {
      if (!isString(raw[k]) || !isString(raw.baseline[k])) return null;
    }
    const parsed: LocalPromptDraft = {
      kind: "localPrompt",
      mode: raw.mode,
      id: raw.id,
      name: raw.name as string,
      description: raw.description as string,
      body: raw.body as string,
      baseline: {
        name: raw.baseline.name as string,
        description: raw.baseline.description as string,
        body: raw.baseline.body as string,
      },
      updatedAt: raw.updatedAt,
    };
    return isPromptsDraftDirty(parsed) ? parsed : null;
  }

  return null;
}

function parseSyncDraft(raw: unknown, now: number): SyncConnectDraft | null {
  if (!isRecord(raw)) return null;
  if (typeof raw.updatedAt !== "number" || isExpired(raw.updatedAt, now)) return null;
  if (!isRecord(raw.baseline)) return null;
  if (
    !isString(raw.workerUrl) ||
    !isString(raw.deviceName) ||
    !isString(raw.baseline.workerUrl) ||
    !isString(raw.baseline.deviceName)
  ) {
    return null;
  }

  const parsed: SyncConnectDraft = {
    workerUrl: raw.workerUrl,
    deviceName: raw.deviceName,
    baseline: {
      workerUrl: raw.baseline.workerUrl,
      deviceName: raw.baseline.deviceName,
    },
    updatedAt: raw.updatedAt,
  };
  return isSyncDraftDirty(parsed) ? parsed : null;
}

export function parseUiSessionDraftState(raw: unknown, now = Date.now()): UiSessionDraftState {
  if (!isRecord(raw) || raw.schemaVersion !== DRAFT_SCHEMA_VERSION) {
    return createEmptyDraftState();
  }
  return {
    schemaVersion: DRAFT_SCHEMA_VERSION,
    models: parseModelDraft(raw.models, now),
    prompts: parsePromptsDraft(raw.prompts, now),
    sync: parseSyncDraft(raw.sync, now),
  };
}

export function isEmptyDraftState(state: UiSessionDraftState): boolean {
  return state.models === null && state.prompts === null && state.sync === null;
}

export function areDraftStatesEqual(a: UiSessionDraftState, b: UiSessionDraftState): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function reconcileModelDraft(
  draft: ModelDraft | null,
  config: SyncPayload,
  now: number,
): ModelDraft | null {
  if (!draft || isExpired(draft.updatedAt, now) || !isModelDraftDirty(draft)) {
    return null;
  }
  if (draft.mode !== "edit") {
    return draft;
  }
  const saved = config.providers.find((p) => p.id === draft.id);
  if (!saved) {
    return { ...draft, mode: "create" };
  }
  const savedTemp = saved.temperature !== undefined ? String(saved.temperature) : "0.2";
  const matchesSaved =
    saved.name === draft.name.trim() &&
    saved.baseUrl === draft.baseUrl.trim().replace(/\/+$/, "") &&
    saved.apiKey === draft.apiKey.trim() &&
    saved.model === draft.model.trim() &&
    savedTemp === draft.temperature &&
    String(saved.maxConcurrency) === draft.maxConcurrency &&
    String(saved.maxBatchChars) === draft.maxBatchChars;
  return matchesSaved ? null : draft;
}

function reconcilePromptsDraft(
  draft: PromptsTabDraft | null,
  config: SyncPayload,
  now: number,
): PromptsTabDraft | null {
  if (!draft || isExpired(draft.updatedAt, now) || !isPromptsDraftDirty(draft)) {
    return null;
  }
  if (draft.mode !== "edit") {
    return draft;
  }
  if (draft.kind === "source") {
    const saved = config.promptSources.find((s) => s.id === draft.id);
    if (!saved) {
      return { ...draft, mode: "create" };
    }
    const matchesSaved =
      saved.name === (draft.name.trim() || `${draft.owner.trim()}/${draft.repo.trim()}`) &&
      saved.owner === draft.owner.trim() &&
      saved.repo === draft.repo.trim() &&
      saved.branch === (draft.branch.trim() || "main") &&
      saved.pathPrefix === draft.pathPrefix.trim().replace(/^\/+|\/+$/g, "") &&
      (saved.token ?? "") === draft.token.trim();
    return matchesSaved ? null : draft;
  }

  const saved = config.localPrompts.find((p) => p.id === draft.id);
  if (!saved) {
    return { ...draft, mode: "create" };
  }
  const matchesSaved =
    saved.name === draft.name.trim() &&
    (saved.description ?? "") === draft.description.trim() &&
    saved.body === draft.body.trim();
  return matchesSaved ? null : draft;
}

export function reduceDraftState(
  state: UiSessionDraftState,
  event: DraftEvent,
): UiSessionDraftState {
  switch (event.type) {
    case "UPSERT_MODEL": {
      const next: ModelDraft | null = isModelDraftDirty(event.draft)
        ? { ...event.draft, updatedAt: event.now }
        : null;
      return { ...state, models: next };
    }
    case "CLEAR_MODEL":
      return { ...state, models: null };
    case "UPSERT_PROMPTS": {
      const next: PromptsTabDraft | null = isPromptsDraftDirty(event.draft)
        ? ({ ...event.draft, updatedAt: event.now } as PromptsTabDraft)
        : null;
      return { ...state, prompts: next };
    }
    case "CLEAR_PROMPTS":
      return { ...state, prompts: null };
    case "UPSERT_SYNC": {
      const next: SyncConnectDraft | null = isSyncDraftDirty(event.draft)
        ? { ...event.draft, updatedAt: event.now }
        : null;
      return { ...state, sync: next };
    }
    case "CLEAR_SYNC":
      return { ...state, sync: null };
    case "RECONCILE": {
      const models = reconcileModelDraft(state.models, event.config, event.now);
      const prompts = reconcilePromptsDraft(state.prompts, event.config, event.now);
      const sync =
        event.isConnected ||
        event.hasPendingPair ||
        !state.sync ||
        isExpired(state.sync.updatedAt, event.now) ||
        !isSyncDraftDirty(state.sync)
          ? null
          : state.sync;
      return {
        schemaVersion: DRAFT_SCHEMA_VERSION,
        models,
        prompts,
        sync,
      };
    }
  }
}

export function isValidTabId(value: string | null | undefined): value is UiTabId {
  return value === "translate" || value === "models" || value === "prompts" || value === "sync";
}

export function resolveInitialTab(input: {
  urlTab: string | null;
  drafts: UiSessionDraftState;
  pendingPair: { expiresAt: number } | null;
  now?: number;
}): UiTabId {
  if (isValidTabId(input.urlTab)) {
    return input.urlTab;
  }
  const now = input.now ?? Date.now();
  const candidates: Array<{ tab: UiTabId; ts: number }> = [];

  if (input.drafts.models && !isExpired(input.drafts.models.updatedAt, now) && isModelDraftDirty(input.drafts.models)) {
    candidates.push({ tab: "models", ts: input.drafts.models.updatedAt });
  }
  if (input.drafts.prompts && !isExpired(input.drafts.prompts.updatedAt, now) && isPromptsDraftDirty(input.drafts.prompts)) {
    candidates.push({ tab: "prompts", ts: input.drafts.prompts.updatedAt });
  }
  if (input.drafts.sync && !isExpired(input.drafts.sync.updatedAt, now) && isSyncDraftDirty(input.drafts.sync)) {
    candidates.push({ tab: "sync", ts: input.drafts.sync.updatedAt });
  }
  if (input.pendingPair && input.pendingPair.expiresAt > now) {
    candidates.push({ tab: "sync", ts: input.pendingPair.expiresAt - PAIR_SESSION_TTL_MS });
  }

  if (candidates.length === 0) {
    return "translate";
  }

  candidates.sort((a, b) => b.ts - a.ts);
  return candidates[0]!.tab;
}

export function getTabAttention(
  drafts: UiSessionDraftState,
  hasPendingPair: boolean,
): Record<UiTabId, boolean> {
  return {
    translate: false,
    models: Boolean(drafts.models),
    prompts: Boolean(drafts.prompts),
    sync: Boolean(drafts.sync || hasPendingPair),
  };
}
