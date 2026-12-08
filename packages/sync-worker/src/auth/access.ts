import type { Context } from "hono";
import { base64UrlToBytes, bytesToBase64Url, hmacSha256Hex, timingSafeEqualStr } from "../crypto.js";
import type { WorkerEnv } from "../env.js";

export interface AccessIdentity {
  mode: "access" | "passphrase";
  email?: string;
}

export interface JwkCertsResponse {
  keys?: Array<JsonWebKey & { kid?: string; alg?: string; use?: string }>;
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

interface JwksCacheEntry {
  keys: Array<JsonWebKey & { kid?: string }>;
  fetchedAt: number;
}

const jwksCache = new Map<string, JwksCacheEntry>();
const inFlightJwks = new Map<string, Promise<Array<JsonWebKey & { kid?: string }>>>();
const JWKS_TTL_MS = 5 * 60 * 1000;
const MIN_FORCE_REFRESH_INTERVAL_MS = 30 * 1000;
const CLOCK_SKEW_SEC = 60;

export function normalizeTeamHost(raw: string): string {
  return raw.trim().replace(/^https?:\/\//i, "").replace(/\/+$/, "");
}

function decodeJwtPart<T>(part: string): T {
  const bytes = base64UrlToBytes(part);
  const parsed: unknown = JSON.parse(new TextDecoder().decode(bytes));
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("Malformed Access JWT object");
  }
  return parsed as T;
}

async function fetchAccessKeys(
  teamHost: string,
  fetchImpl: FetchLike,
  forceRefresh = false,
): Promise<Array<JsonWebKey & { kid?: string }>> {
  const cached = jwksCache.get(teamHost);
  const now = Date.now();
  if (cached) {
    if (!forceRefresh && now - cached.fetchedAt < JWKS_TTL_MS) {
      return cached.keys;
    }
    if (forceRefresh && now - cached.fetchedAt < MIN_FORCE_REFRESH_INTERVAL_MS) {
      return cached.keys;
    }
  }

  const existing = inFlightJwks.get(teamHost);
  if (existing) {
    return existing;
  }

  const promise = (async () => {
    const certsUrl = `https://${teamHost}/cdn-cgi/access/certs`;
    const res = await fetchImpl(certsUrl, {
      headers: { Accept: "application/json" },
    });
    if (!res.ok) {
      throw new Error(`Failed to fetch Cloudflare Access certs: HTTP ${res.status}`);
    }
    const body = (await res.json()) as JwkCertsResponse;
    const keys = Array.isArray(body.keys) ? body.keys : [];
    jwksCache.set(teamHost, { keys, fetchedAt: Date.now() });
    return keys;
  })().finally(() => {
    inFlightJwks.delete(teamHost);
  });

  inFlightJwks.set(teamHost, promise);
  return promise;
}

export function clearJwksCache(): void {
  jwksCache.clear();
  inFlightJwks.clear();
}

export async function verifyAccessJwt(
  jwt: string,
  options: {
    teamDomain: string;
    aud: string;
    nowSec?: number;
    fetchImpl?: FetchLike;
  },
): Promise<{ email?: string; sub?: string }> {
  const teamHost = normalizeTeamHost(options.teamDomain);
  const expectedAud = options.aud.trim();
  if (!teamHost || !expectedAud) {
    throw new Error("Cloudflare Access team domain or AUD is not configured");
  }

  const parts = jwt.trim().split(".");
  if (parts.length !== 3) {
    throw new Error("Malformed Access JWT");
  }
  const [headerB64, payloadB64, sigB64] = parts as [string, string, string];

  const header = decodeJwtPart<{ alg?: string; kid?: string }>(headerB64);
  if (header.alg !== "RS256") {
    throw new Error(`Unsupported JWT alg: ${String(header.alg)}`);
  }

  const payload = decodeJwtPart<{
    aud?: string | string[];
    iss?: string;
    exp?: number;
    nbf?: number;
    email?: string;
    sub?: string;
  }>(payloadB64);

  const nowSec = options.nowSec ?? Math.floor(Date.now() / 1000);
  if (typeof payload.exp !== "number" || payload.exp + CLOCK_SKEW_SEC <= nowSec) {
    throw new Error("Access JWT has expired");
  }
  if (typeof payload.nbf === "number" && payload.nbf - CLOCK_SKEW_SEC > nowSec) {
    throw new Error("Access JWT is not active yet");
  }

  const expectedIss = `https://${teamHost}`;
  if (payload.iss !== expectedIss) {
    throw new Error("Access JWT issuer mismatch");
  }

  const audList = Array.isArray(payload.aud)
    ? payload.aud
    : typeof payload.aud === "string"
      ? [payload.aud]
      : [];
  if (!audList.includes(expectedAud)) {
    throw new Error("Access JWT audience mismatch");
  }

  const fetchImpl = options.fetchImpl ?? fetch;
  let keys = await fetchAccessKeys(teamHost, fetchImpl, false);
  let candidates = header.kid ? keys.filter((k) => k.kid === header.kid) : keys;
  if (candidates.length === 0 && header.kid) {
    keys = await fetchAccessKeys(teamHost, fetchImpl, true);
    candidates = keys.filter((k) => k.kid === header.kid);
  }
  if (candidates.length === 0) {
    throw new Error("No matching Access signing key found");
  }

  const signedData = new TextEncoder().encode(`${headerB64}.${payloadB64}`);
  const signature = base64UrlToBytes(sigB64);

  for (const jwk of candidates) {
    try {
      const key = await crypto.subtle.importKey(
        "jwk",
        jwk,
        { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
        false,
        ["verify"],
      );
      const valid = await crypto.subtle.verify(
        "RSASSA-PKCS1-v1_5",
        key,
        signature,
        new Uint8Array(signedData),
      );
      if (valid) {
        return { email: payload.email, sub: payload.sub };
      }
    } catch {
      // Try next candidate key if import fails
    }
  }

  throw new Error("Access JWT signature verification failed");
}

function deriveAdminSigningSecret(passphrase: string, encryptionKey?: string): string {
  return encryptionKey ? `pt-admin-hmac:${encryptionKey}:${passphrase}` : `pt-admin-hmac:${passphrase}`;
}

export async function createAdminCookieToken(
  passphrase: string,
  expiresAtMs: number,
  encryptionKey?: string,
): Promise<string> {
  const sig = await hmacSha256Hex(
    deriveAdminSigningSecret(passphrase, encryptionKey),
    `pt-admin:${expiresAtMs}`,
  );
  return bytesToBase64Url(new TextEncoder().encode(`${expiresAtMs}:${sig}`));
}

export async function verifyAdminCookieToken(
  token: string | undefined,
  passphrase: string,
  encryptionKey?: string,
  nowMs = Date.now(),
): Promise<boolean> {
  if (!token || !passphrase) return false;
  try {
    const decoded = new TextDecoder().decode(base64UrlToBytes(token));
    const idx = decoded.indexOf(":");
    if (idx <= 0) return false;
    const exp = Number(decoded.slice(0, idx));
    const sig = decoded.slice(idx + 1);
    if (!Number.isFinite(exp) || exp <= nowMs) return false;
    const expected = await hmacSha256Hex(
      deriveAdminSigningSecret(passphrase, encryptionKey),
      `pt-admin:${exp}`,
    );
    return timingSafeEqualStr(sig, expected);
  } catch {
    return false;
  }
}

export function getAuthMode(env: WorkerEnv): "access" | "passphrase" {
  return env.AUTH_MODE === "passphrase" ? "passphrase" : "access";
}

export async function verifyAccessRequest(
  c: Context<{ Bindings: WorkerEnv; Variables: any }, any, any>,
  fetchImpl?: FetchLike,
): Promise<{ ok: true; identity: AccessIdentity } | { ok: false; status: 401 | 500; message: string }> {
  const jwt =
    c.req.header("Cf-Access-Jwt-Assertion") ??
    readCookie(c.req.header("Cookie"), "CF_Authorization");
  if (!jwt) {
    return {
      ok: false,
      status: 401,
      message: "Missing Cloudflare Access JWT. Protect /pair and /admin with Cloudflare Access.",
    };
  }
  if (!c.env.CF_ACCESS_TEAM_DOMAIN || !c.env.CF_ACCESS_AUD) {
    return {
      ok: false,
      status: 500,
      message: "Server missing CF_ACCESS_TEAM_DOMAIN or CF_ACCESS_AUD.",
    };
  }
  try {
    const verified = await verifyAccessJwt(jwt, {
      teamDomain: c.env.CF_ACCESS_TEAM_DOMAIN,
      aud: c.env.CF_ACCESS_AUD,
      fetchImpl,
    });
    return {
      ok: true,
      identity: { mode: "access", email: verified.email },
    };
  } catch (err) {
    return {
      ok: false,
      status: 401,
      message: err instanceof Error ? err.message : "Unauthorized",
    };
  }
}

export function readCookie(cookieHeader: string | undefined, name: string): string | undefined {
  if (!cookieHeader) return undefined;
  const parts = cookieHeader.split(";");
  for (const part of parts) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const k = part.slice(0, eq).trim();
    if (k === name) {
      try {
        return decodeURIComponent(part.slice(eq + 1).trim());
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
}
