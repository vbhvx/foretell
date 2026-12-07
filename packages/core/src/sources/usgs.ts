/**
 * Live adapter: USGS Earthquake Hazards Program, FDSN event web service.
 *   https://earthquake.usgs.gov/fdsnws/event/1/
 *
 * Terms: USGS-authored data is U.S. public domain; the service asks clients to keep request rates
 * reasonable. This adapter makes ONE request per resolution attempt, enforces a minimum gap
 * between requests (default 2 s across all contracts), sends an identifying User-Agent, and has
 * a hard timeout. Tests never call it live: they inject `fetchImpl` with recorded payloads.
 */
import { isQuakeRule, type Rule } from "../rules.js";
import { evidenceFrom } from "./catalog.js";
import { SourceError, type Evidence, type FetchContext, type SourceAdapter } from "./types.js";

export const USGS_BASE = "https://earthquake.usgs.gov/fdsnws/event/1/query";

export interface UsgsOptions {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  minGapMs?: number;
  userAgent?: string;
}

export class UsgsEarthquakes implements SourceAdapter {
  readonly id = "usgs.earthquakes" as const;
  readonly terms =
    "USGS earthquake catalogue (public domain U.S. Government data). One request per attempt, at most one every 2 seconds; see earthquake.usgs.gov/fdsnws/event/1/.";
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly minGapMs: number;
  private readonly userAgent: string;
  private nextSlot = 0;

  constructor(opts: UsgsOptions = {}) {
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.timeoutMs = opts.timeoutMs ?? 15_000;
    this.minGapMs = opts.minGapMs ?? 2_000;
    this.userAgent = opts.userAgent ?? "foretell-simulation/0.1 (educational points-only prediction market simulation)";
  }

  requestUrl(rule: Rule): string {
    if (!isQuakeRule(rule)) throw new Error(`rule for ${rule.source} sent to ${this.id}`);
    const r = rule.region;
    const q = new URLSearchParams({
      format: "geojson",
      eventtype: "earthquake",
      starttime: rule.windowStart,
      endtime: rule.windowEnd,
      minmagnitude: String(rule.minMagnitude),
      minlatitude: String(r.minLatitude),
      maxlatitude: String(r.maxLatitude),
      minlongitude: String(r.minLongitude),
      maxlongitude: String(r.maxLongitude),
      orderby: "time-asc",
      limit: "20000",
    });
    return `${USGS_BASE}?${q.toString()}`;
  }

  async fetch(rule: Rule, ctx: FetchContext): Promise<Evidence> {
    if (!isQuakeRule(rule) || rule.source !== this.id) throw new Error(`rule for ${rule.source} sent to ${this.id}`);
    const url = this.requestUrl(rule);
    // client-side rate limit: requests leave at least minGapMs apart
    const wait = this.nextSlot - Date.now();
    this.nextSlot = Math.max(Date.now(), this.nextSlot) + this.minGapMs;
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));

    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), this.timeoutMs);
    const onAbort = () => ac.abort();
    ctx.signal?.addEventListener("abort", onAbort);
    let body: string;
    try {
      const res = await this.fetchImpl(url, { headers: { accept: "application/json", "user-agent": this.userAgent }, signal: ac.signal });
      if (res.status === 429) throw new SourceError("RATE_LIMITED", "USGS asked us to slow down (429)", url);
      if (res.status === 204) {
        // FDSN returns 204 for "no data" only when nodata=204 is requested; we never do, so treat as odd.
        throw new SourceError("BAD_PAYLOAD", "unexpected 204 No Content", url);
      }
      if (!res.ok) throw new SourceError("OUTAGE", `USGS answered HTTP ${res.status}`, url);
      body = await res.text();
    } catch (e) {
      if (e instanceof SourceError) throw e;
      if (ac.signal.aborted) throw new SourceError("TIMEOUT", `no answer within ${this.timeoutMs} ms`, url);
      throw new SourceError("OUTAGE", `request failed: ${(e as Error).message}`, url);
    } finally {
      clearTimeout(timer);
      ctx.signal?.removeEventListener("abort", onAbort);
    }
    return evidenceFrom(rule, url, body, ctx.now);
  }
}
