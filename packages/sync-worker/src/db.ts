import type { DeviceSummary, PairPollResponse } from "@plain-translate/shared";
import {
  decryptJson,
  encryptJson,
  generateRandomToken,
  generateUserCode,
  normalizeUserCode,
  sha256Hex,
} from "./crypto.js";

export interface PairSessionRow {
  pair_id: string;
  user_code: string;
  device_name: string;
  status: "pending" | "approved" | "consumed";
  one_time_token: string | null;
  device_id: string | null;
  expires_at: number;
}

export interface SyncStateRow {
  id: number;
  revision: number;
  ciphertext: string;
  iv: string;
  updated_at: number;
  updated_by: string;
}

const PAIR_TTL_MS = 5 * 60 * 1000;
const TOKEN_PICKUP_TTL_MS = 5 * 60 * 1000;
const MAX_ACTIVE_PENDING = 20;
const ENCRYPTED_TOKEN_PREFIX = "enc1:";

async function sealOneTimeToken(token: string, encryptionKey: string): Promise<string> {
  const sealed = await encryptJson({ token }, encryptionKey);
  return `${ENCRYPTED_TOKEN_PREFIX}${JSON.stringify(sealed)}`;
}

async function unsealOneTimeToken(stored: string, encryptionKey: string): Promise<string | null> {
  if (!stored.startsWith(ENCRYPTED_TOKEN_PREFIX)) {
    return null;
  }
  try {
    const parsed = JSON.parse(stored.slice(ENCRYPTED_TOKEN_PREFIX.length)) as {
      ciphertext?: string;
      iv?: string;
    };
    if (typeof parsed.ciphertext !== "string" || typeof parsed.iv !== "string") {
      return null;
    }
    const decrypted = await decryptJson<{ token?: string }>(parsed.ciphertext, parsed.iv, encryptionKey);
    return typeof decrypted.token === "string" && decrypted.token.length > 0 ? decrypted.token : null;
  } catch {
    return null;
  }
}

export async function purgeExpiredPairSessions(db: D1Database, now = Date.now()): Promise<void> {
  await db.prepare("DELETE FROM pair_sessions WHERE expires_at <= ?").bind(now).run();
}

export async function countPendingPairSessions(db: D1Database, now = Date.now()): Promise<number> {
  const row = await db
    .prepare("SELECT COUNT(*) AS cnt FROM pair_sessions WHERE status = 'pending' AND expires_at > ?")
    .bind(now)
    .first<{ cnt: number }>();
  return Number(row?.cnt ?? 0);
}

export async function createPairSession(
  db: D1Database,
  deviceName: string,
  now = Date.now(),
): Promise<{ pairId: string; userCode: string; expiresAt: number } | { rateLimited: true }> {
  await purgeExpiredPairSessions(db, now);
  const activeCount = await countPendingPairSessions(db, now);
  if (activeCount >= MAX_ACTIVE_PENDING) {
    return { rateLimited: true };
  }

  const pairId = crypto.randomUUID();
  let userCode = generateUserCode();
  for (let attempt = 0; attempt < 5; attempt++) {
    const existing = await findPendingSessionByCode(db, userCode, now);
    if (!existing) break;
    userCode = generateUserCode();
  }
  const expiresAt = now + PAIR_TTL_MS;

  await db
    .prepare(
      `INSERT INTO pair_sessions (pair_id, user_code, device_name, status, one_time_token, device_id, expires_at)
       VALUES (?, ?, ?, 'pending', NULL, NULL, ?)`,
    )
    .bind(pairId, userCode, deviceName.slice(0, 80), expiresAt)
    .run();

  return { pairId, userCode, expiresAt };
}

export async function findPendingSessionByCode(
  db: D1Database,
  rawCode: string,
  now = Date.now(),
): Promise<PairSessionRow | null> {
  const userCode = normalizeUserCode(rawCode);
  if (!userCode) return null;
  const row = await db
    .prepare(
      `SELECT pair_id, user_code, device_name, status, one_time_token, device_id, expires_at
       FROM pair_sessions
       WHERE user_code = ? AND status = 'pending' AND expires_at > ?
       ORDER BY expires_at DESC
       LIMIT 1`,
    )
    .bind(userCode, now)
    .first<PairSessionRow>();
  return row ?? null;
}

export async function approvePairSessionByCode(
  db: D1Database,
  rawCode: string,
  encryptionKey: string,
  now = Date.now(),
): Promise<{ ok: true; deviceId: string; deviceName: string } | { ok: false; reason: string }> {
  const session = await findPendingSessionByCode(db, rawCode, now);
  if (!session) {
    return { ok: false, reason: "配对码无效或已过期，请在插件内重新发起配对。" };
  }

  const deviceId = crypto.randomUUID();
  const token = generateRandomToken("ptd_", 32);
  const sealedToken = await sealOneTimeToken(token, encryptionKey);
  const pickupExpiresAt = now + TOKEN_PICKUP_TTL_MS;

  const claimRes = await db
    .prepare(
      `UPDATE pair_sessions
       SET status = 'approved', one_time_token = ?, device_id = ?, expires_at = ?
       WHERE pair_id = ? AND status = 'pending' AND expires_at > ?`,
    )
    .bind(sealedToken, deviceId, pickupExpiresAt, session.pair_id, now)
    .run();

  if ((claimRes.meta.changes ?? 0) !== 1) {
    return { ok: false, reason: "该配对会话已被处理或已过期。" };
  }

  return { ok: true, deviceId, deviceName: session.device_name };
}

