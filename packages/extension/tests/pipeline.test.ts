import type { PortServerMessage, PromptItem, ProviderConfig } from "@plain-translate/shared";
import { describe, expect, it } from "vitest";
import { TranslationCache, type TranslationCacheLike } from "../src/core/translate/cache.js";
import { callOpenAiCompatible } from "../src/core/translate/client.js";
import { ConcurrencyPool, TranslationPipeline } from "../src/core/translate/pipeline.js";

class MemoryTestCache implements TranslationCacheLike {
  readonly store = new Map<string, string>();
  getManyCalls = 0;
  setManyCalls = 0;

  async get(key: string): Promise<string | null> {
    return this.store.get(key) ?? null;
  }

  async getMany(keys: string[]): Promise<Map<string, string>> {
    this.getManyCalls++;
    const out = new Map<string, string>();
    for (const k of keys) {
      const v = this.store.get(k);
      if (v !== undefined) out.set(k, v);
    }
    return out;
  }

  async set(key: string, value: string): Promise<void> {
    this.store.set(key, value);
  }

  async setMany(entries: Array<[string, string]>): Promise<void> {
    this.setManyCalls++;
    for (const [k, v] of entries) {
      this.store.set(k, v);
    }
  }
}

function createGate() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, open: resolve };
}

const TEST_PROVIDER: ProviderConfig = {
  id: "prov-1",
  name: "Test LLM",
  baseUrl: "https://api.example.com/v1",
  apiKey: "sk-test",
  model: "gpt-test",
  maxConcurrency: 2,
  maxBatchChars: 100,
};

const TEST_PROMPT: PromptItem = {
  id: "builtin-general",
  sourceId: null,
  name: "General",
  body: "Translate into {{target_lang}}.",
  origin: "builtin",
  updatedAt: 0,
};

