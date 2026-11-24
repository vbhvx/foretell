import { describe, expect, it } from "vitest";
import { checkText, compare, describeRule, evaluateRule, finalityUntil, HOUR, MINUTE, outcomeOf, ruleHash, validateSpec, type CatalogEvent } from "../src/index.js";
import { iso, spec, T0 } from "./helpers.js";

const NOW = T0 - HOUR;

describe("Charter: contract validation (FR-1, machine-checkable rules)", () => {
  it("accepts a well-formed contract", () => {
    const v = validateSpec(spec(), NOW);
    expect(v.ok).toBe(true);
  });

  it("rejects free-text or unknown rule fields: a rule must be machine-checkable", () => {
    const s = spec() as unknown as { rule: Record<string, unknown> };
    s.rule.note = "resolves YES if it feels like a big week";
    expect(validateSpec(s, NOW).ok).toBe(false);
    const t = spec() as unknown as { rule: Record<string, unknown> };
    t.rule.source = "twitter.vibes";
    expect(validateSpec(t, NOW).ok).toBe(false);
  });

  it("rejects bad windows, thresholds and timing", () => {
    const bad = (s: unknown) => {
      const v = validateSpec(s, NOW);
      expect(v.ok).toBe(false);
      return v.ok ? [] : v.problems.map((p) => p.message).join(" | ");
    };
    expect(bad(spec({}, { windowEnd: iso(T0 - 1000) }))).toMatch(/before windowEnd/);
    expect(bad(spec({}, { threshold: 1.5 }))).toMatch(/integer/);
    expect(bad(spec({}, { minMagnitude: 5.123 }))).toMatch(/two decimals/);
    expect(bad(spec({ closeAt: T0 + 2 * HOUR }))).toMatch(/no later than the observation window ends/);
    expect(bad(spec({ closeAt: NOW - 1 }))).toMatch(/future/);
    expect(bad(spec({ finalityMs: 1000 }))).toBeTruthy();
    expect(bad(spec({}, { dataset: undefined }))).toMatch(/dataset/);
    expect(bad(spec({}, { source: "usgs.earthquakes" }))).toMatch(/only for fixture/);
    expect(bad(spec({}, { region: { minLatitude: 10, maxLatitude: 5, minLongitude: 0, maxLongitude: 1 } }))).toMatch(/below max/);
  });

  it("guardrails: no political, gambling or brand framing", () => {
    for (const q of [
      "Will the president mention earthquakes this week?",
      "Bet now: will an M6 hit Japan this week?",
      "Will a Polymarket-style market list this quake?",
    ]) {
      const v = validateSpec(spec({ question: q }), NOW);
      expect(v.ok, q).toBe(false);
    }
    expect(checkText("An award-winning seismic network")).toEqual([]); // "war" inside a word is fine
    expect(validateSpec(spec({ question: "Will an M5 quake be listed" }), NOW).ok).toBe(false); // needs '?'
  });

  it("finality is measured from the later of close and window end", () => {
    expect(finalityUntil(spec())).toBe(T0 + HOUR + 10 * MINUTE);
  });

  it("rule hash is canonical (key order does not matter)", () => {
    const a = spec().rule;
    const b = Object.fromEntries(Object.entries(a).reverse()) as typeof a;
    expect(ruleHash(b)).toBe(ruleHash(a));
    expect(ruleHash({ ...a, threshold: 2 })).not.toBe(ruleHash(a));
  });
});

describe("rule evaluation", () => {
  const r = spec().rule;
  const ev = (id: string, mag: number | null, t: number, lat = 35, lon = 140): CatalogEvent => ({ id, mag, timeMs: t, latitude: lat, longitude: lon });

  it("counts only events inside the box, the window and the magnitude floor, once each", () => {
    const events = [
      ev("a", 5.0, T0), // on the floor, at window start: counts
      ev("b", 4.99, T0 + 10), // below the floor
      ev("c", 6.1, T0 + HOUR), // at window end: excluded (half-open window)
      ev("d", 5.5, T0 + 100, 10, 140), // outside latitude
      ev("e", null, T0 + 200), // no magnitude yet
      ev("a", 5.0, T0), // duplicate listing
      ev("f", 5.4, T0 + HOUR - 1),
    ];
    expect(evaluateRule(r, events)).toBe(2);
    expect(evaluateRule({ ...r, metric: "max_magnitude", threshold: 5.5 }, events)).toBe(5.4);
    expect(evaluateRule({ ...r, metric: "max_magnitude" }, [])).toBe(0);
  });

  it("compares on exact hundredths (no float drift)", () => {
    expect(compare(0.1 + 0.2, "==", 0.3)).toBe(true);
    expect(compare(5, ">=", 5)).toBe(true);
    expect(compare(5, ">", 5)).toBe(false);
    expect(compare(4.99, "<", 5)).toBe(true);
    expect(outcomeOf(r, 1)).toBe("YES");
    expect(outcomeOf(r, 0)).toBe("NO");
  });

  it("describes the rule in plain English with the named source", () => {
    expect(describeRule(r)).toMatch(/^Resolves YES if the offline demo catalogue .* lists at least 1 earthquake of magnitude 5.0 or higher/);
    expect(describeRule({ ...r, source: "usgs.earthquakes", dataset: undefined })).toMatch(/USGS earthquake catalogue/);
  });
});
