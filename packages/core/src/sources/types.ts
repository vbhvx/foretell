/**
 * Source adapter contract (Verdict, module 84).
 *
 *   fetch(rule) -> Evidence { value, retrievedAt, payloadHash, url, payload }
 *
 * One adapter per public source. An adapter either returns evidence it fully validated, or throws
 * a SourceError. It never guesses: an outage, a timeout, a truncated or malformed payload all
 * throw, and the resolver records a failed attempt instead of an outcome (NFR-2).
 */
import type { Rule, SourceId } from "../rules.js";

export type SourceErrorCode = "OUTAGE" | "TIMEOUT" | "RATE_LIMITED" | "BAD_PAYLOAD" | "INCOMPLETE";

export class SourceError extends Error {
  constructor(
    readonly code: SourceErrorCode,
    message: string,
    readonly url?: string,
  ) {
    super(message);
    this.name = "SourceError";
  }
}

export interface Evidence {
  source: SourceId;
  /** The exact URL that was read. */
  url: string;
  /** When the payload was read (ms since epoch, the resolver's clock). */
  retrievedAt: number;
  /** SHA-256 of the exact payload bytes that were read. */
  payloadHash: string;
  /** The raw payload, kept permanently for audit so anyone can recompute `value`. */
  payload: string;
  /** The rule's number computed from the payload. */
  value: number;
  /** How many catalogue records the payload held. */
  records: number;
}

export interface FetchContext {
  now: number;
  signal?: AbortSignal;
}

export interface SourceAdapter {
  readonly id: SourceId;
  /** Human-readable terms-of-use note shown next to evidence. */
  readonly terms: string;
  requestUrl(rule: Rule): string;
  fetch(rule: Rule, ctx: FetchContext): Promise<Evidence>;
}
