import {
  createDefaultSyncPayload,
  validateSyncPayload,
  type PairPollRequest,
  type PairStartRequest,
  type SyncPayload,
  type SyncPushRequest,
} from "@plain-translate/shared";
import { Hono } from "hono";
import {
  createAdminCookieToken,
  getAuthMode,
  readCookie,
  verifyAccessRequest,
  verifyAdminCookieToken,
  type FetchLike,
} from "./auth/access.js";
import { requireDeviceAuth, type AppVariables } from "./auth/device.js";
import { decryptJson, encryptJson, normalizeUserCode, timingSafeEqualStr } from "./crypto.js";
import {
  approvePairSessionByCode,
  createPairSession,
  findPendingSessionByCode,
  getSyncStateRow,
  listDevices,
  pollPairSession,
  revokeDevice,
  saveSyncStateOptimistic,
} from "./db.js";
import type { WorkerEnv } from "./env.js";
import { renderAdminPage, renderAdminUnlockPage, renderPairPage } from "./pages/html.js";

const ADMIN_COOKIE = "pt_admin_session";
const MAX_PAIR_BODY_BYTES = 4 * 1024;
const MAX_SYNC_BODY_BYTES = 512 * 1024;
const PAIR_START_IP_LIMIT = 8;
const PAIR_START_WINDOW_MS = 5 * 60 * 1000;
const PASSPHRASE_FAIL_LIMIT = 5;
const PASSPHRASE_WINDOW_MS = 15 * 60 * 1000;

interface RateBucket {
  count: number;
  resetAt: number;
}

class FixedWindowLimiter {
  private readonly buckets = new Map<string, RateBucket>();

  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
  ) {}

  private prune(now: number): void {
    if (this.buckets.size < 256) return;
    for (const [key, bucket] of this.buckets) {
      if (bucket.resetAt <= now) {
        this.buckets.delete(key);
      }
    }
  }

  isLimited(key: string, now = Date.now()): boolean {
    const bucket = this.buckets.get(key);
    if (!bucket || bucket.resetAt <= now) return false;
    return bucket.count >= this.limit;
  }

  record(key: string, now = Date.now()): boolean {
    this.prune(now);
    const bucket = this.buckets.get(key);
    if (!bucket || bucket.resetAt <= now) {
      this.buckets.set(key, { count: 1, resetAt: now + this.windowMs });
      return true;
    }
    if (bucket.count >= this.limit) {
      return false;
    }
    bucket.count += 1;
    return true;
  }

  reset(key: string): void {
    this.buckets.delete(key);
  }
}

function getClientIp(req: Request): string {
  const cfIp = req.headers.get("CF-Connecting-IP")?.trim();
  if (cfIp) return cfIp;
  const xff = req.headers.get("X-Forwarded-For")?.split(",")[0]?.trim();
  return xff || "unknown";
}

function isJsonContentType(req: Request): boolean {
  const ct = req.headers.get("Content-Type") ?? "";
  return /^application\/json\b/i.test(ct.trim());
}

async function readJsonBodyWithLimit<T>(
  req: Request,
  maxBytes: number,
): Promise<{ ok: true; data: T } | { ok: false; status: 400 | 413 | 415; error: string }> {
  if (!isJsonContentType(req)) {
    return { ok: false, status: 415, error: "Content-Type must be application/json" };
  }

  const contentLengthHeader = req.headers.get("Content-Length");
  if (contentLengthHeader) {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      return { ok: false, status: 413, error: "Payload too large" };
    }
  }

  let rawText: string;
  try {
    rawText = await req.text();
  } catch {
    return { ok: false, status: 400, error: "Invalid request body" };
  }

  const actualBytes = new TextEncoder().encode(rawText).byteLength;
  if (actualBytes > maxBytes) {
    return { ok: false, status: 413, error: "Payload too large" };
  }

  try {
    const parsed = JSON.parse(rawText) as T;
    if (typeof parsed !== "object" || parsed === null) {
      return { ok: false, status: 400, error: "Invalid JSON body" };
    }
    return { ok: true, data: parsed };
  } catch {
    return { ok: false, status: 400, error: "Invalid JSON body" };
  }
}

function htmlHeaders(): Record<string, string> {
  return {
    "Content-Security-Policy":
      "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
    "X-Frame-Options": "DENY",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "same-origin",
    "Cache-Control": "no-store",
    Pragma: "no-cache",
  };
}