describe("TranslationPipeline, ConcurrencyPool, and Cache optimizations", () => {
  it("enforces global provider.maxConcurrency across multiple simultaneous TRANSLATE_BATCH requests", async () => {
    const cache = new MemoryTestCache();
    let inFlight = 0;
    let peakConcurrency = 0;
    let startedCount = 0;
    const reachedTwo = createGate();
    const gates: Array<ReturnType<typeof createGate>> = [];

    const pipeline = new TranslationPipeline({
      cache,
      concurrencyPool: new ConcurrencyPool(),
      callModel: async (_provider, messages) => {
        inFlight++;
        startedCount++;
        peakConcurrency = Math.max(peakConcurrency, inFlight);
        const gate = createGate();
        gates.push(gate);
        if (startedCount === 2) {
          reachedTwo.open();
        }
        const payload = JSON.parse(messages[1]!.content) as { paragraphs: Record<string, string> };
        await gate.promise;
        inFlight--;
        const translations: Record<string, string> = {};
        for (const [id, text] of Object.entries(payload.paragraphs)) {
          translations[id] = `译:${text}`;
        }
        return JSON.stringify({ translations });
      },
    });

    const ac = new AbortController();
    const received: PortServerMessage[] = [];

    // Fire 5 simultaneous TRANSLATE_BATCH messages while maxConcurrency = 2
    const runs = [1, 2, 3, 4, 5].map((n) =>
      pipeline.handleBatch({
        requestId: `req_${n}`,
        items: [{ id: `b${n}`, text: `Unique paragraph number ${n}` }],
        provider: { ...TEST_PROVIDER, maxConcurrency: 2 },
        prompt: TEST_PROMPT,
        ctx: { targetLang: "zh-CN", pageTitle: "Test" },
        signal: ac.signal,
        emit: (m) => received.push(m),
      }),
    );

    await reachedTwo.promise;
    expect(peakConcurrency).toBe(2);
    expect(inFlight).toBe(2);

    // Release active slots one by one until all 5 complete
    const allDone = Promise.all(runs);
    while (received.length < 5) {
      const next = gates.shift();
      if (next) {
        next.open();
      }
      await new Promise((r) => setTimeout(r, 0));
    }

    await allDone;
    expect(peakConcurrency).toBe(2);
    expect(received).toHaveLength(5);
    expect(received.every((m) => m.type === "BATCH_RESULT")).toBe(true);
  });

  it("deduplicates identical texts within a batch and coalesces concurrent in-flight requests", async () => {
    const cache = new MemoryTestCache();
    const sentParagraphCounts: number[] = [];
    const enteredModel = createGate();
    const releaseModel = createGate();

    const pipeline = new TranslationPipeline({
      cache,
      callModel: async (_provider, messages) => {
        const payload = JSON.parse(messages[1]!.content) as { paragraphs: Record<string, string> };
        sentParagraphCounts.push(Object.keys(payload.paragraphs).length);
        enteredModel.open();
        await releaseModel.promise;
        const translations: Record<string, string> = {};
        for (const [id, text] of Object.entries(payload.paragraphs)) {
          translations[id] = `ZH(${text})`;
        }
        return JSON.stringify({ translations });
      },
    });

    const ac = new AbortController();
    const msgs1: PortServerMessage[] = [];
    const msgs2: PortServerMessage[] = [];

    // Batch 1 contains 3 identical items + 1 distinct item
    const p1 = pipeline.handleBatch({
      requestId: "req_1",
      items: [
        { id: "b1", text: "Repeated button label" },
        { id: "b2", text: "Repeated button label" },
        { id: "b3", text: "Repeated button label" },
        { id: "b4", text: "Distinct sentence" },
      ],
      provider: { ...TEST_PROVIDER, maxBatchChars: 1000 },
      prompt: TEST_PROMPT,
      ctx: { targetLang: "zh-CN" },
      signal: ac.signal,
      emit: (m) => msgs1.push(m),
    });

    await enteredModel.promise;

    // Batch 2 arrives while Batch 1 is still in flight, asking for the exact same text
    const batch2CheckedCache = createGate();
    const origGetMany = cache.getMany.bind(cache);
    cache.getMany = async (keys) => {
      const res = await origGetMany(keys);
      batch2CheckedCache.open();
      return res;
    };

    const p2 = pipeline.handleBatch({
      requestId: "req_2",
      items: [{ id: "b9", text: "Repeated button label" }],
      provider: { ...TEST_PROVIDER, maxBatchChars: 1000 },
      prompt: TEST_PROMPT,
      ctx: { targetLang: "zh-CN" },
      signal: ac.signal,
      emit: (m) => msgs2.push(m),
    });

    await batch2CheckedCache.promise;
    releaseModel.open();
    await Promise.all([p1, p2]);

    // Only ONE model call with 2 unique texts (not 5!)
    expect(sentParagraphCounts).toEqual([2]);
    expect(msgs1).toHaveLength(1);
    expect(msgs1[0]!.type === "BATCH_RESULT" && msgs1[0]!.translations).toEqual({
      b1: "ZH(Repeated button label)",
      b2: "ZH(Repeated button label)",
      b3: "ZH(Repeated button label)",
      b4: "ZH(Distinct sentence)",
    });
    expect(msgs2).toHaveLength(1);
    expect(msgs2[0]!.type === "BATCH_RESULT" && msgs2[0]!.translations).toEqual({
      b9: "ZH(Repeated button label)",
    });
    expect(cache.getManyCalls).toBe(2);
    expect(cache.setManyCalls).toBe(1);
  });

  it("streams cache hits immediately before slow uncached LLM calls finish", async () => {
    const cache = new MemoryTestCache();
    let releaseLlm = createGate();
    let enteredLlm = createGate();

    const pipeline = new TranslationPipeline({
      cache,
      callModel: async (_provider, messages) => {
        const payload = JSON.parse(messages[1]!.content) as { paragraphs: Record<string, string> };
        enteredLlm.open();
        await releaseLlm.promise;
        const translations: Record<string, string> = {};
        for (const [id, text] of Object.entries(payload.paragraphs)) {
          translations[id] = `NEW(${text})`;
        }
        return JSON.stringify({ translations });
      },
    });

    const ac = new AbortController();

    // Seed cache via a first request
    const seedRun = pipeline.handleBatch({
      requestId: "seed",
      items: [{ id: "s1", text: "Already cached paragraph" }],
      provider: { ...TEST_PROVIDER, maxBatchChars: 1000 },
      prompt: TEST_PROMPT,
      ctx: { targetLang: "zh-CN" },
      signal: ac.signal,
      emit: () => {},
    });
    await enteredLlm.promise;
    releaseLlm.open();
    await seedRun;

    // Reset gates for the mixed request
    enteredLlm = createGate();
    releaseLlm = createGate();
    const partialEmitted = createGate();
    const emitted: PortServerMessage[] = [];

    const mixedRun = pipeline.handleBatch({
      requestId: "mixed",
      items: [
        { id: "m1", text: "Already cached paragraph" },
        { id: "m2", text: "Fresh uncached paragraph" },
      ],
      provider: { ...TEST_PROVIDER, maxBatchChars: 1000 },
      prompt: TEST_PROMPT,
      ctx: { targetLang: "zh-CN" },
      signal: ac.signal,
      emit: (m) => {
        emitted.push(m);
        if (emitted.length === 1) partialEmitted.open();
      },
    });

    // Wait for both cache hit emission and LLM call to enter — while releaseLlm is STILL closed
    await Promise.all([partialEmitted.promise, enteredLlm.promise]);
    expect(emitted).toHaveLength(1);
    expect(emitted[0]).toMatchObject({
      type: "BATCH_RESULT",
      requestId: "mixed",
      partial: true,
      translations: { m1: "NEW(Already cached paragraph)" },
    });

    // Now let LLM finish -> final result closes out the request
    releaseLlm.open();
    await mixedRun;
    expect(emitted).toHaveLength(2);
    expect(emitted[1]).toMatchObject({
      type: "BATCH_RESULT",
      requestId: "mixed",
      translations: { m2: "NEW(Fresh uncached paragraph)" },
    });
    expect(emitted[1]!.type === "BATCH_RESULT" && emitted[1]!.partial).toBeUndefined();
  });

  it("falls back cleanly if an in-flight coalesced owner aborts before completing", async () => {
    const cache = new MemoryTestCache();
    let callNum = 0;
    const firstEntered = createGate();

    const pipeline = new TranslationPipeline({
      cache,
      callModel: async (_provider, messages, opts) => {
        callNum++;
        const payload = JSON.parse(messages[1]!.content) as { paragraphs: Record<string, string> };
        if (callNum === 1) {
          firstEntered.open();
          await new Promise<void>((_resolve, reject) => {
            opts.signal?.addEventListener("abort", () => reject(new Error("Aborted")), { once: true });
          });
        }
        const translations: Record<string, string> = {};
        for (const [id, text] of Object.entries(payload.paragraphs)) {
          translations[id] = `OK(${text})`;
        }
        return JSON.stringify({ translations });
      },
    });

    const ac1 = new AbortController();
    const ac2 = new AbortController();
    const msgs2: PortServerMessage[] = [];

    const p1 = pipeline.handleBatch({
      requestId: "tab1",
      items: [{ id: "b1", text: "Shared paragraph across tabs" }],
      provider: TEST_PROVIDER,
      prompt: TEST_PROMPT,
      ctx: { targetLang: "zh-CN" },
      signal: ac1.signal,
      emit: () => {},
    });

    await firstEntered.promise;

    const tab2EnteredCache = createGate();
    const origGetMany = cache.getMany.bind(cache);
    cache.getMany = async (keys) => {
      const res = await origGetMany(keys);
      tab2EnteredCache.open();
      return res;
    };

    const p2 = pipeline.handleBatch({
      requestId: "tab2",
      items: [{ id: "b2", text: "Shared paragraph across tabs" }],
      provider: TEST_PROVIDER,
      prompt: TEST_PROMPT,
      ctx: { targetLang: "zh-CN" },
      signal: ac2.signal,
      emit: (m) => msgs2.push(m),
    });

    await tab2EnteredCache.promise;
    // Allow tab2 to subscribe to the in-flight promise before tab1 aborts
    await Promise.resolve();
    ac1.abort();
    await Promise.all([p1, p2]);

    expect(callNum).toBe(2);
    expect(msgs2).toHaveLength(1);
    expect(msgs2[0]!.type === "BATCH_RESULT" && msgs2[0]!.translations).toEqual({
      b2: "OK(Shared paragraph across tabs)",
    });
  });

  it("runs own uncached items in parallel without waiting for coalesced in-flight items from another batch", async () => {
    const cache = new MemoryTestCache();
    const batch1Entered = createGate();
    const releaseBatch1 = createGate();
    const batch2OwnEntered = createGate();
    const batch2OwnEmitted = createGate();

    const pipeline = new TranslationPipeline({
      cache,
      callModel: async (_provider, messages) => {
        const payload = JSON.parse(messages[1]!.content) as { paragraphs: Record<string, string> };
        const texts = Object.values(payload.paragraphs);
        if (texts.includes("Shared header")) {
          batch1Entered.open();
          await releaseBatch1.promise;
        } else {
          batch2OwnEntered.open();
        }
        const translations: Record<string, string> = {};
        for (const [id, text] of Object.entries(payload.paragraphs)) {
          translations[id] = `ZH(${text})`;
        }
        return JSON.stringify({ translations });
      },
    });

    const ac = new AbortController();
    const msgs1: PortServerMessage[] = [];
    const msgs2: PortServerMessage[] = [];

    // Batch 1 owns "Shared header" and stays blocked on releaseBatch1
    const p1 = pipeline.handleBatch({
      requestId: "req_1",
      items: [{ id: "a1", text: "Shared header" }],
      provider: { ...TEST_PROVIDER, maxConcurrency: 2, maxBatchChars: 1000 },
      prompt: TEST_PROMPT,
      ctx: { targetLang: "zh-CN" },
      signal: ac.signal,
      emit: (m) => msgs1.push(m),
    });
    await batch1Entered.promise;

    // Batch 2 has 1 in-flight shared item + 1 independent uncached item
    const p2 = pipeline.handleBatch({
      requestId: "req_2",
      items: [
        { id: "b1", text: "Shared header" },
        { id: "b2", text: "Independent article body" },
      ],
      provider: { ...TEST_PROVIDER, maxConcurrency: 2, maxBatchChars: 1000 },
      prompt: TEST_PROMPT,
      ctx: { targetLang: "zh-CN" },
      signal: ac.signal,
      emit: (m) => {
        msgs2.push(m);
        if (msgs2.length === 1) batch2OwnEmitted.open();
      },
    });

    // Batch 2's independent item MUST run and stream its result BEFORE Batch 1 is released
    await Promise.all([batch2OwnEntered.promise, batch2OwnEmitted.promise]);
    expect(msgs1).toHaveLength(0);
    expect(msgs2).toHaveLength(1);
    expect(msgs2[0]).toMatchObject({
      type: "BATCH_RESULT",
      requestId: "req_2",
      partial: true,
      translations: { b2: "ZH(Independent article body)" },
    });

    // Now release Batch 1 -> Batch 2 closes with the coalesced shared item
    releaseBatch1.open();
    await Promise.all([p1, p2]);

    expect(msgs2).toHaveLength(2);
    expect(msgs2[1]).toMatchObject({
      type: "BATCH_RESULT",
      requestId: "req_2",
      translations: { b1: "ZH(Shared header)" },
    });
    expect(msgs2[1]!.type === "BATCH_RESULT" && msgs2[1]!.partial).toBeUndefined();
  });

  it("evicts least-recently-used entries in TranslationCache memory LRU", async () => {
    const cache = new TranslationCache({ memoryMaxEntries: 2 });
    await cache.setMany([
      ["k1", "v1"],
      ["k2", "v2"],
    ]);
    // Touch k1 so k2 becomes LRU
    expect(await cache.get("k1")).toBe("v1");
    await cache.set("k3", "v3");

    const batch = await cache.getMany(["k1", "k2", "k3"]);
    expect(batch.get("k1")).toBe("v1");
    expect(batch.get("k2")).toBeUndefined();
    expect(batch.get("k3")).toBe("v3");
  });

  it("remembers endpoints rejecting response_format so subsequent batches skip the 400 retry", async () => {
    const requests: Array<{ hasResponseFormat: boolean }> = [];
    const fetchMock = async (_url: string, init?: RequestInit) => {
      const parsed = JSON.parse(String(init?.body)) as { response_format?: unknown };
      const hasResponseFormat = parsed.response_format !== undefined;
      requests.push({ hasResponseFormat });
      if (hasResponseFormat) {
        return new Response(JSON.stringify({ error: { message: "response_format unsupported" } }), {
          status: 400,
        });
      }
      return new Response(
        JSON.stringify({ choices: [{ message: { content: '{"translations":{"b1":"你好"}}' } }] }),
        { status: 200 },
      );
    };

    const gatewayProvider: ProviderConfig = {
      ...TEST_PROVIDER,
      baseUrl: "https://no-json-format-gateway.example/v1",
      model: "legacy-model-1",
    };

    await callOpenAiCompatible(gatewayProvider, [{ role: "user", content: "hi" }], { fetchImpl: fetchMock });
    await callOpenAiCompatible(gatewayProvider, [{ role: "user", content: "hi again" }], { fetchImpl: fetchMock });

    // First call: 400 with response_format + 200 retry without it; Second call: direct 200 without response_format
    expect(requests).toEqual([
      { hasResponseFormat: true },
      { hasResponseFormat: false },
      { hasResponseFormat: false },
    ]);
  });

  it("isolates cache keys when effective glossaryEntries change so edits never serve stale translations", async () => {
    const cache = new MemoryTestCache();
    let calls = 0;
    const pipeline = new TranslationPipeline({
      cache,
      callModel: async (_provider, messages) => {
        calls++;
        const sys = messages[0]!.content;
        const label = sys.includes("回撤") ? "带术语表译文" : "默认译文";
        return JSON.stringify({ translations: { b1: label } });
      },
    });

    const ac = new AbortController();
    const out1: PortServerMessage[] = [];
    const out2: PortServerMessage[] = [];
    const out3: PortServerMessage[] = [];

    await pipeline.handleBatch({
      requestId: "r1",
      items: [{ id: "b1", text: "The fund suffered a drawdown." }],
      provider: TEST_PROVIDER,
      prompt: TEST_PROMPT,
      ctx: { targetLang: "zh-CN" },
      signal: ac.signal,
      emit: (m) => out1.push(m),
    });

    // Same text + same prompt body, but glossary added -> must miss cache and re-translate
    await pipeline.handleBatch({
      requestId: "r2",
      items: [{ id: "b1", text: "The fund suffered a drawdown." }],
      provider: TEST_PROVIDER,
      prompt: TEST_PROMPT,
      ctx: {
        targetLang: "zh-CN",
        glossaryEntries: [{ term: "drawdown", target: "回撤", note: "金融语境" }],
      },
      signal: ac.signal,
      emit: (m) => out2.push(m),
    });

    // Repeat with identical glossary -> must hit cache (calls stays 2)
    await pipeline.handleBatch({
      requestId: "r3",
      items: [{ id: "b1", text: "The fund suffered a drawdown." }],
      provider: TEST_PROVIDER,
      prompt: TEST_PROMPT,
      ctx: {
        targetLang: "zh-CN",
        glossaryEntries: [{ term: "drawdown", target: "回撤", note: "金融语境" }],
      },
      signal: ac.signal,
      emit: (m) => out3.push(m),
    });

    expect(calls).toBe(2);
    expect(out1[0]!.type === "BATCH_RESULT" && out1[0]!.translations.b1).toBe("默认译文");
    expect(out2[0]!.type === "BATCH_RESULT" && out2[0]!.translations.b1).toBe("带术语表译文");
    expect(out3[0]!.type === "BATCH_RESULT" && out3[0]!.translations.b1).toBe("带术语表译文");
  });

  it("reports specific errors for unparseable batch output and immediately flags omitted items", async () => {
    const cache = new MemoryTestCache();
    const ac = new AbortController();

    // 1. Multi-item batch returning completely unparseable text -> BATCH_ERROR with "模型返回格式异常"
    const badFormatPipeline = new TranslationPipeline({
      cache,
      callModel: async () => "Sorry, I cannot comply with this format.",
    });
    const out1: PortServerMessage[] = [];
    await badFormatPipeline.handleBatch({
      requestId: "bad-fmt",
      items: [
        { id: "b1", text: "Paragraph one." },
        { id: "b2", text: "Paragraph two." },
      ],
      provider: TEST_PROVIDER,
      prompt: TEST_PROMPT,
      ctx: { targetLang: "zh-CN" },
      signal: ac.signal,
      emit: (m) => out1.push(m),
    });
    expect(out1).toEqual([
      {
        type: "BATCH_ERROR",
        requestId: "bad-fmt",
        itemIds: ["b1", "b2"],
        error: "模型返回格式异常",
      },
    ]);

    // 2. Partial omission inside a multi-subBatch run reports subErrors immediately on the partial message
    const secondBatchGate = createGate();
    const firstPartialEmitted = createGate();
    let callIdx = 0;
    const partialMissPipeline = new TranslationPipeline({
      cache: new MemoryTestCache(),
      callModel: async (_provider, messages) => {
        callIdx++;
        const payload = JSON.parse(messages[1]!.content) as { paragraphs: Record<string, string> };
        const ids = Object.keys(payload.paragraphs);
        if (callIdx === 1) {
          // Return only first item, omit second
          return JSON.stringify({ translations: { [ids[0]!]: "第一段译文" } });
        }
        await secondBatchGate.promise;
        return JSON.stringify({ translations: { [ids[0]!]: "第三段译文" } });
      },
    });

    const out2: PortServerMessage[] = [];
    const run = partialMissPipeline.handleBatch({
      requestId: "partial-miss",
      items: [
        { id: "m1", text: "Alpha ".repeat(8) },
        { id: "m2", text: "Beta ".repeat(8) },
        { id: "m3", text: "Gamma ".repeat(8) },
      ],
      // Force 2 subBatches: [m1, m2] and [m3]
      provider: { ...TEST_PROVIDER, maxBatchChars: 100, maxConcurrency: 2 },
      prompt: TEST_PROMPT,
      ctx: { targetLang: "zh-CN" },
      signal: ac.signal,
      emit: (m) => {
        out2.push(m);
        if (out2.length === 1) firstPartialEmitted.open();
      },
    });

    await firstPartialEmitted.promise;
    expect(out2[0]).toMatchObject({
      type: "BATCH_RESULT",
      requestId: "partial-miss",
      partial: true,
      translations: { m1: "第一段译文" },
      errors: { m2: "模型未返回该段译文" },
    });

    secondBatchGate.open();
    await run;
    expect(out2[1]).toMatchObject({
      type: "BATCH_RESULT",
      requestId: "partial-miss",
      translations: { m3: "第三段译文" },
    });
  });
});
