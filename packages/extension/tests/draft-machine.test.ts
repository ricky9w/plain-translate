import { createDefaultSyncPayload } from "@plain-translate/shared";
import { describe, expect, it } from "vitest";
import {
  DRAFT_TTL_MS,
  createEmptyDraftState,
  getTabAttention,
  parseUiSessionDraftState,
  reduceDraftState,
  resolveInitialTab,
  type ModelDraft,
  type PromptSourceDraft,
  type SyncConnectDraft,
} from "../src/core/ui/draft-machine.js";

function makeModelDraft(overrides: Partial<Omit<ModelDraft, "updatedAt">> = {}): Omit<ModelDraft, "updatedAt"> {
  const baseline = {
    name: "",
    baseUrl: "https://api.openai.com/v1",
    apiKey: "",
    model: "gpt-4o-mini",
    temperature: "0.2",
    maxConcurrency: "3",
    maxBatchChars: "2000",
  };
  return {
    mode: "create",
    id: "p_1",
    ...baseline,
    showAdvanced: false,
    baseline: { ...baseline },
    ...overrides,
  };
}

function makeSourceDraft(
  overrides: Partial<Omit<PromptSourceDraft, "updatedAt">> = {},
): Omit<PromptSourceDraft, "updatedAt"> {
  const baseline = {
    name: "",
    owner: "",
    repo: "",
    branch: "main",
    pathPrefix: "prompts",
    token: "",
  };
  return {
    kind: "source",
    mode: "create",
    id: "gh_1",
    ...baseline,
    baseline: { ...baseline },
    ...overrides,
  };
}

function makeSyncDraft(
  overrides: Partial<Omit<SyncConnectDraft, "updatedAt">> = {},
): Omit<SyncConnectDraft, "updatedAt"> {
  const baseline = { workerUrl: "", deviceName: "" };
  return {
    ...baseline,
    baseline: { ...baseline },
    ...overrides,
  };
}

