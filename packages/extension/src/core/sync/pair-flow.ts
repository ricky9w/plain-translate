import { DEFAULT_PROMPT_SOURCE, validateSyncPayload, type SyncPayload } from "@plain-translate/shared";
import type { PendingPairState, SyncMeta } from "../../shared/storage.js";
import type { SyncClient } from "./client.js";

export type FirstPullOutcome =
  | { status: "pulled"; revision: number }
  | { status: "empty_remote" }
  | { status: "skipped_local_non_empty"; remoteRevision: number }
  | { status: "failed"; error: string };

export type PairPollResult =
  | { status: "pending"; expiresAt: number }
  | { status: "approved"; deviceName: string; firstPull: FirstPullOutcome }
  | { status: "expired" };

function isDefaultOnlyPromptSources(sources: SyncPayload["promptSources"]): boolean {
  if (sources.length === 0) return true;
  if (sources.length !== 1) return false;
  const only = sources[0]!;
  return (
    only.id === DEFAULT_PROMPT_SOURCE.id &&
    only.owner === DEFAULT_PROMPT_SOURCE.owner &&
    only.repo === DEFAULT_PROMPT_SOURCE.repo &&
    only.branch === DEFAULT_PROMPT_SOURCE.branch &&
    only.pathPrefix === DEFAULT_PROMPT_SOURCE.pathPrefix &&
    !only.token
  );
}

export function isLocalConfigEmpty(config: SyncPayload): boolean {
  return (
    config.providers.length === 0 &&
    isDefaultOnlyPromptSources(config.promptSources) &&
    config.localPrompts.length === 0 &&
    typeof config.localGlossary !== "string"
  );
}

export interface PairFlowDeps {
  createClient: (workerUrl: string) => Pick<SyncClient, "pollPairing" | "pullSnapshot">;
  getPendingPair: () => Promise<PendingPairState | null>;
  setPendingPair: (state: PendingPairState | null) => Promise<void>;
  getSyncMeta: () => Promise<SyncMeta>;
  setSyncMeta: (meta: SyncMeta) => Promise<void>;
  getConfig: () => Promise<SyncPayload>;
  setConfig: (config: SyncPayload) => Promise<void>;
  now?: () => number;
  pollIntervalMs?: number;
}

export class BackgroundPairPoller {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private inFlight: Promise<PairPollResult> | null = null;
  private active = false;
  private readonly now: () => number;
  private readonly pollIntervalMs: number;

  constructor(private readonly deps: PairFlowDeps) {
    this.now = deps.now ?? (() => Date.now());
    this.pollIntervalMs = deps.pollIntervalMs ?? 2500;
  }

  start(): void {
    this.active = true;
    this.clearTimer();
    this.scheduleNext();
  }

  stop(): void {
    this.active = false;
    this.clearTimer();
  }

  async resumeIfPending(): Promise<void> {
    const pending = await this.deps.getPendingPair();
    if (!pending) {
      this.stop();
      return;
    }
    this.active = true;
    void this.tick();
  }

  pollOnce(): Promise<PairPollResult> {
    if (this.inFlight) {
      return this.inFlight;
    }
    const run = this.executePoll().finally(() => {
      this.inFlight = null;
    });
    this.inFlight = run;
    return run;
  }

  private clearTimer(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private scheduleNext(): void {
    if (!this.active) return;
    this.clearTimer();
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.tick();
    }, this.pollIntervalMs);
  }

  private async tick(): Promise<void> {
    if (!this.active) return;
    try {
      const result = await this.pollOnce();
      if (result.status === "pending") {
        this.scheduleNext();
      } else {
        this.stop();
      }
    } catch {
      // Transient network error while polling in background: keep retrying until expiry
      const pending = await this.deps.getPendingPair();
      if (pending && pending.expiresAt > this.now()) {
        this.scheduleNext();
      } else {
        this.stop();
      }
    }
  }

  private async executePoll(): Promise<PairPollResult> {
    const pending = await this.deps.getPendingPair();
    if (!pending || pending.expiresAt <= this.now()) {
      await this.deps.setPendingPair(null);
      this.stop();
      return { status: "expired" };
    }

    const client = this.deps.createClient(pending.workerUrl);
    const res = await client.pollPairing(pending.pairId);

    if (res.status === "pending") {
      return { status: "pending", expiresAt: res.expiresAt };
    }

    await this.deps.setPendingPair(null);
    this.stop();

    if (res.status === "expired") {
      return { status: "expired" };
    }

    const currentMeta = await this.deps.getSyncMeta();
    const connectedMeta: SyncMeta = {
      ...currentMeta,
      workerUrl: pending.workerUrl,
      deviceId: res.deviceId,
      deviceName: res.deviceName,
      deviceToken: res.token,
      revision: 0,
      lastSyncAt: null,
      lastError: null,
    };
    await this.deps.setSyncMeta(connectedMeta);

    const firstPull = await this.tryFirstPull(client, connectedMeta, res.token);
    return {
      status: "approved",
      deviceName: res.deviceName,
      firstPull,
    };
  }

  private async tryFirstPull(
    client: Pick<SyncClient, "pullSnapshot">,
    meta: SyncMeta,
    token: string,
  ): Promise<FirstPullOutcome> {
    try {
      const pulled = await client.pullSnapshot(token);
      if (pulled.unchanged || pulled.snapshot.revision === 0) {
        return { status: "empty_remote" };
      }

      const localConfig = await this.deps.getConfig();
      if (!isLocalConfigEmpty(localConfig)) {
        return {
          status: "skipped_local_non_empty",
          remoteRevision: pulled.snapshot.revision,
        };
      }

      const validated = validateSyncPayload(pulled.snapshot.payload);
      if (!validated) {
        return {
          status: "failed",
          error: "远端配置格式无效或版本不兼容，未覆盖本地配置。",
        };
      }

      await this.deps.setConfig(validated);
      await this.deps.setSyncMeta({
        ...meta,
        revision: pulled.snapshot.revision,
        lastSyncAt: this.now(),
        lastError: null,
      });
      return { status: "pulled", revision: pulled.snapshot.revision };
    } catch (err) {
      return {
        status: "failed",
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }
}
