const DB_NAME = "plain-translate-cache";
const STORE_NAME = "entries";
const DB_VERSION = 1;
const MAX_ENTRIES = 5000;
const DEFAULT_MEMORY_MAX_ENTRIES = 1000;
const TRIM_EVERY_N_WRITES = 50;
const PROMPT_HASH_CACHE_MAX = 64;

const textEncoder = new TextEncoder();
const promptHashCache = new Map<string, string>();

interface CacheRecord {
  key: string;
  value: string;
  touchedAt: number;
}

export interface TranslationCacheLike {
  get(key: string): Promise<string | null>;
  getMany(keys: string[]): Promise<Map<string, string>>;
  set(key: string, value: string): Promise<void>;
  setMany(entries: Array<[string, string]>): Promise<void>;
}

function bytesToHex(bytes: Uint8Array, limit = bytes.length): string {
  let hex = "";
  for (let i = 0; i < limit; i++) {
    hex += bytes[i]!.toString(16).padStart(2, "0");
  }
  return hex;
}

export async function computeCacheKey(input: {
  text: string;
  model: string;
  promptHash: string;
  targetLang: string;
}): Promise<string> {
  const raw = JSON.stringify([input.targetLang, input.model, input.promptHash, input.text]);
  const digest = await crypto.subtle.digest("SHA-256", textEncoder.encode(raw));
  return bytesToHex(new Uint8Array(digest));
}

export async function hashPromptBody(body: string): Promise<string> {
  const cached = promptHashCache.get(body);
  if (cached !== undefined) return cached;

  const digest = await crypto.subtle.digest("SHA-256", textEncoder.encode(body));
  const hex = bytesToHex(new Uint8Array(digest), 8);
  if (promptHashCache.size >= PROMPT_HASH_CACHE_MAX) {
    const oldest = promptHashCache.keys().next().value;
    if (oldest !== undefined) promptHashCache.delete(oldest);
  }
  promptHashCache.set(body, hex);
  return hex;
}

export class TranslationCache implements TranslationCacheLike {
  private dbPromise: Promise<IDBDatabase | null> | null = null;
  private readonly memoryLru = new Map<string, string>();
  private readonly memoryMaxEntries: number;
  private writesSinceTrim = 0;
  private trimInFlight = false;

  constructor(options?: { memoryMaxEntries?: number }) {
    this.memoryMaxEntries = Math.max(0, options?.memoryMaxEntries ?? DEFAULT_MEMORY_MAX_ENTRIES);
  }

  private memGet(key: string): string | undefined {
    if (this.memoryMaxEntries === 0) return undefined;
    const hit = this.memoryLru.get(key);
    if (hit !== undefined) {
      // Refresh recency in O(1)
      this.memoryLru.delete(key);
      this.memoryLru.set(key, hit);
    }
    return hit;
  }

  private memSet(key: string, value: string): void {
    if (this.memoryMaxEntries === 0) return;
    if (this.memoryLru.has(key)) {
      this.memoryLru.delete(key);
    } else if (this.memoryLru.size >= this.memoryMaxEntries) {
      const oldest = this.memoryLru.keys().next().value;
      if (oldest !== undefined) {
        this.memoryLru.delete(oldest);
      }
    }
    this.memoryLru.set(key, value);
  }

