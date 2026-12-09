import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { resolve } from "node:path";
import { createDefaultSyncPayload } from "@plain-translate/shared";
import { describe, expect, it } from "vitest";
import { createSyncApp } from "../src/app.js";
import { clearJwksCache, verifyAccessJwt } from "../src/auth/access.js";
import { bytesToBase64Url, decryptJson, encryptJson } from "../src/crypto.js";
import { approvePairSessionByCode, createPairSession, listDevices, pollPairSession } from "../src/db.js";
import type { WorkerEnv } from "../src/env.js";

function createSqliteD1(sqlMigration: string): D1Database {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(sqlMigration);

  const makeStmt = (sql: string, params: unknown[] = []) => ({
    bind(...args: unknown[]) {
      return makeStmt(sql, args);
    },
    async first<T = Record<string, unknown>>(colName?: string): Promise<T | null> {
      const stmt = sqlite.prepare(sql);
      const row = stmt.get(...(params as never[])) as Record<string, unknown> | undefined;
      if (!row) return null;
      if (colName) return (row[colName] as T) ?? null;
      return row as T;
    },
    async all<T = Record<string, unknown>>() {
      const stmt = sqlite.prepare(sql);
      const rows = stmt.all(...(params as never[])) as T[];
      return { results: rows, success: true, meta: { duration: 0 } };
    },
    async run() {
      const stmt = sqlite.prepare(sql);
      const res = stmt.run(...(params as never[]));
      return {
        results: [],
        success: true,
        meta: {
          duration: 0,
          changes: Number(res.changes),
          last_row_id: Number(res.lastInsertRowid),
          changed_db: Number(res.changes) > 0,
          size_after: 0,
          rows_read: 0,
          rows_written: Number(res.changes),
        },
      };
    },
    async raw() {
      return [];
    },
  });

  return {
    prepare(sql: string) {
      return makeStmt(sql) as unknown as D1PreparedStatement;
    },
    async batch<T = unknown>(stmts: D1PreparedStatement[]): Promise<D1Result<T>[]> {
      sqlite.exec("BEGIN");
      try {
        const results: D1Result<T>[] = [];
        for (const stmt of stmts) {
          results.push((await stmt.run()) as unknown as D1Result<T>);
        }
        sqlite.exec("COMMIT");
        return results;
      } catch (err) {
        sqlite.exec("ROLLBACK");
        throw err;
      }
    },
    async exec(sql: string) {
      sqlite.exec(sql);
      return { count: 1, duration: 0 };
    },
    async dump() {
      return new ArrayBuffer(0);
    },
  } as unknown as D1Database;
}

function makeTestEncryptionKey(): string {
  const raw = new Uint8Array(32);
  for (let i = 0; i < 32; i++) raw[i] = i + 1;
  return btoa(String.fromCharCode(...raw));
}

