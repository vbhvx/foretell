/**
 * Agora series rules (weather, hydrology): schema, evaluation on exact hundredths, the offline
 * adapters' determinism and publication lag, fault handling, and audit recompute.
 */
import { describe, expect, it } from "vitest";
import { createSources, describeRule, evaluateSeries, finalityUntil, HOUR, MINUTE, outcomeOf, parseSeries, RuleSchema, recompute, SourceError, syntheticSeries, validateSpec, type Observation, type SeriesRule } from "../src/index.js";
import { iso, T0 } from "./helpers.js";

const weather: SeriesRule = { source: "fixture.weather", dataset: "kyoto", metric: "max_temp_c", windowStart: iso(T0), windowEnd: iso(T0 + 6 * HOUR), op: ">=", threshold: 10 };
const hydro: SeriesRule = { source: "fixture.hydro", dataset: "tama-gauge", metric: "max_level_m", windowStart: iso(T0), windowEnd: iso(T0 + 6 * HOUR), op: ">", threshold: 2.5 };
const obs = (t: number, values: Record<string, number>): Observation => ({ timeMs: t, values });

describe("series rule schema", () => {
  it("accepts a valid series rule and keeps quake rules valid", () => {
    expect(RuleSchema.safeParse(weather).success).toBe(true);
    expect(RuleSchema.safeParse(hydro).success).toBe(true);
    expect(RuleSchema.safeParse({ ...weather, source: "fixture.quakes", metric: "count" }).success).toBe(false);
  });
  it("rejects a metric read from a different source, odd windows and extra keys", () => {
    expect(RuleSchema.safeParse({ ...weather, metric: "max_level_m" }).success).toBe(false);
    expect(RuleSchema.safeParse({ ...weather, windowEnd: weather.windowStart }).success).toBe(false);
    expect(RuleSchema.safeParse({ ...weather, region: { minLatitude: 0 } }).success).toBe(false);
    expect(RuleSchema.safeParse({ ...hydro, threshold: -1 }).success).toBe(false);
    expect(RuleSchema.safeParse({ ...weather, threshold: 10.123 }).success).toBe(false);
  });
  it("publishes through validateSpec like any contract and describes itself", () => {
    const spec = { question: "Will the demo Kyoto station reach 10 C in the first six hours of 2030?", rule: weather, closeAt: T0 + 6 * HOUR, finalityMs: 10 * MINUTE, disputeWindowMs: 30 * MINUTE, resolveDeadlineMs: HOUR, initialProbability: 50 };
    const v = validateSpec(spec, T0 - HOUR);
    expect(v.ok).toBe(true);
    expect(describeRule(weather)).toMatch(/^Resolves YES if, in the offline demo weather series .*station kyoto.* highest hourly temperature is at least 10.0 degrees C/);
    expect(describeRule({ ...weather, metric: "total_rain_mm", threshold: 5 })).toMatch(/total rainfall/);
    expect(describeRule(hydro)).toMatch(/highest river level is more than 2.50 m/);
    if (v.ok) expect(finalityUntil(v.spec)).toBe(T0 + 6 * HOUR + 10 * MINUTE);
  });
});

describe("evaluateSeries", () => {
  const t = (h: number) => T0 + h * HOUR;
  it("takes the max, sums rain on hundredths, counts a duplicate hour once, and uses a half-open window", () => {
    const o = [obs(t(0), { temp_c: 9.9, rain_mm: 0.1 }), obs(t(1), { temp_c: 11.2, rain_mm: 0.2 }), obs(t(1), { temp_c: 99, rain_mm: 9 }), obs(t(6), { temp_c: 40, rain_mm: 5 })];
    expect(evaluateSeries(weather, o)).toBe(11.2);
    expect(evaluateSeries({ ...weather, metric: "total_rain_mm" }, o)).toBe(0.3); // 0.1 + 0.2 with no float drift
    expect(evaluateSeries(weather, [])).toBeNull();
    expect(outcomeOf(weather, 10)).toBe("YES");
    expect(outcomeOf(weather, 9.99)).toBe("NO");
  });
});

describe("offline series adapters", () => {
  it("are deterministic and publish an hour only once it is over", () => {
    const a = syntheticSeries("fixture.weather", "kyoto", T0, T0 + 6 * HOUR, T0 + 6 * HOUR);
    expect(a).toEqual(syntheticSeries("fixture.weather", "kyoto", T0, T0 + 6 * HOUR, T0 + 99 * HOUR));
    expect(a).toHaveLength(6);
    expect(syntheticSeries("fixture.weather", "kyoto", T0, T0 + 6 * HOUR, T0 + 2 * HOUR + 1)).toHaveLength(2);
    expect(syntheticSeries("fixture.weather", "osaka", T0, T0 + 6 * HOUR, T0 + 6 * HOUR)).not.toEqual(a);
  });

  it("returns audited evidence whose value recomputes from the stored payload", async () => {
    const s = createSources();
    for (const rule of [weather, hydro, { ...weather, metric: "total_rain_mm" as const, threshold: 1 }]) {
      const ev = await s.get(rule.source).fetch(rule, { now: T0 + 7 * HOUR });
      expect(ev.source).toBe(rule.source);
      expect(ev.url).toMatch(/^fixture:\/\//);
      expect(ev.records).toBe(6);
      const re = recompute(rule, ev.payload, ev.payloadHash);
      expect(re).toEqual({ hashMatches: true, value: ev.value, error: null });
      expect(recompute(rule, ev.payload, "0".repeat(64)).hashMatches).toBe(false);
    }
  });

  it("never answers before the window has any published hour", async () => {
    await expect(createSources().weather.fetch(weather, { now: T0 })).rejects.toMatchObject({ code: "INCOMPLETE" });
  });

  it("raises a SourceError for every injected fault instead of guessing", async () => {
    const s = createSources();
    const cases = { outage: "OUTAGE", timeout: "TIMEOUT", "rate-limited": "RATE_LIMITED", "bad-json": "BAD_PAYLOAD", "bad-schema": "BAD_PAYLOAD", truncated: "INCOMPLETE" } as const;
    for (const [fault, code] of Object.entries(cases)) {
      s.weather.setFault("kyoto", fault as keyof typeof cases);
      const e = await s.weather.fetch(weather, { now: T0 + 7 * HOUR }).catch((x) => x);
      expect(e).toBeInstanceOf(SourceError);
      expect(e.code).toBe(code);
    }
    s.weather.setFault("kyoto", "none");
    await expect(s.weather.fetch(weather, { now: T0 + 7 * HOUR })).resolves.toBeDefined();
  });

  it("refuses a rule for the wrong source and a malformed payload", async () => {
    const s = createSources();
    await expect(s.hydro.fetch(weather, { now: T0 + 7 * HOUR })).rejects.toThrow(/sent to fixture.hydro/);
    expect(() => parseSeries("{}")).toThrow(SourceError);
  });
});
