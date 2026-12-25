/** Password hashing (scrypt), token hashing, recovery codes and RFC 6238 TOTP. Nothing here touches the event log. */
import { createHash, createHmac, randomBytes, randomInt, scrypt, timingSafeEqual } from "node:crypto";

const scryptAsync = (pw: string, salt: Buffer, len: number, opts: { N: number; r: number; p: number; maxmem: number }) =>
  new Promise<Buffer>((res, rej) => scrypt(pw, salt, len, opts, (e, k) => (e ? rej(e) : res(k))));

const N = 16384;
const PARAMS = { N, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };

export async function hashPassword(pw: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await scryptAsync(pw, salt, 64, PARAMS);
  return `scrypt$${N}$${salt.toString("base64")}$${key.toString("base64")}`;
}

export async function verifyPassword(pw: string, stored: string | null): Promise<boolean> {
  // Unknown account or OAuth-only account: still burn the same time so login timing does not reveal which.
  const parts = (stored ?? DUMMY).split("$");
  if (parts[0] !== "scrypt" || parts.length !== 4) return false;
  const salt = Buffer.from(parts[2]!, "base64");
  const want = Buffer.from(parts[3]!, "base64");
  const got = await scryptAsync(pw, salt, want.length, { ...PARAMS, N: Number(parts[1]) });
  return stored !== null && timingSafeEqual(got, want);
}
const DUMMY = `scrypt$${N}$${Buffer.alloc(16).toString("base64")}$${Buffer.alloc(64).toString("base64")}`;

export const sha256 = (s: string): string => createHash("sha256").update(s).digest("hex");
export const newToken = (): string => randomBytes(32).toString("base64url");
export const newId = (prefix: string): string => `${prefix}_${randomBytes(9).toString("base64url").replace(/[^A-Za-z0-9]/g, "x")}`;
export const sixDigits = (): string => String(randomInt(0, 1_000_000)).padStart(6, "0");

/** Ten-character recovery codes shown once, stored as SHA-256 digests. */
export function newRecoveryCodes(n = 8): string[] {
  const alphabet = "abcdefghjkmnpqrstuvwxyz23456789";
  return Array.from({ length: n }, () => {
    let c = "";
    for (let i = 0; i < 10; i++) c += alphabet[randomInt(0, alphabet.length)];
    return `${c.slice(0, 5)}-${c.slice(5)}`;
  });
}
export const normalizeRecovery = (c: string): string => c.trim().toLowerCase();

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
export function base32Encode(buf: Buffer): string {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += ALPHABET[(value << (5 - bits)) & 31];
  return out;
}
export function base32Decode(input: string): Buffer {
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of input.replace(/=+$/, "").toUpperCase()) {
    const idx = ALPHABET.indexOf(ch);
    if (idx < 0) throw new Error("Invalid base32");
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}
export const generateTotpSecret = (): string => base32Encode(randomBytes(20));

/** RFC 6238 (SHA-1, 6 digits, 30 s step) over RFC 4226 HOTP. */
export function totpAt(secret: string, timeMs: number, step = 30): string {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(timeMs / 1000 / step)));
  const h = createHmac("sha1", base32Decode(secret)).update(counter).digest();
  const o = h[h.length - 1]! & 0xf;
  return ((h.readUInt32BE(o) & 0x7fffffff) % 1_000_000).toString().padStart(6, "0");
}

/** Returns the matched time step (so a replay can be refused) or null. Accepts one step either side. */
export function verifyTotp(secret: string, token: string, nowMs = Date.now()): number | null {
  const clean = token.replace(/\s/g, "");
  if (!/^\d{6}$/.test(clean)) return null;
  for (const d of [0, -1, 1]) {
    const t = nowMs + d * 30_000;
    if (totpAt(secret, t) === clean) return Math.floor(t / 30_000);
  }
  return null;
}
export const totpUri = (secret: string, email: string): string =>
  `otpauth://totp/Foretell:${encodeURIComponent(email)}?secret=${secret}&issuer=Foretell&algorithm=SHA1&digits=6&period=30`;

/** Fixed-window limiter in process memory. Protects one instance; a multi-instance deployment needs a shared store. */
export class MemoryLimiter {
  private readonly w = new Map<string, { n: number; reset: number }>();
  /** Returns seconds to wait when over the limit, otherwise 0. */
  hit(key: string, limit: number, windowMs: number, now = Date.now()): number {
    let e = this.w.get(key);
    if (!e || e.reset <= now) {
      e = { n: 0, reset: now + windowMs };
      this.w.set(key, e);
      if (this.w.size > 5000) for (const [k, v] of this.w) if (v.reset <= now) this.w.delete(k);
    }
    e.n++;
    return e.n > limit ? Math.ceil((e.reset - now) / 1000) : 0;
  }
  clear(key: string) {
    this.w.delete(key);
  }
}
