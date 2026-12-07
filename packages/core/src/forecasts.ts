/**
 * Tamper-evident forecasts (INV-7).
 *
 * Each forecast is appended to one global hash chain:
 *   hash_n = SHA-256(hash_{n-1} | id | userId | contractId | probability | ts)
 * `ts` is assigned by the single writer's clock when the forecast is logged, never by the client,
 * so a forecast cannot be backdated. Editing, deleting, reordering or inserting any record breaks
 * every later hash, which `verifyChain` reports. Scoring only uses forecasts made strictly before
 * the contract closed, so no score can use hindsight.
 */
import { sha256 } from "./hash.js";

export const GENESIS_HASH = "0".repeat(64);

export interface ForecastRecord {
  id: number;
  userId: string;
  contractId: string;
  /** Whole percent, 0..100. */
  probability: number;
  ts: number;
  prevHash: string;
  hash: string;
}

export function forecastHash(prevHash: string, id: number, userId: string, contractId: string, probability: number, ts: number): string {
  return sha256(`${prevHash}|${id}|${userId}|${contractId}|${probability}|${ts}`);
}

export function appendForecast(chain: ForecastRecord[], userId: string, contractId: string, probability: number, ts: number): ForecastRecord {
  const prev = chain[chain.length - 1];
  const id = (prev?.id ?? 0) + 1;
  const prevHash = prev?.hash ?? GENESIS_HASH;
  const rec: ForecastRecord = { id, userId, contractId, probability, ts, prevHash, hash: forecastHash(prevHash, id, userId, contractId, probability, ts) };
  chain.push(rec);
  return rec;
}

export interface ChainCheck {
  ok: boolean;
  length: number;
  head: string;
  /** id of the first record that fails, if any */
  brokenAt: number | null;
  reason: string | null;
}

export function verifyChain(records: readonly ForecastRecord[]): ChainCheck {
  let prev = GENESIS_HASH;
  let lastTs = -Infinity;
  for (let i = 0; i < records.length; i++) {
    const r = records[i]!;
    const fail = (reason: string): ChainCheck => ({ ok: false, length: records.length, head: prev, brokenAt: r.id, reason });
    if (r.id !== i + 1) return fail(`expected id ${i + 1}, found ${r.id}`);
    if (r.prevHash !== prev) return fail("prevHash does not link to the previous record");
    if (r.ts < lastTs) return fail("timestamp earlier than the previous record");
    if (forecastHash(r.prevHash, r.id, r.userId, r.contractId, r.probability, r.ts) !== r.hash) return fail("hash does not match the record's contents");
    prev = r.hash;
    lastTs = r.ts;
  }
  return { ok: true, length: records.length, head: prev, brokenAt: null, reason: null };
}