async function generateRsaJwtPair(aud: string, iss: string, email = "owner@example.com", expOffsetSec = 3600) {
  const kp = (await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;

  const publicJwk = (await crypto.subtle.exportKey("jwk", kp.publicKey)) as JsonWebKey & {
    kid?: string;
    alg?: string;
    use?: string;
  };
  publicJwk.kid = "test-kid-1";
  publicJwk.alg = "RS256";
  publicJwk.use = "sig";

  const nowSec = Math.floor(Date.now() / 1000);
  const signJwt = async (overrides: Record<string, unknown> = {}) => {
    const header = bytesToBase64Url(
      new TextEncoder().encode(JSON.stringify({ alg: "RS256", typ: "JWT", kid: "test-kid-1" })),
    );
    const payload = bytesToBase64Url(
      new TextEncoder().encode(
        JSON.stringify({
          aud: [aud],
          iss,
          email,
          sub: "user-123",
          iat: nowSec,
          nbf: nowSec - 10,
          exp: nowSec + expOffsetSec,
          ...overrides,
        }),
      ),
    );
    const sigBuf = await crypto.subtle.sign(
      "RSASSA-PKCS1-v1_5",
      kp.privateKey,
      new TextEncoder().encode(`${header}.${payload}`),
    );
    const sig = bytesToBase64Url(new Uint8Array(sigBuf));
    return `${header}.${payload}.${sig}`;
  };

  return { publicJwk, signJwt };
}

const migrationSql = readFileSync(resolve(import.meta.dirname, "../migrations/0001_init.sql"), "utf8");

describe("sync-worker crypto & Access JWT", () => {
  it("encrypts and decrypts JSON with AES-256-GCM and rejects wrong key or tampered data", async () => {
    const key = makeTestEncryptionKey();
    const { ciphertext, iv } = await encryptJson({ secret: "sk-123" }, key);
    const dec = await decryptJson<{ secret: string }>(ciphertext, iv, key);
    expect(dec.secret).toBe("sk-123");

    const wrongKey = btoa(String.fromCharCode(...new Uint8Array(32).fill(9)));
    await expect(decryptJson(ciphertext, iv, wrongKey)).rejects.toThrow();

    const tampered = `${ciphertext.slice(0, -4)}AAAA`;
    await expect(decryptJson(tampered, iv, key)).rejects.toThrow();
  });

  it("verifies RS256 Cloudflare Access JWT and rejects expired or wrong audience", async () => {
    clearJwksCache();
    const teamDomain = "myteam.cloudflareaccess.com";
    const aud = "aud-12345";
    const { publicJwk, signJwt } = await generateRsaJwtPair(aud, `https://${teamDomain}`);

    const fetchImpl = async () =>
      new Response(JSON.stringify({ keys: [publicJwk] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });

    const validJwt = await signJwt();
    const verified = await verifyAccessJwt(validJwt, { teamDomain, aud, fetchImpl });
    expect(verified.email).toBe("owner@example.com");

    const expiredJwt = await signJwt({ exp: Math.floor(Date.now() / 1000) - 300 });
    await expect(verifyAccessJwt(expiredJwt, { teamDomain, aud, fetchImpl })).rejects.toThrow(/expired/);

    const wrongAudJwt = await signJwt({ aud: ["other-aud"] });
    await expect(verifyAccessJwt(wrongAudJwt, { teamDomain, aud, fetchImpl })).rejects.toThrow(/audience/);
  });
});

describe("sync-worker end-to-end API", () => {
  it("runs CF Access pairing, one-time token delivery, encrypted optimistic sync, and device revocation", async () => {
    clearJwksCache();
    const teamDomain = "owner.cloudflareaccess.com";
    const aud = "test-aud";
    const { publicJwk, signJwt } = await generateRsaJwtPair(aud, `https://${teamDomain}`);
    const accessJwt = await signJwt();

    const app = createSyncApp({
      fetchImpl: async () =>
        new Response(JSON.stringify({ keys: [publicJwk] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
    });

    const env: WorkerEnv = {
      DB: createSqliteD1(migrationSql),
      AUTH_MODE: "access",
      CF_ACCESS_TEAM_DOMAIN: teamDomain,
      CF_ACCESS_AUD: aud,
      ENCRYPTION_KEY: makeTestEncryptionKey(),
      ADMIN_PASSPHRASE: "",
    };

    // 1. Start pairing
    const startRes = await app.request(
      "https://sync.example.com/api/pair/start",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ deviceName: "MacBook Chrome" }),
      },
      env,
    );
    expect(startRes.status).toBe(200);
    const startData = (await startRes.json()) as {
      pairId: string;
      userCode: string;
      verifyUrl: string;
    };
    expect(startData.userCode).toMatch(/^[A-Z0-9]{3}-[A-Z0-9]{3}$/);

    // 2. Unauthenticated GET /pair fails
    const unauthPair = await app.request(`https://sync.example.com/pair?code=${startData.userCode}`, {}, env);
    expect(unauthPair.status).toBe(401);

    // 3. Cross-origin CSRF POST /pair must be rejected even with valid CF Access JWT
    const form = new URLSearchParams({ code: startData.userCode });
    const csrfApproveRes = await app.request(
      "https://sync.example.com/pair",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Origin: "https://evil.example",
          "Sec-Fetch-Site": "cross-site",
          "Cf-Access-Jwt-Assertion": accessJwt,
        },
        body: form.toString(),
      },
      env,
    );
    expect(csrfApproveRes.status).toBe(403);

    // Approve via same-origin POST with CF Access JWT
    const approveRes = await app.request(
      "https://sync.example.com/pair",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Origin: "https://sync.example.com",
          "Sec-Fetch-Site": "same-origin",
          "Cf-Access-Jwt-Assertion": accessJwt,
        },
        body: form.toString(),
      },
      env,
    );
    expect(approveRes.status).toBe(200);
    expect(await approveRes.text()).toContain("已批准设备");

    // 4. Poll gets one-time token; second poll returns expired/consumed
    const poll1 = await app.request(
      "https://sync.example.com/api/pair/poll",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ pairId: startData.pairId }),
      },
      env,
    );
    expect(poll1.status).toBe(200);
    const pollData1 = (await poll1.json()) as { status: string; token: string; deviceId: string };
    expect(pollData1.status).toBe("approved");
    expect(pollData1.token.startsWith("ptd_")).toBe(true);

    const poll2 = await app.request(
      "https://sync.example.com/api/pair/poll",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ pairId: startData.pairId }),
      },
      env,
    );
    expect((await poll2.json()) as { status: string }).toEqual({ status: "expired" });

    // 5. Pull initial empty snapshot (rev 0)
    const snap0 = await app.request(
      "https://sync.example.com/api/sync/snapshot",
      {
        headers: { Authorization: `Bearer ${pollData1.token}` },
      },
      env,
    );
    expect(snap0.status).toBe(200);
    expect((await snap0.json()) as { revision: number }).toMatchObject({ revision: 0 });

    // 6. Push rev 0 -> 1
    const payload1 = createDefaultSyncPayload();
    payload1.providers.push({
      id: "openai-1",
      name: "OpenAI",
      baseUrl: "https://api.openai.com/v1",
      apiKey: "sk-super-secret",
      model: "gpt-4o-mini",
      maxConcurrency: 3,
      maxBatchChars: 2000,
    });
    payload1.activeProviderId = "openai-1";

    const push1 = await app.request(
      "https://sync.example.com/api/sync/snapshot",
      {
        method: "PUT",
        headers: {
          Authorization: `Bearer ${pollData1.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ baseRevision: 0, payload: payload1 }),
      },
      env,
    );
    expect(push1.status).toBe(200);
    expect((await push1.json()) as { revision: number }).toMatchObject({ revision: 1 });

    // 7. Conditional GET with since=1 returns 304; full GET returns decrypted API key
    const notMod = await app.request(
      "https://sync.example.com/api/sync/snapshot?since=1",
      {
        headers: { Authorization: `Bearer ${pollData1.token}` },
      },
      env,
    );
    expect(notMod.status).toBe(304);

    const snap1 = await app.request(
      "https://sync.example.com/api/sync/snapshot",
      {
        headers: { Authorization: `Bearer ${pollData1.token}` },
      },
      env,
    );
    const snap1Data = (await snap1.json()) as { revision: number; payload: typeof payload1 };
    expect(snap1Data.revision).toBe(1);
    expect(snap1Data.payload.providers[0]?.apiKey).toBe("sk-super-secret");

    // Verify D1 stored ciphertext does not contain plaintext API key
    const rawRow = await env.DB.prepare("SELECT ciphertext FROM sync_state WHERE id = 1").first<{
      ciphertext: string;
    }>();
    expect(rawRow?.ciphertext).not.toContain("sk-super-secret");

    // 8. Stale baseRevision triggers 409 Conflict with remote state
    const conflictRes = await app.request(
      "https://sync.example.com/api/sync/snapshot",
      {
        method: "PUT",
        headers: {
          Authorization: `Bearer ${pollData1.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ baseRevision: 0, payload: createDefaultSyncPayload() }),
      },
      env,
    );
    expect(conflictRes.status).toBe(409);
    const conflictBody = (await conflictRes.json()) as { error: string; remote: { revision: number } };
    expect(conflictBody.error).toBe("conflict");
    expect(conflictBody.remote.revision).toBe(1);

    // 9. Cross-origin CSRF POST /admin/revoke must be rejected
    const revokeForm = new URLSearchParams({ deviceId: pollData1.deviceId });
    const csrfRevokeRes = await app.request(
      "https://sync.example.com/admin/revoke",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Origin: "https://evil.example",
          "Cf-Access-Jwt-Assertion": accessJwt,
        },
        body: revokeForm.toString(),
      },
      env,
    );
    expect(csrfRevokeRes.status).toBe(403);

    // Same-origin revoke in /admin -> token becomes 401
    const revokeRes = await app.request(
      "https://sync.example.com/admin/revoke",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Origin: "https://sync.example.com",
          "Cf-Access-Jwt-Assertion": accessJwt,
        },
        body: revokeForm.toString(),
      },
      env,
    );
    expect(revokeRes.status).toBe(302);

    const afterRevoke = await app.request(
      "https://sync.example.com/api/sync/snapshot",
      {
        headers: { Authorization: `Bearer ${pollData1.token}` },
      },
      env,
    );
    expect(afterRevoke.status).toBe(401);
  });

  it("supports passphrase fallback mode when AUTH_MODE=passphrase", async () => {
    const app = createSyncApp();
    const env: WorkerEnv = {
      DB: createSqliteD1(migrationSql),
      AUTH_MODE: "passphrase",
      CF_ACCESS_TEAM_DOMAIN: "",
      CF_ACCESS_AUD: "",
      ENCRYPTION_KEY: makeTestEncryptionKey(),
      ADMIN_PASSPHRASE: "correct-horse-battery",
    };

    const startRes = await app.request(
      "https://sync.example.com/api/pair/start",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ deviceName: "iPhone Safari" }),
      },
      env,
    );
    const { userCode } = (await startRes.json()) as { userCode: string };

    const wrongApprove = await app.request(
      "https://sync.example.com/pair",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Origin: "https://sync.example.com",
        },
        body: new URLSearchParams({ code: userCode, passphrase: "wrong" }).toString(),
      },
      env,
    );
    expect(wrongApprove.status).toBe(401);

    const okApprove = await app.request(
      "https://sync.example.com/pair",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          "Sec-Fetch-Site": "same-origin",
        },
        body: new URLSearchParams({ code: userCode, passphrase: "correct-horse-battery" }).toString(),
      },
      env,
    );
    expect(okApprove.status).toBe(200);
  });

  it("defers device creation until token pickup, encrypts one-time token at rest, and enforces pickup TTL", async () => {
    const db = createSqliteD1(migrationSql);
    const encKey = makeTestEncryptionKey();
    const t0 = 1_700_000_000_000;

    // 1. Approved but never polled -> expires after 5 minutes, zero orphan devices in devices table
    const s1 = await createPairSession(db, "Abandoned Device", t0);
    expect("pairId" in s1).toBe(true);
    if (!("pairId" in s1)) throw new Error("unexpected rate limit");

    const approved1 = await approvePairSessionByCode(db, s1.userCode, encKey, t0 + 10_000);
    expect(approved1.ok).toBe(true);
    expect(await listDevices(db)).toHaveLength(0);

    // One-time token stored in D1 must be encrypted at rest (never plaintext ptd_...)
    const storedRow = await db
      .prepare("SELECT one_time_token FROM pair_sessions WHERE pair_id = ?")
      .bind(s1.pairId)
      .first<{ one_time_token: string }>();
    expect(storedRow?.one_time_token).toMatch(/^enc1:/);
    expect(storedRow?.one_time_token).not.toContain("ptd_");

    const expiredPoll = await pollPairSession(db, s1.pairId, encKey, t0 + 10_000 + 5 * 60 * 1000 + 1);
    expect(expiredPoll).toEqual({ status: "expired" });
    expect(await listDevices(db)).toHaveLength(0);

    // 2. Approved and polled 3 minutes later -> succeeds atomically and creates device row
    const s2 = await createPairSession(db, "Delayed Device", t0);
    if (!("pairId" in s2)) throw new Error("unexpected rate limit");

    const approved2 = await approvePairSessionByCode(db, s2.userCode, encKey, t0 + 10_000);
    expect(approved2.ok).toBe(true);
    expect(await listDevices(db)).toHaveLength(0);

    const okPoll = await pollPairSession(db, s2.pairId, encKey, t0 + 10_000 + 3 * 60 * 1000);
    expect(okPoll.status).toBe("approved");
    if (okPoll.status === "approved") {
      expect(okPoll.token.startsWith("ptd_")).toBe(true);
    }
    const devices = await listDevices(db);
    expect(devices).toHaveLength(1);
    expect(devices[0]?.name).toBe("Delayed Device");
  });

  it("enforces security headers, content-type, payload limits, malformed cookie safety, and rate limits", async () => {
    clearJwksCache();
    let jwksCalls = 0;
    const teamDomain = "owner.cloudflareaccess.com";
    const aud = "test-aud";
    const { publicJwk, signJwt } = await generateRsaJwtPair(aud, `https://${teamDomain}`);
    const app = createSyncApp({
      fetchImpl: async () => {
        jwksCalls += 1;
        return new Response(JSON.stringify({ keys: [publicJwk] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      },
    });
    const env: WorkerEnv = {
      DB: createSqliteD1(migrationSql),
      AUTH_MODE: "access",
      CF_ACCESS_TEAM_DOMAIN: teamDomain,
      CF_ACCESS_AUD: aud,
      ENCRYPTION_KEY: makeTestEncryptionKey(),
      ADMIN_PASSPHRASE: "secret-pass",
    };

    // Non-JSON Content-Type rejected (415)
    const badCt = await app.request(
      "https://sync.example.com/api/pair/start",
      {
        method: "POST",
        headers: { "Content-Type": "text/plain", "CF-Connecting-IP": "198.51.100.1" },
        body: JSON.stringify({ deviceName: "Test" }),
      },
      env,
    );
    expect(badCt.status).toBe(415);
    expect(badCt.headers.get("Cache-Control")).toBe("no-store");
    expect(badCt.headers.get("X-Content-Type-Options")).toBe("nosniff");

    // Oversized pair request rejected (413)
    const huge = await app.request(
      "https://sync.example.com/api/pair/start",
      {
        method: "POST",
        headers: { "Content-Type": "application/json", "CF-Connecting-IP": "198.51.100.2" },
        body: JSON.stringify({ deviceName: "x".repeat(5000) }),
      },
      env,
    );
    expect(huge.status).toBe(413);

    // Malformed percent-encoded cookie does not 500
    const badCookie = await app.request(
      "https://sync.example.com/pair",
      { headers: { Cookie: "CF_Authorization=%ZZ" } },
      env,
    );
    expect(badCookie.status).toBe(401);

    // JWKS force-refresh is throttled against random kid flood
    const validJwt = await signJwt();
    const okRes = await app.request(
      "https://sync.example.com/pair",
      { headers: { "Cf-Access-Jwt-Assertion": validJwt } },
      env,
    );
    expect(okRes.status).toBe(200);
    expect(jwksCalls).toBe(1);

    const unknownKidHeader = bytesToBase64Url(
      new TextEncoder().encode(JSON.stringify({ alg: "RS256", typ: "JWT", kid: "unknown-kid" })),
    );
    const [, payloadPart, sigPart] = validJwt.split(".");
    const bogusJwt = `${unknownKidHeader}.${payloadPart}.${sigPart}`;
    const bogusRes = await app.request(
      "https://sync.example.com/pair",
      { headers: { "Cf-Access-Jwt-Assertion": bogusJwt } },
      env,
    );
    expect(bogusRes.status).toBe(401);
    expect(jwksCalls).toBe(1);

    // Passphrase brute-force rate limit triggers 429 after 5 failed attempts
    const passEnv: WorkerEnv = { ...env, AUTH_MODE: "passphrase" };
    for (let i = 0; i < 5; i++) {
      const r = await app.request(
        "https://sync.example.com/admin/unlock",
        {
          method: "POST",
          headers: {
            "Content-Type": "application/x-www-form-urlencoded",
            Origin: "https://sync.example.com",
            "CF-Connecting-IP": "203.0.113.9",
          },
          body: new URLSearchParams({ passphrase: "wrong" }).toString(),
        },
        passEnv,
      );
      expect(r.status).toBe(401);
    }
    const locked = await app.request(
      "https://sync.example.com/admin/unlock",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Origin: "https://sync.example.com",
          "CF-Connecting-IP": "203.0.113.9",
        },
        body: new URLSearchParams({ passphrase: "secret-pass" }).toString(),
      },
      passEnv,
    );
    expect(locked.status).toBe(429);
  });

  it("uses Referrer-Policy: same-origin and handles Origin: null safely on form POSTs", async () => {
    const db = createSqliteD1(migrationSql);
    const env: WorkerEnv = {
      DB: db,
      ENCRYPTION_KEY: makeTestEncryptionKey(),
      AUTH_MODE: "passphrase",
      ADMIN_PASSPHRASE: "secret-pass",
      CF_ACCESS_TEAM_DOMAIN: "",
      CF_ACCESS_AUD: "",
    };
    const app = createSyncApp();

    // GET /pair must send Referrer-Policy: same-origin (not no-referrer, which forces Origin: null)
    const pairPage = await app.request("https://sync.example.com/pair", {}, env);
    expect(pairPage.status).toBe(200);
    expect(pairPage.headers.get("Referrer-Policy")).toBe("same-origin");

    // Start pairing so we have a valid code
    const startRes = await app.request(
      "https://sync.example.com/api/pair/start",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ deviceName: "Safari iPhone" }),
      },
      env,
    );
    const { userCode } = (await startRes.json()) as { userCode: string };
    const body = new URLSearchParams({ code: userCode, passphrase: "secret-pass" }).toString();

    // Origin: null WITHOUT Sec-Fetch-Site: same-origin must still be rejected
    const nullOriginNoSite = await app.request(
      "https://sync.example.com/pair",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Origin: "null",
        },
        body,
      },
      env,
    );
    expect(nullOriginNoSite.status).toBe(403);

    // Origin: null WITH Sec-Fetch-Site: cross-site must be rejected
    const nullOriginCrossSite = await app.request(
      "https://sync.example.com/pair",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Origin: "null",
          "Sec-Fetch-Site": "cross-site",
        },
        body,
      },
      env,
    );
    expect(nullOriginCrossSite.status).toBe(403);

    // Origin: null WITH Sec-Fetch-Site: same-origin is allowed
    const nullOriginSameSite = await app.request(
      "https://sync.example.com/pair",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Origin: "null",
          "Sec-Fetch-Site": "same-origin",
        },
        body,
      },
      env,
    );
    expect(nullOriginSameSite.status).toBe(200);
    expect(await nullOriginSameSite.text()).toContain("已批准设备");
  });
});
