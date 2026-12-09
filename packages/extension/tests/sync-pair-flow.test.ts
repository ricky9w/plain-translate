import { createDefaultSyncPayload, type PairPollResponse, type SyncPayload } from "@plain-translate/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { isSameOriginVerifyUrl, SyncClient } from "../src/core/sync/client.js";
import { BackgroundPairPoller, isLocalConfigEmpty } from "../src/core/sync/pair-flow.js";
import { DEFAULT_SYNC_META, type PendingPairState, type SyncMeta } from "../src/shared/storage.js";

function createTestHarness(options: {
  initialConfig?: SyncPayload;
  pollResponses: Array<PairPollResponse | Error>;
  remoteSnapshot?: { revision: number; payload: SyncPayload } | Error;
  now?: () => number;
}) {
  let pending: PendingPairState | null = {
    workerUrl: "https://sync.example.com",
    pairId: "pair-1",
    userCode: "ABC-DEF",
    verifyUrl: "https://sync.example.com/pair?code=ABC-DEF",
    expiresAt: 1_700_000_300_000,
  };
  let meta: SyncMeta = { ...DEFAULT_SYNC_META };
  let config: SyncPayload = options.initialConfig ?? createDefaultSyncPayload();
  let pollCalls = 0;

  const queue = [...options.pollResponses];
  const poller = new BackgroundPairPoller({
    createClient: () => ({
      async pollPairing() {
        pollCalls += 1;
        const next = queue.shift() ?? { status: "expired" };
        if (next instanceof Error) throw next;
        return next;
      },
      async pullSnapshot() {
        if (options.remoteSnapshot instanceof Error) {
          throw options.remoteSnapshot;
        }
        const snap = options.remoteSnapshot ?? { revision: 0, payload: createDefaultSyncPayload() };
        return {
          unchanged: false,
          snapshot: {
            revision: snap.revision,
            updatedAt: 1_700_000_050_000,
            updatedBy: "other-device",
            payload: snap.payload,
          },
        };
      },
    }),
    getPendingPair: async () => pending,
    setPendingPair: async (v) => {
      pending = v;
    },
    getSyncMeta: async () => meta,
    setSyncMeta: async (v) => {
      meta = v;
    },
    getConfig: async () => config,
    setConfig: async (v) => {
      config = v;
    },
    now: options.now ?? (() => 1_700_000_000_000),
    pollIntervalMs: 2500,
  });

  return {
    poller,
    getPending: () => pending,
    getMeta: () => meta,
    getConfig: () => config,
    getPollCalls: () => pollCalls,
  };
}

function makeRemotePayload(): SyncPayload {
  const payload = createDefaultSyncPayload();
  payload.providers.push({
    id: "p-remote",
    name: "Remote OpenAI",
    baseUrl: "https://api.openai.com/v1",
    apiKey: "sk-remote",
    model: "gpt-4o-mini",
    maxConcurrency: 3,
    maxBatchChars: 2000,
  });
  payload.activeProviderId = "p-remote";
  return payload;
}

