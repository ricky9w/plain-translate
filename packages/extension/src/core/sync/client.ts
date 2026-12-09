import type {
  PairPollResponse,
  PairStartResponse,
  SyncConflictResponse,
  SyncPayload,
  SyncPushResponse,
  SyncSnapshotResponse,
} from "@plain-translate/shared";
import { normalizeBaseUrl } from "@plain-translate/shared";

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export class SyncApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly conflict?: SyncSnapshotResponse,
  ) {
    super(message);
    this.name = "SyncApiError";
  }
}

const SYNC_FETCH_TIMEOUT_MS = 15_000;

const defaultFetch: FetchLike = (input, init) => globalThis.fetch(input, init);

export function isSameOriginVerifyUrl(verifyUrl: string, expectedOrigin: string): boolean {
  try {
    const parsed = new URL(verifyUrl);
    return (
      (parsed.protocol === "https:" || parsed.protocol === "http:") &&
      parsed.origin === expectedOrigin
    );
  } catch {
    return false;
  }
}

export class SyncClient {
  private readonly baseUrl: string;
  private readonly expectedOrigin: string;
  private readonly fetchImpl: FetchLike;

  constructor(workerUrl: string, fetchImpl?: FetchLike) {
    this.baseUrl = normalizeBaseUrl(workerUrl);
    this.expectedOrigin = new URL(this.baseUrl).origin;
    this.fetchImpl =
      !fetchImpl || fetchImpl === globalThis.fetch ? defaultFetch : fetchImpl;
  }

  private async request(url: string, init?: RequestInit): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort(new DOMException("The operation timed out", "TimeoutError"));
    }, SYNC_FETCH_TIMEOUT_MS);
    try {
      const fetchFn = this.fetchImpl;
      return await fetchFn(url, { ...init, signal: controller.signal });
    } catch (err) {
      if (controller.signal.aborted) {
        throw new SyncApiError("同步服务请求超时，请检查网络后重试。", 408);
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  async startPairing(deviceName: string): Promise<PairStartResponse> {
    const res = await this.request(`${this.baseUrl}/api/pair/start`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ deviceName }),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new SyncApiError(`发起配对失败: HTTP ${res.status} ${text}`, res.status);
    }
    const data = (await res.json()) as Partial<PairStartResponse>;
    if (
      typeof data.pairId !== "string" ||
      !data.pairId.trim() ||
      typeof data.userCode !== "string" ||
      !data.userCode.trim() ||
      typeof data.verifyUrl !== "string" ||
      !isSameOriginVerifyUrl(data.verifyUrl, this.expectedOrigin) ||
      typeof data.expiresAt !== "number" ||
      !Number.isFinite(data.expiresAt)
    ) {
      throw new SyncApiError("同步服务返回的配对信息无效或包含非同源跳转地址。", 502);
    }
    return data as PairStartResponse;
  }

  async pollPairing(pairId: string): Promise<PairPollResponse> {
    const res = await this.request(`${this.baseUrl}/api/pair/poll`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ pairId }),
    });
    if (!res.ok) {
      throw new SyncApiError(`查询配对状态失败: HTTP ${res.status}`, res.status);
    }
    return (await res.json()) as PairPollResponse;
  }

  async pullSnapshot(
    token: string,
    sinceRevision?: number,
  ): Promise<{ unchanged: true } | { unchanged: false; snapshot: SyncSnapshotResponse }> {
    const qs = sinceRevision !== undefined ? `?since=${encodeURIComponent(String(sinceRevision))}` : "";
    const res = await this.request(`${this.baseUrl}/api/sync/snapshot${qs}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (res.status === 304) {
      return { unchanged: true };
    }
    if (!res.ok) {
      throw new SyncApiError(
        res.status === 401 ? "设备令牌无效或已被撤销，请重新配对。" : `拉取配置失败: HTTP ${res.status}`,
        res.status,
      );
    }
    const snapshot = (await res.json()) as SyncSnapshotResponse;
    return { unchanged: false, snapshot };
  }

  async pushSnapshot(
    token: string,
    baseRevision: number,
    payload: SyncPayload,
  ): Promise<SyncPushResponse> {
    const res = await this.request(`${this.baseUrl}/api/sync/snapshot`, {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ baseRevision, payload }),
    });

    if (res.status === 409) {
      const data = (await res.json()) as SyncConflictResponse;
      throw new SyncApiError(
        `远端已有更新版本 (r${data.remote.revision})，请先拉取或强制推送。`,
        409,
        data.remote,
      );
    }

    if (!res.ok) {
      throw new SyncApiError(
        res.status === 401 ? "设备令牌无效或已被撤销，请重新配对。" : `推送配置失败: HTTP ${res.status}`,
        res.status,
      );
    }

    return (await res.json()) as SyncPushResponse;
  }

  async disconnect(token: string): Promise<void> {
    await this.request(`${this.baseUrl}/api/sync/disconnect`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
    }).catch(() => {
      // Best-effort remote revoke on disconnect
    });
  }
}
