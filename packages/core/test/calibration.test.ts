import { describe, expect, it } from "vitest";
import { appendForecast, brier, calibrationBins, checkForetell, forecastHash, GENESIS_HASH, scoreForecasters, verifyChain, type ForecastRecord } from "../src/index.js";
import { Harness } from "./helpers.js";

describe("calibration math (FR-6)", () => {
  it("Brier score matches hand-computed values", () => {
    expect(brier([])).toBeNull();
    expect(brier([{ p: 1, o: 1 }])).toBe(0);
    expect(brier([{ p: 1, o: 0 }])).toBe(1);
    expect(brier([{ p: 0.5, o: 1 }, { p: 0.5, o: 0 }])).toBe(0.25);
    // (0.8-1)^2=0.04, (0.3-0)^2=0.09, (0.6-0)^2=0.36 -> 0.49/3
    expect(brier([{ p: 0.8, o: 1 }, { p: 0.3, o: 0 }, { p: 0.6, o: 0 }])).toBeCloseTo(0.49 / 3, 12);
  });

  it("calibration bins group forecasts and report observed frequency", () => {
    const bins = calibrationBins([
      { p: 0.72, o: 1 },
      { p: 0.78, o: 0 },
      { p: 0.75, o: 1 },
      { p: 0.05, o: 0 },
      { p: 1, o: 1 },
    ]);
    expect(bins).toHaveLength(10);
    expect(bins[7]).toEqual({ lo: 0.7, hi: 0.8, n: 3, meanForecast: expect.closeTo(0.75, 12), observedRate: expect.closeTo(2 / 3, 12) });
    expect(bins[0]!.n).toBe(1);
    expect(bins[9]!.n).toBe(1); // p = 1 lands in the last bin
    expect(bins[4]).toMatchObject({ n: 0, meanForecast: null, observedRate: null });
  });

  it("scoreboard uses each forecaster's last forecast strictly before close (no hindsight)", () => {
    const chain: ForecastRecord[] = [];
    appendForecast(chain, "ann", "C1", 20, 100);
    appendForecast(chain, "ann", "C1", 90, 200); // last before close: counts
    appendForecast(chain, "ann", "C1", 100, 1000); // at close: ignored
    appendForecast(chain, "ben", "C1", 40, 300);
    appendForecast(chain, "ben", "C2", 70, 300); // C2 is not scored (void / unresolved)
    const s = scoreForecasters(chain, [{ id: "C1", closeAt: 1000, outcome: "YES" }]);
    expect(s.map((x) => [x.userId, x.scored, x.brier])).toEqual([
      ["ann", 1, expect.closeTo(0.01, 12)],
      ["ben", 1, expect.closeTo(0.36, 12)],
    ]);
  });
});

describe("INV-7 tamper-evident forecast chain", () => {
  function chain(): ForecastRecord[] {
    const c: ForecastRecord[] = [];
    appendForecast(c, "ann", "C1", 60, 10);
    appendForecast(c, "ben", "C1", 30, 20);
    appendForecast(c, "ann", "C2", 80, 30);
    return c;
  }

  it("verifies an untouched chain and links each record to the previous hash", () => {
    const c = chain();
    expect(c[0]!.prevHash).toBe(GENESIS_HASH);
    expect(c[1]!.prevHash).toBe(c[0]!.hash);
    expect(c[2]!.hash).toBe(forecastHash(c[1]!.hash, 3, "ann", "C2", 80, 30));
    expect(verifyChain(c)).toMatchObject({ ok: true, length: 3, head: c[2]!.hash });
  });

  it("detects an edited probability, a backdated timestamp, a deletion and a re-hashed forgery", () => {
    const edited = chain();
    edited[1] = { ...edited[1]!, probability: 95 };
    expect(verifyChain(edited)).toMatchObject({ ok: false, brokenAt: 2 });

    const backdated = chain();
    backdated[2] = { ...backdated[2]!, ts: 5 };
    expect(verifyChain(backdated).ok).toBe(false);

    const deleted = chain();
    deleted.splice(1, 1);
    expect(verifyChain(deleted).ok).toBe(false);

    // forging record 2 with a fresh hash still breaks record 3's link
    const forged = chain();
    const f = forged[1]!;
    forged[1] = { ...f, probability: 95, hash: forecastHash(f.prevHash, f.id, f.userId, f.contractId, 95, f.ts) };
    expect(verifyChain(forged)).toMatchObject({ ok: false, brokenAt: 3 });
  });

  it("the machine stamps forecasts with the log's time, and the checker flags tampering", () => {
    const h = new Harness();
    h.user("ann");
    const id = h.contract();
    const r = h.ok({ type: "Forecast", userId: "ann", contractId: id, probability: 70 }, h.now + 123);
    expect((r.data.forecast as ForecastRecord).ts).toBe(h.now + 123);
    expect(checkForetell(h.f)).toEqual([]);
    (h.f.forecasts()[0] as { probability: number }).probability = 99;
    expect(checkForetell(h.f).map((v) => v.invariant)).toContain("INV-7");
  });
});
