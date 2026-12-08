export type TargetLanguage = "zh-CN" | "zh-TW" | "en" | "ja" | "ko" | (string & {});

export type TranslationStyle = "muted" | "border" | "dashed";

export type TouchGestureMode = "off" | "three-finger" | "four-finger";

export type ResourceKind = "prompt" | "glossary";

export interface ProviderConfig {
  id: string;
  name: string;
  baseUrl: string;
  apiKey: string;
  model: string;
  temperature?: number;
  maxConcurrency: number;
  maxBatchChars: number;
  customHeaders?: Record<string, string>;
}

export interface PromptSourceConfig {
  id: string;
  name: string;
  owner: string;
  repo: string;
  branch: string;
  pathPrefix: string;
  /** Optional read-only Fine-grained PAT for private repositories. */
  token?: string;
}

export type PromptOrigin = "builtin" | "remote" | "local";

export interface PromptItem {
  id: string;
  sourceId: string | null;
  filePath?: string;
  name: string;
  description?: string;
  targetLang?: string;
  temperature?: number;
  body: string;
  origin: PromptOrigin;
  updatedAt: number;
}

export interface GlossaryEntry {
  /** Source term (matched case-insensitively with word boundaries for Latin terms). */
  term: string;
  /** Target translation. Omitted or empty means keep the source term unmodified. */
  target?: string;
  /** Optional domain/usage note (e.g. "金融语境") to prevent cross-domain collisions. */
  note?: string;
}

export interface GlossaryDocument {
  id: string;
  sourceId: string | null;
  filePath?: string;
  name: string;
  description?: string;
  /** Raw editable glossary body (lines with `#` comments, `Term`, `Term => Target | Note`). */
  raw: string;
  origin: PromptOrigin;
  updatedAt: number;
}

export interface PageContextSnapshot {
  title?: string;
  description?: string;
  outline?: string[];
}

export interface SyncPayload {
  schemaVersion: 1;
  providers: ProviderConfig[];
  promptSources: PromptSourceConfig[];
  localPrompts: PromptItem[];
  /** Local single-slot glossary override text; null/undefined uses remote or builtin glossary. */
  localGlossary?: string | null;
  activeProviderId: string | null;
  activePromptId: string;
  targetLang: TargetLanguage;
  translationStyle: TranslationStyle;
}

export interface TranslationContext {
  pageTitle?: string;
  pageUrl?: string;
  pageDescription?: string;
  pageOutline?: string[];
  targetLang: string;
  pageSummary?: string;
  glossaryEntries?: GlossaryEntry[];
  /** Legacy key-value glossary map kept for backward compatibility. */
  glossaryTerms?: Record<string, string>;
}

// --- Sync Worker HTTP Contracts ---

export interface PairStartRequest {
  deviceName: string;
}

export interface PairStartResponse {
  pairId: string;
  userCode: string;
  verifyUrl: string;
  expiresAt: number;
}

export interface PairPollRequest {
  pairId: string;
}

export type PairPollResponse =
  | { status: "pending"; expiresAt: number }
  | { status: "approved"; token: string; deviceId: string; deviceName: string }
  | { status: "expired" };

export interface SyncSnapshotResponse {
  revision: number;
  updatedAt: number;
  updatedBy: string;
  payload: SyncPayload;
}

export interface SyncPushRequest {
  baseRevision: number;
  payload: SyncPayload;
}

export interface SyncPushResponse {
  revision: number;
  updatedAt: number;
}

export interface SyncConflictResponse {
  error: "conflict";
  remote: SyncSnapshotResponse;
}

export interface DeviceSummary {
  id: string;
  name: string;
  createdAt: number;
  lastSeenAt: number;
  revokedAt: number | null;
}

// --- Extension Messaging Contracts ---

export interface TabTranslationStatus {
  active: boolean;
  total: number;
  done: number;
  failed: number;
  error?: string;
}

export type BgRequest =
  | { type: "GET_TAB_STATE"; tabId: number }
  | { type: "TOGGLE_TRANSLATE"; tabId: number }
  | { type: "TOGGLE_TRANSLATE_SELF" }
  | { type: "SYNC_TOUCH_GESTURE"; mode: TouchGestureMode }
  | { type: "UPDATE_TAB_STYLE"; tabId: number; style: TranslationStyle }
  | { type: "TEST_PROVIDER"; provider: ProviderConfig }
  | { type: "FETCH_PROMPTS" }
  | { type: "PREVIEW_PROMPT_REQUEST"; promptId: string; sampleText?: string }
  | { type: "SYNC_START_PAIR"; workerUrl: string; deviceName: string }
  | { type: "SYNC_POLL_PAIR" }
  | { type: "SYNC_CANCEL_PAIR" }
  | { type: "SYNC_PULL"; force?: boolean }
  | { type: "SYNC_PUSH"; force?: boolean }
  | { type: "SYNC_DISCONNECT" };

export type BgResponse<T = unknown> =
  | { ok: true; data: T }
  | { ok: false; error: string; code?: string; conflict?: SyncSnapshotResponse };

export type ContentCommand =
  | { type: "PT_PING" }
  | {
      type: "PT_START";
      style: TranslationStyle;
      targetLang: string;
      glossaryTerms?: string[];
    }
  | { type: "PT_STOP" }
  | { type: "PT_UPDATE_STYLE"; style: TranslationStyle };

export interface TranslateBatchItem {
  id: string;
  text: string;
}

export type PortClientMessage = {
  type: "TRANSLATE_BATCH";
  requestId: string;
  pageTitle: string;
  pageUrl: string;
  pageDescription?: string;
  pageOutline?: string[];
  matchedGlossaryTerms?: string[];
  items: TranslateBatchItem[];
};

export type PortServerMessage =
  | {
      type: "BATCH_RESULT";
      requestId: string;
      translations: Record<string, string>;
      targetLang?: string;
      errors?: Record<string, string>;
      partial?: boolean;
    }
  | {
      type: "BATCH_ERROR";
      requestId: string;
      itemIds: string[];
      error: string;
    };
