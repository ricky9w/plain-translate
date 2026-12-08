const CODE_ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";

function bytesToBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

function base64ToBytes(base64: string): Uint8Array<ArrayBuffer> {
  const binary = atob(base64);
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export function bytesToBase64Url(bytes: Uint8Array): string {
  return bytesToBase64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function base64UrlToBytes(input: string): Uint8Array<ArrayBuffer> {
  const padded = input.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (input.length % 4)) % 4);
  return base64ToBytes(padded);
}

export function generateRandomToken(prefix = "ptd_", byteLength = 32): string {
  const bytes = crypto.getRandomValues(new Uint8Array(byteLength));
  return `${prefix}${bytesToBase64Url(bytes)}`;
}

export function generateUserCode(): string {
  const maxUnbiased = Math.floor(256 / CODE_ALPHABET.length) * CODE_ALPHABET.length;
  const chars: string[] = [];
  const buf = new Uint8Array(12);
  while (chars.length < 6) {
    crypto.getRandomValues(buf);
    for (let i = 0; i < buf.length && chars.length < 6; i++) {
      const b = buf[i]!;
      if (b < maxUnbiased) {
        chars.push(CODE_ALPHABET[b % CODE_ALPHABET.length]!);
      }
    }
  }
  return `${chars.slice(0, 3).join("")}-${chars.slice(3, 6).join("")}`;
}

export function normalizeUserCode(raw: string): string {
  const clean = raw.toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (clean.length !== 6) return clean;
  return `${clean.slice(0, 3)}-${clean.slice(3)}`;
}

export async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export async function hmacSha256Hex(secret: string, message: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(message));
  return Array.from(new Uint8Array(sig))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export async function timingSafeEqualStr(a: string, b: string): Promise<boolean> {
  const enc = new TextEncoder();
  const [ha, hb] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(a)),
    crypto.subtle.digest("SHA-256", enc.encode(b)),
  ]);
  const ba = new Uint8Array(ha);
  const bb = new Uint8Array(hb);
  let diff = a.length ^ b.length;
  for (let i = 0; i < ba.length; i++) {
    diff |= ba[i]! ^ bb[i]!;
  }
  return diff === 0;
}

const aesKeyCache = new Map<string, Promise<CryptoKey>>();

function importAesKey(base64Key: string): Promise<CryptoKey> {
  const trimmed = base64Key.trim();
  const cached = aesKeyCache.get(trimmed);
  if (cached) return cached;

  const promise = (async () => {
    const raw = base64ToBytes(trimmed);
    if (raw.byteLength !== 32) {
      throw new Error("ENCRYPTION_KEY must be a base64-encoded 32-byte key");
    }
    return crypto.subtle.importKey("raw", raw, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
  })().catch((err) => {
    aesKeyCache.delete(trimmed);
    throw err;
  });

  if (aesKeyCache.size >= 8) {
    aesKeyCache.clear();
  }
  aesKeyCache.set(trimmed, promise);
  return promise;
}

export async function encryptJson(
  data: unknown,
  base64Key: string,
): Promise<{ ciphertext: string; iv: string }> {
  const key = await importAesKey(base64Key);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const plaintext = new TextEncoder().encode(JSON.stringify(data));
  const encrypted = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, plaintext);
  return {
    ciphertext: bytesToBase64(new Uint8Array(encrypted)),
    iv: bytesToBase64(iv),
  };
}

export async function decryptJson<T>(
  ciphertext: string,
  iv: string,
  base64Key: string,
): Promise<T> {
  const ivBytes = base64ToBytes(iv);
  if (ivBytes.byteLength !== 12) {
    throw new Error("Invalid AES-GCM IV length");
  }
  const key = await importAesKey(base64Key);
  const decrypted = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: ivBytes },
    key,
    base64ToBytes(ciphertext),
  );
  return JSON.parse(new TextDecoder().decode(decrypted)) as T;
}