describe("BackgroundPairPoller", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("polls in background across transient errors, saves token, and auto-pulls into empty local config", async () => {
    vi.useFakeTimers();
    const remotePayload = makeRemotePayload();
    const h = createTestHarness({
      pollResponses: [
        { status: "pending", expiresAt: 1_700_000_300_000 },
        new Error("temporary network glitch"),
        { status: "approved", token: "ptd_tok1", deviceId: "dev-1", deviceName: "MacBook Chrome" },
      ],
      remoteSnapshot: { revision: 3, payload: remotePayload },
    });

    h.poller.start();

    await vi.advanceTimersByTimeAsync(2500);
    expect(h.getPollCalls()).toBe(1);
    expect(h.getPending()).not.toBeNull();

    await vi.advanceTimersByTimeAsync(2500);
    expect(h.getPollCalls()).toBe(2);
    expect(h.getPending()).not.toBeNull();

    await vi.advanceTimersByTimeAsync(2500);
    expect(h.getPollCalls()).toBe(3);
    expect(h.getPending()).toBeNull();
    expect(h.getMeta().deviceToken).toBe("ptd_tok1");
    expect(h.getMeta().revision).toBe(3);
    expect(h.getConfig().providers[0]?.id).toBe("p-remote");

    // Poller should stop after approval
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.getPollCalls()).toBe(3);
  });

  it("skips overwriting non-empty local config on first pull after pairing", async () => {
    const localConfig = createDefaultSyncPayload();
    localConfig.providers.push({
      id: "p-local",
      name: "Local Provider",
      baseUrl: "https://local.example/v1",
      apiKey: "sk-local",
      model: "gpt-4o-mini",
      maxConcurrency: 2,
      maxBatchChars: 1500,
    });
    expect(isLocalConfigEmpty(localConfig)).toBe(false);

    const h = createTestHarness({
      initialConfig: localConfig,
      pollResponses: [
        { status: "approved", token: "ptd_tok2", deviceId: "dev-2", deviceName: "iPhone Safari" },
      ],
      remoteSnapshot: { revision: 5, payload: makeRemotePayload() },
    });

    const res = await h.poller.pollOnce();
    expect(res).toEqual({
      status: "approved",
      deviceName: "iPhone Safari",
      firstPull: { status: "skipped_local_non_empty", remoteRevision: 5 },
    });
    expect(h.getConfig().providers[0]?.id).toBe("p-local");
    expect(h.getMeta().revision).toBe(0);
    expect(h.getMeta().deviceToken).toBe("ptd_tok2");
  });

  it("deduplicates concurrent pollOnce calls to prevent double-consuming the one-time token", async () => {
    const h = createTestHarness({
      pollResponses: [
        { status: "approved", token: "ptd_once", deviceId: "dev-3", deviceName: "Chrome" },
      ],
      remoteSnapshot: { revision: 0, payload: createDefaultSyncPayload() },
    });

    const [r1, r2] = await Promise.all([h.poller.pollOnce(), h.poller.pollOnce()]);
    expect(h.getPollCalls()).toBe(1);
    expect(r1).toEqual(r2);
    expect(r1.status).toBe("approved");
  });

  it("rejects malformed remote payloads on first pull without overwriting local config", async () => {
    const h = createTestHarness({
      pollResponses: [
        { status: "approved", token: "ptd_bad", deviceId: "dev-4", deviceName: "Chrome" },
      ],
      remoteSnapshot: {
        revision: 9,
        payload: { schemaVersion: 99 } as unknown as SyncPayload,
      },
    });

    const res = await h.poller.pollOnce();
    expect(res.status).toBe("approved");
    if (res.status === "approved") {
      expect(res.firstPull.status).toBe("failed");
    }
    expect(h.getConfig().schemaVersion).toBe(1);
    expect(h.getMeta().revision).toBe(0);
  });

  it("rejects cross-origin or non-http verifyUrl from /api/pair/start", async () => {
    expect(isSameOriginVerifyUrl("https://sync.example.com/pair?code=ABC-DEF", "https://sync.example.com")).toBe(true);
    expect(isSameOriginVerifyUrl("https://evil.example/pair?code=ABC-DEF", "https://sync.example.com")).toBe(false);
    expect(isSameOriginVerifyUrl("javascript:alert(1)", "https://sync.example.com")).toBe(false);

    const client = new SyncClient("https://sync.example.com", async () =>
      new Response(
        JSON.stringify({
          pairId: "p-1",
          userCode: "ABC-DEF",
          verifyUrl: "https://evil.example/phish",
          expiresAt: Date.now() + 60_000,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );
    await expect(client.startPairing("Chrome")).rejects.toThrow(/非同源|无效/);
  });

  it("invokes global fetch with globalThis receiver (no WorkerGlobalScope Illegal invocation)", async () => {
    const originalFetch = globalThis.fetch;
    let observedThis: unknown;
    const strictFetch = function (this: unknown) {
      observedThis = this;
      if (this !== globalThis) {
        throw new TypeError("Failed to execute 'fetch' on 'WorkerGlobalScope': Illegal invocation");
      }
      return Promise.resolve(
        new Response(
          JSON.stringify({
            pairId: "p-ok",
            userCode: "ABC-DEF",
            verifyUrl: "https://sync.example.com/pair?code=ABC-DEF",
            expiresAt: Date.now() + 60_000,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      );
    } as typeof fetch;

    globalThis.fetch = strictFetch;
    try {
      const defaultClient = new SyncClient("https://sync.example.com");
      const res1 = await defaultClient.startPairing("Chrome");
      expect(res1.pairId).toBe("p-ok");
      expect(observedThis).toBe(globalThis);

      observedThis = null;
      const explicitClient = new SyncClient("https://sync.example.com", globalThis.fetch);
      const res2 = await explicitClient.startPairing("Chrome");
      expect(res2.pairId).toBe("p-ok");
      expect(observedThis).toBe(globalThis);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