  private open(): Promise<IDBDatabase | null> {
    if (typeof indexedDB === "undefined") {
      return Promise.resolve(null);
    }
    if (this.dbPromise) return this.dbPromise;

    const promise = new Promise<IDBDatabase | null>((resolve) => {
      let settled = false;
      const finish = (db: IDBDatabase | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (!db && this.dbPromise === promise) {
          this.dbPromise = null;
        }
        resolve(db);
      };

      const timer = setTimeout(() => finish(null), 2000);

      try {
        const req = indexedDB.open(DB_NAME, DB_VERSION);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(STORE_NAME)) {
            const store = db.createObjectStore(STORE_NAME, { keyPath: "key" });
            store.createIndex("touchedAt", "touchedAt", { unique: false });
          }
        };
        req.onsuccess = () => {
          const db = req.result;
          db.onclose = () => {
            if (this.dbPromise === promise) {
              this.dbPromise = null;
            }
          };
          db.onversionchange = () => {
            if (this.dbPromise === promise) {
              this.dbPromise = null;
            }
            try {
              db.close();
            } catch {
              // Ignore already-closed database
            }
          };
          if (settled) {
            try {
              db.close();
            } catch {
              // Ignore close error after timeout
            }
            return;
          }
          finish(db);
        };
        req.onerror = () => finish(null);
        req.onblocked = () => finish(null);
      } catch {
        finish(null);
      }
    });

    this.dbPromise = promise;
    return promise;
  }

  async get(key: string): Promise<string | null> {
    const memHit = this.memGet(key);
    if (memHit !== undefined) return memHit;

    const map = await this.getMany([key]);
    return map.get(key) ?? null;
  }

  async getMany(keys: string[]): Promise<Map<string, string>> {
    const results = new Map<string, string>();
    if (keys.length === 0) return results;

    const missed: string[] = [];
    const seen = new Set<string>();
    for (const key of keys) {
      if (seen.has(key)) continue;
      seen.add(key);
      const memHit = this.memGet(key);
      if (memHit !== undefined) {
        results.set(key, memHit);
      } else {
        missed.push(key);
      }
    }

    if (missed.length === 0) return results;

    const db = await this.open();
    if (!db) return results;

    await new Promise<void>((resolve) => {
      try {
        const tx = db.transaction(STORE_NAME, "readonly");
        const store = tx.objectStore(STORE_NAME);
        for (const key of missed) {
          const req = store.get(key);
          req.onsuccess = () => {
            const row = req.result as CacheRecord | undefined;
            if (row?.value) {
              results.set(key, row.value);
              this.memSet(key, row.value);
            }
          };
        }
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
        tx.onabort = () => resolve();
      } catch {
        resolve();
      }
    });

    return results;
  }

  async set(key: string, value: string): Promise<void> {
    await this.setMany([[key, value]]);
  }

  async setMany(entries: Array<[string, string]>): Promise<void> {
    if (entries.length === 0) return;

    for (const [key, value] of entries) {
      this.memSet(key, value);
    }

    const db = await this.open();
    if (!db) return;

    const now = Date.now();
    await new Promise<void>((resolve) => {
      try {
        const tx = db.transaction(STORE_NAME, "readwrite");
        const store = tx.objectStore(STORE_NAME);
        for (const [key, value] of entries) {
          store.put({ key, value, touchedAt: now } satisfies CacheRecord);
        }
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
        tx.onabort = () => resolve();
      } catch {
        resolve();
      }
    });

    this.writesSinceTrim += entries.length;
    if (this.writesSinceTrim >= TRIM_EVERY_N_WRITES && !this.trimInFlight) {
      this.writesSinceTrim = 0;
      this.trimInFlight = true;
      void this.trimIfNeeded(db).finally(() => {
        this.trimInFlight = false;
      });
    }
  }

  private async trimIfNeeded(db: IDBDatabase): Promise<void> {
    const count = await new Promise<number>((resolve) => {
      try {
        const tx = db.transaction(STORE_NAME, "readonly");
        const req = tx.objectStore(STORE_NAME).count();
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => resolve(0);
      } catch {
        resolve(0);
      }
    });

    if (count <= MAX_ENTRIES) return;
    const toDelete = count - MAX_ENTRIES;

    await new Promise<void>((resolve) => {
      try {
        const tx = db.transaction(STORE_NAME, "readwrite");
        const idx = tx.objectStore(STORE_NAME).index("touchedAt");
        let deleted = 0;
        const cursorReq = idx.openCursor();
        cursorReq.onsuccess = () => {
          const cursor = cursorReq.result;
          if (!cursor || deleted >= toDelete) return;
          cursor.delete();
          deleted++;
          cursor.continue();
        };
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
        tx.onabort = () => resolve();
      } catch {
        resolve();
      }
    });
  }
}