function isSameOriginPost(req: Request): boolean {
  const expectedOrigin = new URL(req.url).origin;
  const origin = req.headers.get("Origin");
  const fetchSite = req.headers.get("Sec-Fetch-Site");
  if (!origin && !fetchSite) return false;
  if (fetchSite && fetchSite !== "same-origin") return false;
  if (origin) {
    if (origin === "null") {
      // Browsers with strict referrer suppression send Origin: null on same-origin form POSTs;
      // only allow when browser-enforced Sec-Fetch-Site explicitly confirms same-origin.
      return fetchSite === "same-origin";
    }
    if (origin !== expectedOrigin) return false;
  }
  return true;
}

export function createSyncApp(options?: { fetchImpl?: FetchLike }) {
  const app = new Hono<{ Bindings: WorkerEnv; Variables: AppVariables }>();
  const pairStartLimiter = new FixedWindowLimiter(PAIR_START_IP_LIMIT, PAIR_START_WINDOW_MS);
  const passphraseFailLimiter = new FixedWindowLimiter(PASSPHRASE_FAIL_LIMIT, PASSPHRASE_WINDOW_MS);

  // Enforce no-store caching and defensive headers across all endpoints
  app.use("*", async (c, next) => {
    await next();
    c.header("Cache-Control", "no-store");
    c.header("Pragma", "no-cache");
    c.header("X-Content-Type-Options", "nosniff");
    c.header("Referrer-Policy", "same-origin");
  });

  app.onError((err, c) => {
    console.error(
      JSON.stringify({
        message: "sync-worker unhandled error",
        path: c.req.path,
        error: err instanceof Error ? err.message : String(err),
      }),
    );
    return c.json({ error: "Internal server error" }, 500);
  });

  app.get("/health", (c) => {
    return c.json({ ok: true });
  });

  // --- Pairing API (called by extension, CF Access bypass recommended on /api/*) ---

  app.post("/api/pair/start", async (c) => {
    const ip = getClientIp(c.req.raw);
    if (!pairStartLimiter.record(ip)) {
      return c.json({ error: "Too many pairing requests from this IP. Please try again later." }, 429);
    }

    const parsed = await readJsonBodyWithLimit<Partial<PairStartRequest>>(c.req.raw, MAX_PAIR_BODY_BYTES);
    if (!parsed.ok) {
      return c.json({ error: parsed.error }, parsed.status);
    }
    const deviceName = typeof parsed.data.deviceName === "string" ? parsed.data.deviceName.trim() : "";
    if (!deviceName) {
      return c.json({ error: "deviceName is required" }, 400);
    }

    const result = await createPairSession(c.env.DB, deviceName);
    if ("rateLimited" in result) {
      return c.json({ error: "Too many active pairing sessions. Please wait a few minutes." }, 429);
    }

    const origin = new URL(c.req.url).origin;
    return c.json({
      pairId: result.pairId,
      userCode: result.userCode,
      verifyUrl: `${origin}/pair?code=${encodeURIComponent(result.userCode)}`,
      expiresAt: result.expiresAt,
    });
  });

  app.post("/api/pair/poll", async (c) => {
    if (!c.env.ENCRYPTION_KEY) {
      return c.json({ error: "Server missing ENCRYPTION_KEY" }, 500);
    }

    const parsed = await readJsonBodyWithLimit<Partial<PairPollRequest>>(c.req.raw, MAX_PAIR_BODY_BYTES);
    if (!parsed.ok) {
      return c.json({ error: parsed.error }, parsed.status);
    }
    const pairId = typeof parsed.data.pairId === "string" ? parsed.data.pairId.trim() : "";
    if (!pairId) {
      return c.json({ error: "pairId is required" }, 400);
    }

    const res = await pollPairSession(c.env.DB, pairId, c.env.ENCRYPTION_KEY);
    return c.json(res);
  });

  // --- Interactive Owner Approval & Device Admin (/pair & /admin protected by CF Access or passphrase) ---

  app.get("/pair", async (c) => {
    const authMode = getAuthMode(c.env);
    let email: string | undefined;

    if (authMode === "access") {
      const check = await verifyAccessRequest(c, options?.fetchImpl);
      if (!check.ok) {
        return c.text(check.message, check.status, htmlHeaders());
      }
      email = check.identity.email;
    }

    const rawCode = c.req.query("code") ?? "";
    const code = normalizeUserCode(rawCode);
    const pending = code ? await findPendingSessionByCode(c.env.DB, code) : null;

    return c.html(
      renderPairPage({
        authMode,
        email,
        code,
        deviceName: pending?.device_name,
      }),
      200,
      htmlHeaders(),
    );
  });

  app.post("/pair", async (c) => {
    if (!isSameOriginPost(c.req.raw)) {
      return c.text("Forbidden: cross-origin request rejected.", 403, htmlHeaders());
    }
    if (!c.env.ENCRYPTION_KEY) {
      return c.text("Server missing ENCRYPTION_KEY.", 500, htmlHeaders());
    }

    const authMode = getAuthMode(c.env);
    let email: string | undefined;

    if (authMode === "access") {
      const check = await verifyAccessRequest(c, options?.fetchImpl);
      if (!check.ok) {
        return c.text(check.message, check.status, htmlHeaders());
      }
      email = check.identity.email;
    }

    const form = await c.req.parseBody();
    const code = normalizeUserCode(typeof form.code === "string" ? form.code : "");

    if (authMode === "passphrase") {
      const ip = getClientIp(c.req.raw);
      if (passphraseFailLimiter.isLimited(ip)) {
        return c.html(
          renderPairPage({
            authMode,
            code,
            error: "口令尝试次数过多，请稍后再试。",
          }),
          429,
          htmlHeaders(),
        );
      }

      const secret = c.env.ADMIN_PASSPHRASE ?? "";
      const submitted = typeof form.passphrase === "string" ? form.passphrase : "";
      if (!secret || !(await timingSafeEqualStr(submitted, secret))) {
        passphraseFailLimiter.record(ip);
        return c.html(
          renderPairPage({
            authMode,
            code,
            error: "管理口令不正确或服务端未配置 ADMIN_PASSPHRASE。",
          }),
          401,
          htmlHeaders(),
        );
      }
      passphraseFailLimiter.reset(ip);
    }

    const approved = await approvePairSessionByCode(c.env.DB, code, c.env.ENCRYPTION_KEY);
    if (!approved.ok) {
      return c.html(
        renderPairPage({
          authMode,
          email,
          code,
          error: approved.reason,
        }),
        400,
        htmlHeaders(),
      );
    }

    return c.html(
      renderPairPage({
        authMode,
        email,
        code,
        approvedDevice: approved.deviceName,
      }),
      200,
      htmlHeaders(),
    );
  });

  app.get("/admin", async (c) => {
    const authMode = getAuthMode(c.env);
    let email: string | undefined;

    if (authMode === "access") {
      const check = await verifyAccessRequest(c, options?.fetchImpl);
      if (!check.ok) {
        return c.text(check.message, check.status, htmlHeaders());
      }
      email = check.identity.email;
    } else {
      const cookieVal = readCookie(c.req.header("Cookie"), ADMIN_COOKIE);
      const valid = await verifyAdminCookieToken(
        cookieVal,
        c.env.ADMIN_PASSPHRASE ?? "",
        c.env.ENCRYPTION_KEY,
      );
      if (!valid) {
        return c.html(renderAdminUnlockPage(), 200, htmlHeaders());
      }
    }

    const [devices, state] = await Promise.all([listDevices(c.env.DB), getSyncStateRow(c.env.DB)]);
    return c.html(
      renderAdminPage({
        authMode,
        email,
        revision: state?.revision ?? 0,
        updatedAt: state?.updated_at ?? null,
        devices,
      }),
      200,
      htmlHeaders(),
    );
  });

  app.post("/admin/unlock", async (c) => {
    if (!isSameOriginPost(c.req.raw)) {
      return c.text("Forbidden: cross-origin request rejected.", 403, htmlHeaders());
    }
    if (getAuthMode(c.env) !== "passphrase") {
      return c.redirect("/admin");
    }

    const ip = getClientIp(c.req.raw);
    if (passphraseFailLimiter.isLimited(ip)) {
      return c.html(renderAdminUnlockPage("口令尝试次数过多，请稍后再试"), 429, htmlHeaders());
    }

    const form = await c.req.parseBody();
    const submitted = typeof form.passphrase === "string" ? form.passphrase : "";
    const secret = c.env.ADMIN_PASSPHRASE ?? "";
    if (!secret || !(await timingSafeEqualStr(submitted, secret))) {
      passphraseFailLimiter.record(ip);
      return c.html(renderAdminUnlockPage("管理口令错误"), 401, htmlHeaders());
    }
    passphraseFailLimiter.reset(ip);

    const expiresAt = Date.now() + 60 * 60 * 1000;
    const token = await createAdminCookieToken(secret, expiresAt, c.env.ENCRYPTION_KEY);
    const isHttps = new URL(c.req.url).protocol === "https:";
    const cookieParts = [
      `${ADMIN_COOKIE}=${encodeURIComponent(token)}`,
      "Path=/admin",
      "HttpOnly",
      "SameSite=Strict",
      "Max-Age=3600",
    ];
    if (isHttps) cookieParts.push("Secure");

    return new Response(null, {
      status: 302,
      headers: {
        Location: "/admin",
        "Set-Cookie": cookieParts.join("; "),
        "Cache-Control": "no-store",
        Pragma: "no-cache",
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "same-origin",
      },
    });
  });

  app.post("/admin/revoke", async (c) => {
    if (!isSameOriginPost(c.req.raw)) {
      return c.text("Forbidden: cross-origin request rejected.", 403, htmlHeaders());
    }

    const authMode = getAuthMode(c.env);
    if (authMode === "access") {
      const check = await verifyAccessRequest(c, options?.fetchImpl);
      if (!check.ok) {
        return c.text(check.message, check.status, htmlHeaders());
      }
    } else {
      const cookieVal = readCookie(c.req.header("Cookie"), ADMIN_COOKIE);
      const valid = await verifyAdminCookieToken(
        cookieVal,
        c.env.ADMIN_PASSPHRASE ?? "",
        c.env.ENCRYPTION_KEY,
      );
      if (!valid) {
        return c.html(renderAdminUnlockPage("会话已过期，请重新验证"), 401, htmlHeaders());
      }
    }

    const form = await c.req.parseBody();
    const deviceId = typeof form.deviceId === "string" ? form.deviceId.trim() : "";
    if (deviceId) {
      await revokeDevice(c.env.DB, deviceId);
    }
    return c.redirect("/admin");
  });

  // --- Device-authenticated Sync API ---

  app.get("/api/sync/snapshot", requireDeviceAuth, async (c) => {
    if (!c.env.ENCRYPTION_KEY) {
      return c.json({ error: "Server missing ENCRYPTION_KEY" }, 500);
    }

    const sinceRaw = c.req.query("since");
    const sinceRev =
      sinceRaw !== undefined && /^\d+$/.test(sinceRaw) ? Number(sinceRaw) : undefined;
    const row = await getSyncStateRow(c.env.DB);

    if (!row) {
      if (sinceRev === 0) {
        return c.body(null, 304);
      }
      return c.json({
        revision: 0,
        updatedAt: 0,
        updatedBy: "",
        payload: createDefaultSyncPayload(),
      });
    }

    if (sinceRev !== undefined && Number.isFinite(sinceRev) && sinceRev === row.revision) {
      return c.body(null, 304);
    }

    const payload = await decryptJson<SyncPayload>(row.ciphertext, row.iv, c.env.ENCRYPTION_KEY);
    return c.json({
      revision: row.revision,
      updatedAt: row.updated_at,
      updatedBy: row.updated_by,
      payload,
    });
  });

  app.put("/api/sync/snapshot", requireDeviceAuth, async (c) => {
    if (!c.env.ENCRYPTION_KEY) {
      return c.json({ error: "Server missing ENCRYPTION_KEY" }, 500);
    }

    const parsed = await readJsonBodyWithLimit<Partial<SyncPushRequest>>(c.req.raw, MAX_SYNC_BODY_BYTES);
    if (!parsed.ok) {
      return c.json({ error: parsed.error }, parsed.status);
    }

    const baseRevision =
      typeof parsed.data.baseRevision === "number" &&
      Number.isInteger(parsed.data.baseRevision) &&
      parsed.data.baseRevision >= 0
        ? parsed.data.baseRevision
        : null;
    const payload = validateSyncPayload(parsed.data.payload);
    if (baseRevision === null || !payload) {
      return c.json({ error: "Invalid baseRevision or payload" }, 400);
    }

    const device = c.get("device");
    const now = Date.now();
    const { ciphertext, iv } = await encryptJson(payload, c.env.ENCRYPTION_KEY);
    const saved = await saveSyncStateOptimistic(c.env.DB, {
      baseRevision,
      ciphertext,
      iv,
      updatedAt: now,
      updatedBy: device.id,
    });

    if (!saved.ok) {
      const remotePayload =
        saved.current.revision > 0
          ? await decryptJson<SyncPayload>(saved.current.ciphertext, saved.current.iv, c.env.ENCRYPTION_KEY)
          : createDefaultSyncPayload();

      return c.json(
        {
          error: "conflict",
          remote: {
            revision: saved.current.revision,
            updatedAt: saved.current.updated_at,
            updatedBy: saved.current.updated_by,
            payload: remotePayload,
          },
        },
        409,
      );
    }

    return c.json({
      revision: saved.revision,
      updatedAt: now,
    });
  });

  app.post("/api/sync/disconnect", requireDeviceAuth, async (c) => {
    const device = c.get("device");
    await revokeDevice(c.env.DB, device.id);
    return c.json({ ok: true });
  });

  return app;
}
