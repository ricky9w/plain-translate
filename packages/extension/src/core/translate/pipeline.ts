import type {
  PortServerMessage,
  PromptItem,
  ProviderConfig,
  TranslateBatchItem,
  TranslationContext,
} from "@plain-translate/shared";
import { serializeGlossaryForCacheKey } from "../prompts/glossary.js";
import { buildChatMessages, packBatches, parseBatchTranslationResponse, type ChatMessage } from "./batcher.js";
import { computeCacheKey, hashPromptBody, type TranslationCacheLike } from "./cache.js";
import { callOpenAiCompatible } from "./client.js";

interface SemaphoreBucket {
  active: number;
  queue: Array<() => void>;
}

function createAbortError(): Error {
  const err = new Error("Aborted");
  err.name = "AbortError";
  return err;
}

/**
 * Shared per-provider semaphore enforcing `provider.maxConcurrency` across all concurrent
 * TRANSLATE_BATCH messages and tabs, with immediate cancellation on AbortSignal.
 */
export class ConcurrencyPool {
  private readonly buckets = new Map<string, SemaphoreBucket>();

  async run<T>(
    bucketKey: string,
    rawLimit: number,
    signal: AbortSignal,
    fn: () => Promise<T>,
  ): Promise<T> {
    const limit = Math.max(1, Math.floor(rawLimit) || 1);
    if (signal.aborted) {
      throw createAbortError();
    }

    let bucket = this.buckets.get(bucketKey);
    if (!bucket) {
      bucket = { active: 0, queue: [] };
      this.buckets.set(bucketKey, bucket);
    }

    await this.acquire(bucket, limit, signal);
    try {
      if (signal.aborted) {
        throw createAbortError();
      }
      return await fn();
    } finally {
      this.release(bucketKey, bucket, limit);
    }
  }

  private acquire(bucket: SemaphoreBucket, limit: number, signal: AbortSignal): Promise<void> {
    if (signal.aborted) {
      return Promise.reject(createAbortError());
    }
    if (bucket.active < limit) {
      bucket.active++;
      return Promise.resolve();
    }

    return new Promise<void>((resolve, reject) => {
      let settled = false;

      const onAbort = () => {
        if (settled) return;
        settled = true;
        const idx = bucket.queue.indexOf(grant);
        if (idx !== -1) bucket.queue.splice(idx, 1);
        reject(createAbortError());
      };

      const grant = () => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        if (signal.aborted) {
          this.drain(bucket, limit);
          reject(createAbortError());
          return;
        }
        bucket.active++;
        resolve();
      };

      signal.addEventListener("abort", onAbort, { once: true });
      bucket.queue.push(grant);
    });
  }

  private release(bucketKey: string, bucket: SemaphoreBucket, limit: number): void {
    bucket.active = Math.max(0, bucket.active - 1);
    this.drain(bucket, limit);
    if (bucket.active === 0 && bucket.queue.length === 0) {
      this.buckets.delete(bucketKey);
    }
  }

  private drain(bucket: SemaphoreBucket, limit: number): void {
    while (bucket.active < limit && bucket.queue.length > 0) {
      const next = bucket.queue.shift()!;
      next();
    }
  }
}

export type CallModelFn = (
  provider: ProviderConfig,
  messages: ChatMessage[],
  options: { temperature?: number; signal?: AbortSignal },
) => Promise<string>;

export interface TranslationPipelineDeps {
  cache: TranslationCacheLike;
  callModel?: CallModelFn;
  concurrencyPool?: ConcurrencyPool;
}

export interface HandleBatchInput {
  requestId: string;
  items: TranslateBatchItem[];
  provider: ProviderConfig;
  prompt: PromptItem;
  ctx: TranslationContext;
  signal: AbortSignal;
  emit: (msg: PortServerMessage) => void;
}

interface DeferredTranslation {
  promise: Promise<string | null>;
  resolve: (value: string | null) => void;
  settled: boolean;
}

