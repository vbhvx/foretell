/**
 * Station time series (Agora, module 43.6): offline deterministic weather and river-gauge data.
 * SIMULATION ONLY: the observations are generated, not measured.
 *
 * For a station and an hour, the values derive from SHA-256(source | station | hour), so the same
 * query always returns the same observations, with no network and no randomness. Observations only
 * appear once their hour has passed (`now`), like a live feed. The payload is hashed and kept, and
 * `evaluateSeries` recomputes the rule's number from it, so an outcome can be audited (NFR-1).
 *
 * Fault injection matches the quake fixture so the outage and bad-payload drills cover every domain.
 */
import { createHash } from "node:crypto";
import { z } from "zod";
import { sha256 } from "../hash.js";
import { HOUR, isSeriesRule, type Rule, type SeriesRule } from "../rules.js";
import { SourceError, type Evidence, type FetchContext, type SourceAdapter } from "./types.js";
import { MAX_PAYLOAD_BYTES } from "./catalog.js";
import type { FixtureFault } from "./fixture.js";

export interface Observation {
  timeMs: number;
  /** Weather: temp_c and rain_mm. Hydrology: level_m. */
  values: Record<string, number>;
}

const ObsSchema = z.object({ time: z.number().int().positive(), values: z.record(z.string(), z.number().finite()) });
const SeriesPayload = z.object({
  type: z.literal("SeriesCollection"),
  metadata: z.object({ generated: z.number().int().positive(), status: z.number().int(), count: z.number().int().min(0).optional(), station: z.string() }),
  observations: z.array(ObsSchema),
});

export function parseSeries(payload: string, url?: string): Observation[] {
  let json: unknown;
  try {
    json = JSON.parse(payload);
  } catch {
    throw new SourceError("BAD_PAYLOAD", "payload is not valid JSON", url);
  }
  const r = SeriesPayload.safeParse(json);
  if (!r.success) {
    const first = r.error.issues[0];
    throw new SourceError("BAD_PAYLOAD", `payload does not match the series schema at ${first?.path.join(".") || "root"}: ${first?.message}`, url);
  }
  const c = r.data;
  if (c.metadata.status !== 200) throw new SourceError("BAD_PAYLOAD", `series reported status ${c.metadata.status}`, url);
  if (c.metadata.count !== undefined && c.metadata.count !== c.observations.length) {
    throw new SourceError("INCOMPLETE", `series says ${c.metadata.count} observations but sent ${c.observations.length}`, url);
  }
  return c.observations.map((o) => ({ timeMs: o.time, values: o.values }));
}

const FIELD = { max_temp_c: "temp_c", total_rain_mm: "rain_mm", max_level_m: "level_m" } as const;
const h = (n: number) => Math.round(n * 100);

/** The rule's number over a list of observations. Pure; null when the window holds no observation. */
export function evaluateSeries(rule: SeriesRule, obs: readonly Observation[]): number | null {
  const start = Date.parse(rule.windowStart);
  const end = Date.parse(rule.windowEnd);
  const field = FIELD[rule.metric];
  const seen = new Set<number>();
  let n = 0;
  let max = -Infinity;
  let sum = 0;
  for (const o of obs) {
    if (seen.has(o.timeMs)) continue; // the same hour listed twice counts once
    seen.add(o.timeMs);
    if (o.timeMs < start || o.timeMs >= end) continue;
    const v = o.values[field];
    if (v === undefined) continue;
    n++;
    max = Math.max(max, h(v));
    sum += h(v);
  }
  if (n === 0) return null;
  return (rule.metric === "total_rain_mm" ? sum : max) / 100;
}

/** Audit: recompute a series rule's number from a stored payload. */
export function recomputeSeries(rule: SeriesRule, payload: string): number | null {
  return evaluateSeries(rule, parseSeries(payload));
}

function digest(s: string): Buffer {
  return createHash("sha256").update(s).digest();
}

