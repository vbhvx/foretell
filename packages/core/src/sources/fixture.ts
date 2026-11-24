/**
 * Offline adapter: a deterministic synthetic earthquake catalogue in the USGS GeoJSON shape.
 * SIMULATION ONLY: the records are generated, not observed.
 *
 * For any dataset name and hour, the events are derived from SHA-256(dataset | hour), so the same
 * query always lists the same events, with no network and no randomness. Events only appear once
 * their time has passed (`now`), like a live feed.
 *
 * Datasets whose name contains "revise" model a real source behaviour: preliminary magnitudes of
 * larger events are published 0.6 too low and corrected `revisionLagMs` after the event. Reading
 * before the correction gives a different answer, which is why contracts wait a finality window.
 *
 * Faults can be injected per dataset (or for all) to drill NFR-2: outage, timeout, rate limit,
 * malformed JSON, wrong schema, truncated page.
 */
import { createHash } from "node:crypto";
import { HOUR, MINUTE, isQuakeRule, type CatalogEvent, type Rule } from "../rules.js";
import { evidenceFrom } from "./catalog.js";
import { SourceError, type Evidence, type FetchContext, type SourceAdapter } from "./types.js";

export type FixtureFault = "none" | "outage" | "timeout" | "rate-limited" | "bad-json" | "bad-schema" | "truncated";
export const FIXTURE_FAULTS: readonly FixtureFault[] = ["none", "outage", "timeout", "rate-limited", "bad-json", "bad-schema", "truncated"];

/** The synthetic catalogue covers this box (roughly the seas east of Japan). */
export const FIXTURE_REGION = { minLatitude: 30, maxLatitude: 46, minLongitude: 130, maxLongitude: 150 } as const;

function bytes(s: string): Buffer {
  return createHash("sha256").update(s).digest();
}

/** All synthetic events for one dataset in [startMs, endMs), as observed at `now`. */
export function syntheticEvents(dataset: string, startMs: number, endMs: number, now: number, revisionLagMs = 10 * MINUTE): CatalogEvent[] {
  const out: CatalogEvent[] = [];
  const revising = dataset.includes("revise");
  for (let hr = Math.floor(startMs / HOUR); hr * HOUR < endMs; hr++) {
    const b = bytes(`${dataset}|${hr}`);
    const n = b[0]! % 4;
    for (let i = 0; i < n; i++) {
      const o = 1 + i * 5;
      const timeMs = hr * HOUR + ((b[o]! * 256 + b[o + 1]!) % 3600) * 1000;
      if (timeMs < startMs || timeMs >= endMs || timeMs > now) continue;
      let mag = (20 + (b[o + 2]! % 45)) / 10; // 2.0 .. 6.4
      if (revising && mag >= 4.5 && now < timeMs + revisionLagMs) mag = Math.round((mag - 0.6) * 10) / 10;
      out.push({
        id: `fx${dataset.slice(0, 8)}${hr}-${i}`,
        mag,
        timeMs,
        latitude: FIXTURE_REGION.minLatitude + (b[o + 3]! % 160) / 10,
        longitude: FIXTURE_REGION.minLongitude + (b[o + 4]! % 200) / 10,
      });
    }
  }
  return out;
}

export class FixtureQuakes implements SourceAdapter {
  readonly id = "fixture.quakes" as const;
  readonly terms = "Offline deterministic fixture (synthetic records, simulation only). No external terms apply.";
  private readonly faults = new Map<string, FixtureFault>();
  private globalFault: FixtureFault = "none";
  readonly calls: Array<{ dataset: string; now: number }> = [];

  constructor(private readonly opts: { revisionLagMs?: number } = {}) {}

  /** Inject a fault for one dataset, or for every dataset when `dataset` is "*". */
  setFault(dataset: string, fault: FixtureFault): void {
    if (dataset === "*") this.globalFault = fault;
    else if (fault === "none") this.faults.delete(dataset);
    else this.faults.set(dataset, fault);
  }

  faultFor(dataset: string): FixtureFault {
    const f = this.faults.get(dataset);
    return f ?? this.globalFault;
  }

  requestUrl(rule: Rule): string {
    if (!isQuakeRule(rule)) throw new Error(`rule for ${rule.source} sent to ${this.id}`);
    const q = new URLSearchParams({ dataset: rule.dataset ?? "", starttime: rule.windowStart, endtime: rule.windowEnd, minmagnitude: String(rule.minMagnitude) });
    return `fixture://quakes/query?${q.toString()}`;
  }

  async fetch(rule: Rule, ctx: FetchContext): Promise<Evidence> {
    if (!isQuakeRule(rule) || rule.source !== this.id || !rule.dataset) throw new Error("fixture adapter needs a fixture.quakes rule with a dataset");
    const url = this.requestUrl(rule);
    this.calls.push({ dataset: rule.dataset, now: ctx.now });
    const fault = this.faultFor(rule.dataset);
    if (fault === "outage") throw new SourceError("OUTAGE", "fixture outage (injected)", url);
    if (fault === "timeout") throw new SourceError("TIMEOUT", "fixture timeout (injected)", url);
    if (fault === "rate-limited") throw new SourceError("RATE_LIMITED", "fixture rate limit (injected)", url);
    if (fault === "bad-json") return evidenceFrom(rule, url, '{"type":"FeatureCollection","features":[{"id":', ctx.now);

    const start = Date.parse(rule.windowStart);
    const end = Date.parse(rule.windowEnd);
    const r = rule.region;
    const events = syntheticEvents(rule.dataset, start, end, ctx.now, this.opts.revisionLagMs).filter(
      (e) => e.mag !== null && e.mag >= rule.minMagnitude && e.latitude >= r.minLatitude && e.latitude <= r.maxLatitude && e.longitude >= r.minLongitude && e.longitude <= r.maxLongitude,
    );
    const features = events.map((e) => ({
      type: "Feature",
      id: e.id,
      properties: { mag: e.mag, time: e.timeMs, title: `M ${e.mag?.toFixed(1)} synthetic event` },
      geometry: { type: "Point", coordinates: [e.longitude, e.latitude, 10] },
    }));
    const payload = JSON.stringify({
      type: "FeatureCollection",
      metadata: { generated: ctx.now, url, title: "Foretell synthetic catalogue (simulation)", status: fault === "bad-schema" ? "ok" : 200, count: fault === "truncated" ? features.length + 1 : features.length },
      features,
    });
    return evidenceFrom(rule, url, payload, ctx.now);
  }
}