function createDeferred(): DeferredTranslation {
  let resolveFn!: (value: string | null) => void;
  const promise = new Promise<string | null>((resolve) => {
    resolveFn = resolve;
  });
  const deferred: DeferredTranslation = {
    promise,
    settled: false,
    resolve(value: string | null) {
      if (deferred.settled) return;
      deferred.settled = true;
      resolveFn(value);
    },
  };
  return deferred;
}

export class TranslationPipeline {
  private readonly cache: TranslationCacheLike;
  private readonly callModel: CallModelFn;
  private readonly pool: ConcurrencyPool;
  private readonly inFlightByKey = new Map<string, Promise<string | null>>();

  constructor(deps: TranslationPipelineDeps) {
    this.cache = deps.cache;
    this.callModel = deps.callModel ?? ((provider, messages, opts) => callOpenAiCompatible(provider, messages, opts));
    this.pool = deps.concurrencyPool ?? new ConcurrencyPool();
  }

  async handleBatch(input: HandleBatchInput): Promise<void> {
    const { requestId, items, provider, prompt, ctx, signal, emit } = input;
    if (signal.aborted || items.length === 0) return;

    const glossarySig = ctx.glossaryEntries?.length
      ? serializeGlossaryForCacheKey(ctx.glossaryEntries)
      : "";
    const promptHash = await hashPromptBody(
      glossarySig ? `${prompt.body}\n\0${glossarySig}` : prompt.body,
    );
    if (signal.aborted) return;

    // 1. Compute all cache keys in parallel & deduplicate identical texts within the batch
    const keyedItems = await Promise.all(
      items.map(async (item) => ({
        item,
        key: await computeCacheKey({
          text: item.text,
          model: provider.model,
          promptHash,
          targetLang: ctx.targetLang,
        }),
      })),
    );
    if (signal.aborted) return;

    const idsByKey = new Map<string, string[]>();
    const sampleByKey = new Map<string, TranslateBatchItem>();
    const uniqueKeys: string[] = [];

    for (const { item, key } of keyedItems) {
      let ids = idsByKey.get(key);
      if (!ids) {
        ids = [];
        idsByKey.set(key, ids);
        sampleByKey.set(key, item);
        uniqueKeys.push(key);
      }
      ids.push(item.id);
    }

    // 2. Single batched cache lookup (memory LRU + 1 IndexedDB readonly tx)
    const cachedMap = await this.cache.getMany(uniqueKeys);
    if (signal.aborted) return;

    const cachedTranslations: Record<string, string> = {};
    const inFlightWaiters: Array<{ key: string; promise: Promise<string | null> }> = [];
    const uncachedKeys: string[] = [];

    for (const key of uniqueKeys) {
      const hit = cachedMap.get(key);
      if (hit !== undefined) {
        for (const id of idsByKey.get(key)!) {
          cachedTranslations[id] = hit;
        }
        continue;
      }
      const existing = this.inFlightByKey.get(key);
      if (existing) {
        inFlightWaiters.push({ key, promise: existing });
      } else {
        uncachedKeys.push(key);
      }
    }

    let deliveredCount = 0;
    let emittedPartial = false;
    let firstError: string | null = null;
    const allFailedIds: string[] = [];

    const cachedCount = Object.keys(cachedTranslations).length;
    if (cachedCount > 0) {
      if (inFlightWaiters.length === 0 && uncachedKeys.length === 0) {
        emit({
          type: "BATCH_RESULT",
          requestId,
          translations: cachedTranslations,
          targetLang: ctx.targetLang,
        });
        return;
      }
      // Stream cache hits immediately without waiting for LLM calls
      emit({
        type: "BATCH_RESULT",
        requestId,
        translations: cachedTranslations,
        targetLang: ctx.targetLang,
        partial: true,
      });
      deliveredCount += cachedCount;
      emittedPartial = true;
    }

    const bucketKey = provider.id || provider.baseUrl;
    let pendingWork = 0;

    const completeUnit = (
      unitTranslations: Record<string, string>,
      unitErrors: Record<string, string>,
    ) => {
      pendingWork--;
      if (signal.aborted) return;

      const transCount = Object.keys(unitTranslations).length;
      const hasErrors = Object.keys(unitErrors).length > 0;

      if (pendingWork > 0) {
        if (transCount > 0 || hasErrors) {
          emit({
            type: "BATCH_RESULT",
            requestId,
            translations: unitTranslations,
            targetLang: ctx.targetLang,
            ...(hasErrors ? { errors: unitErrors } : {}),
            partial: true,
          });
          deliveredCount += transCount;
          emittedPartial = true;
        }
        return;
      }

      // Final unit: close out the request with a single terminal message
      if (deliveredCount + transCount > 0 || emittedPartial) {
        emit({
          type: "BATCH_RESULT",
          requestId,
          translations: unitTranslations,
          targetLang: ctx.targetLang,
          ...(hasErrors ? { errors: unitErrors } : {}),
        });
      } else {
        emit({
          type: "BATCH_ERROR",
          requestId,
          itemIds: allFailedIds.length > 0 ? allFailedIds : items.map((i) => i.id),
          error: firstError ?? "翻译请求失败",
        });
      }
    };

    const claimKeys = (keys: string[]) => {
      const ownedItems: TranslateBatchItem[] = [];
      const keyBySampleId = new Map<string, string>();
      const deferredByKey = new Map<string, DeferredTranslation>();
      const joinedWaiters: Array<{ key: string; promise: Promise<string | null> }> = [];

      for (const key of keys) {
        const existing = this.inFlightByKey.get(key);
        if (existing) {
          joinedWaiters.push({ key, promise: existing });
          continue;
        }
        const sample = sampleByKey.get(key)!;
        ownedItems.push(sample);
        keyBySampleId.set(sample.id, key);
        const d = createDeferred();
        deferredByKey.set(key, d);
        this.inFlightByKey.set(key, d.promise);
      }

      const subBatches = packBatches(ownedItems, provider.maxBatchChars, 12);
      return { subBatches, keyBySampleId, deferredByKey, joinedWaiters };
    };

    const runSubBatches = async (
      subBatches: TranslateBatchItem[][],
      keyBySampleId: Map<string, string>,
      deferredByKey: Map<string, DeferredTranslation>,
    ): Promise<void> => {
      const releaseBatchDeferreds = (
        batch: TranslateBatchItem[],
        resolved?: Map<string, string>,
      ) => {
        for (const item of batch) {
          const key = keyBySampleId.get(item.id);
          if (!key) continue;
          const d = deferredByKey.get(key);
          if (!d) continue;
          const val = resolved?.get(item.id) ?? null;
          d.resolve(val);
          if (this.inFlightByKey.get(key) === d.promise) {
            this.inFlightByKey.delete(key);
          }
        }
      };

      await Promise.all(
        subBatches.map(async (batch) => {
          const subTranslations: Record<string, string> = {};
          const subErrors: Record<string, string> = {};

          try {
            const content = await this.pool.run(
              bucketKey,
              provider.maxConcurrency,
              signal,
              async () => {
                const chatMessages = buildChatMessages(prompt, ctx, batch);
                return await this.callModel(provider, chatMessages, {
                  temperature: prompt.temperature ?? provider.temperature,
                  signal,
                });
              },
            );

            const parsed = parseBatchTranslationResponse(
              content,
              batch.map((b) => b.id),
            );
            releaseBatchDeferreds(batch, parsed);

            const toSave: Array<[string, string]> = [];
            const missingReason =
              parsed.size === 0 ? "模型返回格式异常" : "模型未返回该段译文";
            if (!firstError && parsed.size < batch.length) {
              firstError = missingReason;
            }
            for (const item of batch) {
              const key = keyBySampleId.get(item.id)!;
              const ids = idsByKey.get(key)!;
              const val = parsed.get(item.id);
              if (val) {
                toSave.push([key, val]);
                for (const id of ids) {
                  subTranslations[id] = val;
                }
              } else {
                for (const id of ids) {
                  allFailedIds.push(id);
                  subErrors[id] = missingReason;
                }
              }
            }
            if (toSave.length > 0) {
              void this.cache.setMany(toSave);
            }
          } catch (err) {
            releaseBatchDeferreds(batch);
            if (signal.aborted) {
              pendingWork--;
              return;
            }
            const errMsg = err instanceof Error ? err.message : String(err);
            if (!firstError) {
              firstError = errMsg;
            }
            for (const item of batch) {
              const key = keyBySampleId.get(item.id)!;
              for (const id of idsByKey.get(key)!) {
                allFailedIds.push(id);
                subErrors[id] = errMsg;
              }
            }
          }

          completeUnit(subTranslations, subErrors);
        }),
      );
    };

    const runWaiterWave = async (
      waiters: Array<{ key: string; promise: Promise<string | null> }>,
    ): Promise<void> => {
      const settled = await Promise.all(
        waiters.map(async ({ key, promise }) => ({
          key,
          value: await promise.catch(() => null),
        })),
      );
      if (signal.aborted) {
        pendingWork--;
        return;
      }

      const coalescedTranslations: Record<string, string> = {};
      const fallbackKeys: string[] = [];

      for (const { key, value } of settled) {
        if (value && value.trim()) {
          for (const id of idsByKey.get(key)!) {
            coalescedTranslations[id] = value;
          }
        } else {
          // Owner aborted or failed -> safely fall back to translating it ourselves
          fallbackKeys.push(key);
        }
      }

      if (fallbackKeys.length === 0) {
        completeUnit(coalescedTranslations, {});
        return;
      }

      // Synchronously claim fallback keys & add their units BEFORE completing this wave
      const fb = claimKeys(fallbackKeys);
      pendingWork += fb.subBatches.length + (fb.joinedWaiters.length > 0 ? 1 : 0);
      completeUnit(coalescedTranslations, {});

      const fallbackRuns: Array<Promise<void>> = [];
      if (fb.subBatches.length > 0) {
        fallbackRuns.push(runSubBatches(fb.subBatches, fb.keyBySampleId, fb.deferredByKey));
      }
      if (fb.joinedWaiters.length > 0) {
        fallbackRuns.push(runWaiterWave(fb.joinedWaiters));
      }
      await Promise.all(fallbackRuns);
    };

    // 3. Synchronously register our own uncached keys BEFORE any await (strictly disjoint from
    //    inFlightWaiters -> DAG order, zero deadlock) so own LLM work runs in parallel with waiters.
    const initial = claimKeys(uncachedKeys);
    const allInitialWaiters =
      initial.joinedWaiters.length > 0
        ? inFlightWaiters.concat(initial.joinedWaiters)
        : inFlightWaiters;

    pendingWork = initial.subBatches.length + (allInitialWaiters.length > 0 ? 1 : 0);
    if (pendingWork === 0) {
      if (emittedPartial && !signal.aborted) {
        emit({
          type: "BATCH_RESULT",
          requestId,
          translations: {},
          targetLang: ctx.targetLang,
        });
      }
      return;
    }

    const parallelBranches: Array<Promise<void>> = [];
    if (initial.subBatches.length > 0) {
      parallelBranches.push(
        runSubBatches(initial.subBatches, initial.keyBySampleId, initial.deferredByKey),
      );
    }
    if (allInitialWaiters.length > 0) {
      parallelBranches.push(runWaiterWave(allInitialWaiters));
    }

    await Promise.all(parallelBranches);
  }
}
