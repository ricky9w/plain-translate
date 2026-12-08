import type { MiddlewareHandler } from "hono";
import { sha256Hex } from "../crypto.js";
import { findActiveDeviceByTokenHash, touchDevice } from "../db.js";
import type { WorkerEnv } from "../env.js";

const TOUCH_INTERVAL_MS = 60 * 1000;

export interface AuthenticatedDevice {
  id: string;
  name: string;
}

export type AppVariables = {
  device: AuthenticatedDevice;
};

export const requireDeviceAuth: MiddlewareHandler<{
  Bindings: WorkerEnv;
  Variables: AppVariables;
}> = async (c, next) => {
  const auth = c.req.header("Authorization") ?? "";
  const match = /^Bearer\s+(.+)$/i.exec(auth.trim());
  if (!match?.[1]) {
    return c.json({ error: "Missing Bearer token" }, 401);
  }

  const tokenHash = await sha256Hex(match[1].trim());
  const device = await findActiveDeviceByTokenHash(c.env.DB, tokenHash);
  if (!device) {
    return c.json({ error: "Invalid or revoked device token" }, 401);
  }

  const now = Date.now();
  if (c.req.path !== "/api/sync/disconnect" && now - device.lastSeenAt >= TOUCH_INTERVAL_MS) {
    const touchPromise = touchDevice(c.env.DB, device.id, now).catch(() => {
      // Best-effort last_seen_at update
    });
    try {
      c.executionCtx.waitUntil(touchPromise);
    } catch {
      await touchPromise;
    }
  }

  c.set("device", { id: device.id, name: device.name });
  await next();
};
