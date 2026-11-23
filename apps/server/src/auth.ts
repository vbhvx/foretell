/**
 * Demo-account auth: API keys (32 random bytes, shown once, stored only as SHA-256 digests).
 * Keys are prefixed `ftsim_` so a leaked one is recognisable as a simulation credential.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type pg from "pg";

export const newApiKey = (): string => `ftsim_${randomBytes(32).toString("base64url")}`;
export const hashKey = (key: string): string => createHash("sha256").update(key).digest("hex");
export const newUserId = (): string => `u_${randomBytes(9).toString("base64url").replace(/[^A-Za-z0-9]/g, "x")}`;

export interface Principal {
  userId: string;
  name: string;
  kind: string;
  /** Set when the caller is an email account (session cookie or account API key); demo-key callers have none. */
  accountId?: string;
  via?: "demo" | "session" | "apikey";
}

export class KeyRing {
  private readonly byHash = new Map<string, Principal>();
  readonly names = new Map<string, string>();
  constructor(private readonly pool: pg.Pool) {}

  async load(): Promise<void> {
    const r = await this.pool.query<{ id: string; name: string | null; kind: string; api_key_hash: string | null }>("SELECT id, name, kind, api_key_hash FROM users");
    for (const row of r.rows) {
      this.names.set(row.id, row.name ?? "deleted account");
      if (row.api_key_hash) this.byHash.set(row.api_key_hash, { userId: row.id, name: row.name ?? "", kind: row.kind });
    }
  }

  add(hash: string | null, p: Principal): void {
    this.names.set(p.userId, p.name);
    if (hash) this.byHash.set(hash, p);
  }

  remove(userId: string): void {
    for (const [h, p] of this.byHash) if (p.userId === userId) this.byHash.delete(h);
    this.names.set(userId, "deleted account");
  }

  resolve(key: string | undefined): Principal | null {
    if (!key || !key.startsWith("ftsim_") || key.length > 100) return null;
    return this.byHash.get(hashKey(key)) ?? null;
  }

  name(userId: string): string {
    return this.names.get(userId) ?? userId;
  }
}

export function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}