export async function pollPairSession(
  db: D1Database,
  pairId: string,
  encryptionKey: string,
  now = Date.now(),
): Promise<PairPollResponse> {
  const row = await db
    .prepare(
      `SELECT pair_id, user_code, device_name, status, one_time_token, device_id, expires_at
       FROM pair_sessions
       WHERE pair_id = ?`,
    )
    .bind(pairId)
    .first<PairSessionRow>();

  if (!row || row.status === "consumed") {
    return { status: "expired" };
  }

  if (row.expires_at <= now) {
    await db.prepare("DELETE FROM pair_sessions WHERE pair_id = ? AND expires_at <= ?").bind(pairId, now).run();
    return { status: "expired" };
  }

  if (row.status === "pending") {
    return { status: "pending", expiresAt: row.expires_at };
  }

  if (row.status === "approved" && row.one_time_token && row.device_id) {
    const token = await unsealOneTimeToken(row.one_time_token, encryptionKey);
    if (!token) {
      return { status: "expired" };
    }
    const tokenHash = await sha256Hex(token);

    // Atomically create the device row and consume the one-time token in a single D1 batch.
    const batchResults = await db.batch([
      db
        .prepare(
          `INSERT INTO devices (id, name, token_hash, created_at, last_seen_at, revoked_at)
           SELECT device_id, device_name, ?, ?, ?, NULL
           FROM pair_sessions
           WHERE pair_id = ? AND status = 'approved' AND expires_at > ?`,
        )
        .bind(tokenHash, now, now, pairId, now),
      db
        .prepare(
          `UPDATE pair_sessions
           SET status = 'consumed', one_time_token = NULL
           WHERE pair_id = ? AND status = 'approved' AND expires_at > ?`,
        )
        .bind(pairId, now),
    ]);

    const inserted = batchResults[0]?.meta?.changes ?? 0;
    const consumed = batchResults[1]?.meta?.changes ?? 0;
    if (inserted !== 1 || consumed !== 1) {
      return { status: "expired" };
    }

    return {
      status: "approved",
      token,
      deviceId: row.device_id,
      deviceName: row.device_name,
    };
  }

  return { status: "expired" };
}

export async function findActiveDeviceByTokenHash(
  db: D1Database,
  tokenHash: string,
): Promise<{ id: string; name: string; lastSeenAt: number } | null> {
  const row = await db
    .prepare("SELECT id, name, last_seen_at FROM devices WHERE token_hash = ? AND revoked_at IS NULL")
    .bind(tokenHash)
    .first<{ id: string; name: string; last_seen_at: number }>();
  if (!row) return null;
  return { id: row.id, name: row.name, lastSeenAt: row.last_seen_at };
}

export async function touchDevice(db: D1Database, deviceId: string, now = Date.now()): Promise<void> {
  await db.prepare("UPDATE devices SET last_seen_at = ? WHERE id = ?").bind(now, deviceId).run();
}

export async function listDevices(db: D1Database): Promise<DeviceSummary[]> {
  const res = await db
    .prepare("SELECT id, name, created_at, last_seen_at, revoked_at FROM devices ORDER BY created_at DESC")
    .all<{
      id: string;
      name: string;
      created_at: number;
      last_seen_at: number;
      revoked_at: number | null;
    }>();

  return (res.results ?? []).map((r) => ({
    id: r.id,
    name: r.name,
    createdAt: r.created_at,
    lastSeenAt: r.last_seen_at,
    revokedAt: r.revoked_at,
  }));
}

export async function revokeDevice(db: D1Database, deviceId: string, now = Date.now()): Promise<boolean> {
  const res = await db
    .prepare("UPDATE devices SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL")
    .bind(now, deviceId)
    .run();
  return (res.meta.changes ?? 0) > 0;
}

export async function getSyncStateRow(db: D1Database): Promise<SyncStateRow | null> {
  const row = await db
    .prepare("SELECT id, revision, ciphertext, iv, updated_at, updated_by FROM sync_state WHERE id = 1")
    .first<SyncStateRow>();
  return row ?? null;
}

export async function saveSyncStateOptimistic(
  db: D1Database,
  input: {
    baseRevision: number;
    ciphertext: string;
    iv: string;
    updatedAt: number;
    updatedBy: string;
  },
): Promise<{ ok: true; revision: number } | { ok: false; current: SyncStateRow }> {
  if (input.baseRevision === 0) {
    const insertRes = await db
      .prepare(
        `INSERT INTO sync_state (id, revision, ciphertext, iv, updated_at, updated_by)
         VALUES (1, 1, ?, ?, ?, ?)
         ON CONFLICT(id) DO NOTHING`,
      )
      .bind(input.ciphertext, input.iv, input.updatedAt, input.updatedBy)
      .run();

    if ((insertRes.meta.changes ?? 0) === 1) {
      return { ok: true, revision: 1 };
    }
    const current = await getSyncStateRow(db);
    if (!current) {
      throw new Error("Unexpected missing sync_state row after conflict");
    }
    return { ok: false, current };
  }

  const updateRes = await db
    .prepare(
      `UPDATE sync_state
       SET revision = revision + 1, ciphertext = ?, iv = ?, updated_at = ?, updated_by = ?
       WHERE id = 1 AND revision = ?`,
    )
    .bind(input.ciphertext, input.iv, input.updatedAt, input.updatedBy, input.baseRevision)
    .run();

  if ((updateRes.meta.changes ?? 0) === 1) {
    return { ok: true, revision: input.baseRevision + 1 };
  }

  const current = await getSyncStateRow(db);
  if (!current) {
    // Client sent baseRevision > 0 before any sync_state row existed; report conflict at revision 0.
    return {
      ok: false,
      current: {
        id: 1,
        revision: 0,
        ciphertext: "",
        iv: "",
        updated_at: 0,
        updated_by: "",
      },
    };
  }
  return { ok: false, current };
}