/** Synthetic observations for one station in [startMs, endMs), as observed at `now`. */
export function syntheticSeries(source: "fixture.weather" | "fixture.hydro", station: string, startMs: number, endMs: number, now: number): Observation[] {
  const out: Observation[] = [];
  const base = digest(`${source}|${station}`);
  for (let hr = Math.floor(startMs / HOUR); hr * HOUR < endMs; hr++) {
    const t = hr * HOUR;
    if (t < startMs || t + HOUR > now) continue; // an hour is published once it is over
    const b = digest(`${source}|${station}|${hr}`);
    if (source === "fixture.weather") {
      const hourOfDay = hr % 24;
      const temp = 4 + (base[0]! % 22) + 6 * Math.sin(((hourOfDay - 9) / 24) * 2 * Math.PI) + ((b[0]! % 40) - 20) / 10;
      const rain = b[1]! % 10 < 2 ? (b[2]! % 60) / 10 : 0;
      out.push({ timeMs: t, values: { temp_c: Math.round(temp * 10) / 10, rain_mm: rain } });
    } else {
      const level = 0.5 + (base[0]! % 30) / 10 + ((b[0]! % 25) / 10) * (1 + (b[1]! % 3));
      out.push({ timeMs: t, values: { level_m: Math.round(level * 100) / 100 } });
    }
  }
  return out;
}

export class FixtureSeries implements SourceAdapter {
  readonly terms = "Offline deterministic fixture (synthetic observations, simulation only). No external terms apply.";
  private readonly faults = new Map<string, FixtureFault>();
  private globalFault: FixtureFault = "none";
  readonly calls: Array<{ dataset: string; now: number }> = [];

  constructor(readonly id: "fixture.weather" | "fixture.hydro") {}

  setFault(dataset: string, fault: FixtureFault): void {
    if (dataset === "*") this.globalFault = fault;
    else if (fault === "none") this.faults.delete(dataset);
    else this.faults.set(dataset, fault);
  }

  faultFor(dataset: string): FixtureFault {
    return this.faults.get(dataset) ?? this.globalFault;
  }

  requestUrl(rule: Rule): string {
    if (!isSeriesRule(rule)) return `fixture://${this.id}/unsupported`;
    const q = new URLSearchParams({ station: rule.dataset, metric: rule.metric, starttime: rule.windowStart, endtime: rule.windowEnd });
    return `fixture://${this.id.slice("fixture.".length)}/query?${q.toString()}`;
  }

  async fetch(rule: Rule, ctx: FetchContext): Promise<Evidence> {
    if (!isSeriesRule(rule) || rule.source !== this.id) throw new Error(`rule for ${rule.source} sent to ${this.id}`);
    const url = this.requestUrl(rule);
    this.calls.push({ dataset: rule.dataset, now: ctx.now });
    const fault = this.faultFor(rule.dataset);
    if (fault === "outage") throw new SourceError("OUTAGE", "fixture outage (injected)", url);
    if (fault === "timeout") throw new SourceError("TIMEOUT", "fixture timeout (injected)", url);
    if (fault === "rate-limited") throw new SourceError("RATE_LIMITED", "fixture rate limit (injected)", url);
    let payload: string;
    if (fault === "bad-json") {
      payload = '{"type":"SeriesCollection","observations":[{"time":';
    } else {
      const obs = syntheticSeries(this.id, rule.dataset, Date.parse(rule.windowStart), Date.parse(rule.windowEnd), ctx.now);
      payload = JSON.stringify({
        type: "SeriesCollection",
        metadata: { generated: ctx.now, status: fault === "bad-schema" ? "ok" : 200, station: rule.dataset, count: fault === "truncated" ? obs.length + 1 : obs.length },
        observations: obs.map((o) => ({ time: o.timeMs, values: o.values })),
      });
    }
    return seriesEvidence(rule, url, payload, ctx.now);
  }
}

export function seriesEvidence(rule: SeriesRule, url: string, payload: string, retrievedAt: number): Evidence {
  if (Buffer.byteLength(payload) > MAX_PAYLOAD_BYTES) throw new SourceError("INCOMPLETE", "payload larger than the 8 MB cap", url);
  const obs = parseSeries(payload, url);
  const value = evaluateSeries(rule, obs);
  if (value === null) throw new SourceError("INCOMPLETE", "no observation inside the window yet", url);
  return { source: rule.source, url, retrievedAt, payloadHash: sha256(payload), payload, value, records: obs.length };
}