describe("UI session draft state machine", () => {
  it("ignores pristine forms, tracks dirty drafts, and clears when reverted to baseline", () => {
    const now = 1_000_000;
    let state = createEmptyDraftState();

    // Opening form without typing stays clean
    state = reduceDraftState(state, {
      type: "UPSERT_MODEL",
      draft: makeModelDraft(),
      now,
    });
    expect(state.models).toBeNull();

    // Typing API key marks dirty
    state = reduceDraftState(state, {
      type: "UPSERT_MODEL",
      draft: makeModelDraft({ apiKey: "sk-secret" }),
      now: now + 100,
    });
    expect(state.models?.apiKey).toBe("sk-secret");

    // Reverting back to baseline clears draft
    state = reduceDraftState(state, {
      type: "UPSERT_MODEL",
      draft: makeModelDraft({ apiKey: "" }),
      now: now + 200,
    });
    expect(state.models).toBeNull();

    // Whitespace-only sync input against empty baseline is not treated as dirty
    state = reduceDraftState(state, {
      type: "UPSERT_SYNC",
      draft: makeSyncDraft({ workerUrl: "   " }),
      now: now + 300,
    });
    expect(state.sync).toBeNull();
  });

  it("enforces 30-minute TTL on parse and reconcile", () => {
    const t0 = 10_000_000;
    let state = createEmptyDraftState();
    state = reduceDraftState(state, {
      type: "UPSERT_MODEL",
      draft: makeModelDraft({ name: "DeepSeek", apiKey: "sk-1" }),
      now: t0,
    });

    // Valid right before TTL boundary
    const valid = parseUiSessionDraftState(state, t0 + DRAFT_TTL_MS - 1);
    expect(valid.models?.name).toBe("DeepSeek");

    // Expired right after TTL boundary
    const expired = parseUiSessionDraftState(state, t0 + DRAFT_TTL_MS + 1);
    expect(expired.models).toBeNull();

    // Reconcile also purges expired drafts
    const reconciled = reduceDraftState(state, {
      type: "RECONCILE",
      now: t0 + DRAFT_TTL_MS + 1,
      config: createDefaultSyncPayload(),
      isConnected: false,
      hasPendingPair: false,
    });
    expect(reconciled.models).toBeNull();
  });

  it("selects initial tab by URL override, most-recent dirty draft or pendingPair, else defaults to translate", () => {
    const t0 = 5_000_000;
    let state = createEmptyDraftState();

    // Clean state always opens on translate
    expect(
      resolveInitialTab({ urlTab: null, drafts: state, pendingPair: null, now: t0 }),
    ).toBe("translate");

    // Add models draft at t0, prompts draft later at t0 + 500
    state = reduceDraftState(state, {
      type: "UPSERT_MODEL",
      draft: makeModelDraft({ apiKey: "sk-1" }),
      now: t0,
    });
    state = reduceDraftState(state, {
      type: "UPSERT_PROMPTS",
      draft: makeSourceDraft({ owner: "example-user", repo: "prompts" }),
      now: t0 + 500,
    });

    expect(
      resolveInitialTab({ urlTab: null, drafts: state, pendingPair: null, now: t0 + 600 }),
    ).toBe("prompts");

    // Explicit URL tab overrides draft
    expect(
      resolveInitialTab({ urlTab: "sync", drafts: state, pendingPair: null, now: t0 + 600 }),
    ).toBe("sync");

    // Clearing prompts falls back to models
    state = reduceDraftState(state, { type: "CLEAR_PROMPTS" });
    expect(
      resolveInitialTab({ urlTab: null, drafts: state, pendingPair: null, now: t0 + 600 }),
    ).toBe("models");

    // Clearing models returns to translate unless pendingPair exists
    state = reduceDraftState(state, { type: "CLEAR_MODEL" });
    expect(
      resolveInitialTab({ urlTab: null, drafts: state, pendingPair: null, now: t0 + 600 }),
    ).toBe("translate");
    expect(
      resolveInitialTab({
        urlTab: null,
        drafts: state,
        pendingPair: { expiresAt: t0 + 300_000 },
        now: t0 + 600,
      }),
    ).toBe("sync");
  });

  it("reconciles edit drafts when target was saved elsewhere or deleted, and clears sync draft when connected", () => {
    const now = 2_000_000;
    const config = createDefaultSyncPayload();
    config.providers.push({
      id: "p_edit",
      name: "OpenAI",
      baseUrl: "https://api.openai.com/v1",
      apiKey: "sk-new",
      model: "gpt-4o-mini",
      temperature: 0.2,
      maxConcurrency: 3,
      maxBatchChars: 2000,
    });

    let state = createEmptyDraftState();
    state = reduceDraftState(state, {
      type: "UPSERT_MODEL",
      draft: {
        mode: "edit",
        id: "p_edit",
        name: "OpenAI",
        baseUrl: "https://api.openai.com/v1",
        apiKey: "sk-new",
        model: "gpt-4o-mini",
        temperature: "0.2",
        maxConcurrency: "3",
        maxBatchChars: "2000",
        showAdvanced: false,
        baseline: {
          name: "OpenAI",
          baseUrl: "https://api.openai.com/v1",
          apiKey: "sk-old",
          model: "gpt-4o-mini",
          temperature: "0.2",
          maxConcurrency: "3",
          maxBatchChars: "2000",
        },
      },
      now,
    });
    state = reduceDraftState(state, {
      type: "UPSERT_SYNC",
      draft: makeSyncDraft({ workerUrl: "https://sync.example.com" }),
      now,
    });

    // If saved provider matches draft (e.g. saved in full-page tab) & connected -> both clear
    const afterSaved = reduceDraftState(state, {
      type: "RECONCILE",
      now: now + 100,
      config,
      isConnected: true,
      hasPendingPair: false,
    });
    expect(afterSaved.models).toBeNull();
    expect(afterSaved.sync).toBeNull();

    // If edited provider was deleted from config, keep user's typed values as mode: "create"
    const emptyConfig = createDefaultSyncPayload();
    const afterDeleted = reduceDraftState(state, {
      type: "RECONCILE",
      now: now + 100,
      config: emptyConfig,
      isConnected: false,
      hasPendingPair: false,
    });
    expect(afterDeleted.models?.mode).toBe("create");
    expect(afterDeleted.models?.apiKey).toBe("sk-new");
  });

  it("handles corrupted persisted payloads safely and computes tab attention dots", () => {
    expect(parseUiSessionDraftState(null)).toEqual(createEmptyDraftState());
    expect(parseUiSessionDraftState({ schemaVersion: 99, models: {} })).toEqual(createEmptyDraftState());
    expect(
      parseUiSessionDraftState({ schemaVersion: 1, models: { bad: true }, prompts: null, sync: null }),
    ).toEqual(createEmptyDraftState());

    const now = 1_000_000;
    let state = createEmptyDraftState();
    state = reduceDraftState(state, {
      type: "UPSERT_MODEL",
      draft: makeModelDraft({ apiKey: "sk-1" }),
      now,
    });

    expect(getTabAttention(state, false)).toEqual({
      translate: false,
      models: true,
      prompts: false,
      sync: false,
    });
    expect(getTabAttention(state, true)).toEqual({
      translate: false,
      models: true,
      prompts: false,
      sync: true,
    });
  });
});
