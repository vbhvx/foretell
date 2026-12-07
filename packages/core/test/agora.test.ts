/**
 * Agora (module 43.6): domain derivation, directory filtering and sorting (INV-A2), strict query
 * parsing, and INV-A1: trades in any domain conserve payout = collateral through the same engine.
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  agoraEntries,
  checkForetell,
  domainOf,
  domainSummaries,
  filterDirectory,
  HOUR,
  MINUTE,
  parseDirectoryQuery,
  POINT,
  PTS,
  type AgoraEntry,
  type ContractSpec,
  type DomainId,
  type FCommand,
} from "../src/index.js";
import { Harness, iso, spec, T0 } from "./helpers.js";

const end = (hours: number) => iso(T0 + hours * HOUR);

function weatherSpec(question: string, closeH: number, over: Partial<ContractSpec> = {}): ContractSpec {
  return {
    question,
    rule: { source: "fixture.weather", dataset: "kyoto", metric: "max_temp_c", windowStart: iso(T0), windowEnd: end(closeH), op: ">=", threshold: 10 },
    closeAt: T0 + closeH * HOUR,
    finalityMs: 10 * MINUTE,
    disputeWindowMs: 30 * MINUTE,
    resolveDeadlineMs: HOUR,
    initialProbability: 50,
    ...over,
  };
}
function hydroSpec(question: string, closeH: number): ContractSpec {
  return weatherSpec(question, closeH, { rule: { source: "fixture.hydro", dataset: "tama-gauge", metric: "max_level_m", windowStart: iso(T0), windowEnd: end(closeH), op: ">", threshold: 2.5 } });
}
const quakeSpec = (question: string, closeH: number): ContractSpec => spec({ question, closeAt: T0 + closeH * HOUR }, { windowEnd: end(closeH) });

/** A market with contracts in every domain, closing at different times and trading different volumes. */
function world() {
  const h = new Harness();
  h.user("mm", 1_000_000, "bot");
  h.user("ann");
  const ids = {
    q1: h.contract(quakeSpec("Will the demo catalogue list an M5.0+ event in the first three hours?", 3)),
    q2: h.contract(quakeSpec("Will the demo catalogue list an M5.0+ event in the first nine hours?", 9)),
    w1: h.contract(weatherSpec("Will the demo Kyoto station reach 10 C within five hours?", 5)),
    w2: h.contract(weatherSpec("Will the demo Kyoto station reach 10 C within two hours?", 2)),
    h1: h.contract(hydroSpec("Will the demo Tama gauge pass 2.5 m within seven hours?", 7)),
  };
  // volume: w1 trades most, then h1, then q2; q1 and w2 have none
  const buy = (id: string, qty: number, n: string) => {
    h.ok({ type: "MarketMake", userId: "mm", contractId: id, halfSpread: 3, size: 50 });
    h.now += 1;
    h.ok({ type: "PlaceOrder", userId: "ann", contractId: id, outcome: "YES", side: "buy", orderType: "market", tif: "IOC", qty, clientOrderId: n });
  };
  buy(ids.w1, 30, "a");
  buy(ids.h1, 20, "b");
  buy(ids.q2, 10, "c");
  return { h, ids, entries: agoraEntries(h.f, h.now) };
}

describe("domain registry", () => {
  it("derives the domain from the rule's source", () => {
    expect(domainOf("usgs.earthquakes")).toBe("earthquakes");
    expect(domainOf("fixture.quakes")).toBe("earthquakes");
    expect(domainOf("fixture.weather")).toBe("weather");
    expect(domainOf("fixture.hydro")).toBe("hydrology");
  });

  it("builds an entry per published contract with a source badge, and skips drafts", () => {
    const { h, entries, ids } = world();
    h.ok({ type: "CreateContract", createdBy: "curator", spec: weatherSpec("Will the demo Kyoto station reach 10 C within four hours?", 4) });
    const again = agoraEntries(h.f, h.now);
    expect(again).toHaveLength(5);
    const w = entries.find((e) => e.id === ids.w1)!;
    expect(w).toMatchObject({ domain: "weather", source: "fixture.weather", subject: "kyoto" });
    expect(w.badge).toMatchObject({ label: "Demo weather", mode: "offline" });
    expect(w.volumePoints).toBeGreaterThan(0);
    expect(entries.find((e) => e.id === ids.q1)!.badge.mode).toBe("offline");
  });

  it("summarises each domain with counts and volume", () => {
    const { entries } = world();
    const s = Object.fromEntries(domainSummaries(entries).map((d) => [d.id, d]));
    expect(s.earthquakes).toMatchObject({ contracts: 2, open: 2 });
    expect(s.weather).toMatchObject({ contracts: 2, open: 2 });
    expect(s.hydrology).toMatchObject({ contracts: 1, open: 1 });
    expect(s.weather!.volumePoints).toBeGreaterThan(s.hydrology!.volumePoints);
    expect(s.hydrology!.badges.map((b) => b.source)).toEqual(["fixture.hydro"]);
    expect(domainSummaries([]).every((d) => d.contracts === 0 && d.volumePoints === 0)).toBe(true);
  });
});

describe("directory filtering and sorting", () => {
  const { entries, ids } = world();
  const order = (q: Parameters<typeof filterDirectory>[1]) => filterDirectory(entries, q).map((e) => e.id);

  it("filters by domain", () => {
    expect(order({ domain: "weather" }).sort()).toEqual([ids.w1, ids.w2].sort());
    expect(order({ domain: "hydrology" })).toEqual([ids.h1]);
    expect(order({ domain: "earthquakes" })).toHaveLength(2);
    expect(order({})).toHaveLength(5);
  });

  it("sorts by closing time, soonest first, and reverses on request", () => {
    expect(order({ sort: "closing" })).toEqual([ids.w2, ids.q1, ids.w1, ids.h1, ids.q2]);
    expect(order({ sort: "closing", dir: "desc" })).toEqual([ids.q2, ids.h1, ids.w1, ids.q1, ids.w2]);
    expect(order({ domain: "weather" })).toEqual([ids.w2, ids.w1]);
  });

  it("sorts by volume, largest first, ties by id", () => {
    const byVolume = order({ sort: "volume" });
    expect(byVolume.slice(0, 3)).toEqual([ids.w1, ids.h1, ids.q2]);
    const zero = [ids.q1, ids.w2].sort();
    expect(byVolume.slice(3)).toEqual(zero);
    expect(order({ sort: "volume", dir: "asc" }).slice(0, 2)).toEqual(zero);
  });

  it("searches question, id, station and domain words, all words required, case-insensitive", () => {
    expect(order({ q: "KYOTO" }).sort()).toEqual([ids.w1, ids.w2].sort());
    expect(order({ q: "tama" })).toEqual([ids.h1]);
    expect(order({ q: "hydrology" })).toEqual([ids.h1]);
    expect(order({ q: "demo weather" }).sort()).toEqual([ids.w1, ids.w2].sort());
    expect(order({ q: "kyoto tama" })).toEqual([]);
    expect(order({ q: ids.q1 })).toContain(ids.q1);
    expect(order({ q: "   " })).toHaveLength(5);
    expect(order({ domain: "weather", q: "two hours" })).toEqual([ids.w2]);
  });

  it("filters by status group", () => {
    const h = new Harness();
    const a = h.contract(weatherSpec("Will the demo Kyoto station reach 10 C within two hours?", 2));
    const b = h.contract(hydroSpec("Will the demo Tama gauge pass 2.5 m within two hours?", 2));
    h.resolve(b, 3);
    const c = h.f.contract(b)!;
    h.ok({ type: "Settle", contractId: b }, c.disputeUntil!);
    const es = agoraEntries(h.f, h.now);
    const ids = (s: Parameters<typeof filterDirectory>[1]) => filterDirectory(es, s).map((e) => e.id);
    expect(ids({ status: "live" })).toEqual([a]);
    expect(ids({ status: "done" })).toEqual([b]);
    expect(ids({ status: "resolving" })).toEqual([]);
    expect(ids({ status: "all" })).toHaveLength(2);
  });

  it("is deterministic and never mutates its input (INV-A2)", () => {
    fc.assert(
      fc.property(fc.shuffledSubarray(entries, { minLength: 0 }), fc.constantFrom("volume", "closing"), fc.constantFrom("asc", "desc"), (subset, sort, dir) => {
        const copy = [...subset];
        const a = filterDirectory(subset, { sort, dir });
        expect(subset).toEqual(copy);
        // the result is a permutation of the input, in the same order whatever the input order was
        expect(a.map((e) => e.id).sort()).toEqual(subset.map((e) => e.id).sort());
        expect(filterDirectory([...subset].reverse(), { sort, dir })).toEqual(a);
      }),
    );
  });

  it("every domain filter returns only that domain, and the domains partition the directory", () => {
    const parts = (["earthquakes", "weather", "hydrology"] as DomainId[]).flatMap((d) => filterDirectory(entries, { domain: d }));
    expect(parts.map((e: AgoraEntry) => e.id).sort()).toEqual(entries.map((e) => e.id).sort());
  });
});

describe("query parsing is strict", () => {
  it("accepts known values and trims empties", () => {
    expect(parseDirectoryQuery({ domain: "weather", sort: "volume", dir: "asc", status: "live", q: "kyoto" })).toEqual({
      ok: true,
      query: { domain: "weather", sort: "volume", dir: "asc", status: "live", q: "kyoto" },
    });
    expect(parseDirectoryQuery({ domain: "", q: "" })).toEqual({ ok: true, query: {} });
  });
  it("rejects unknown values with a reason instead of defaulting", () => {
    for (const bad of [{ domain: "politics" }, { sort: "popularity" }, { dir: "up" }, { status: "hot" }, { q: "x".repeat(101) }]) {
      const r = parseDirectoryQuery(bad);
      expect(r.ok).toBe(false);
    }
    expect((parseDirectoryQuery({ domain: "politics" }) as { error: string }).error).toMatch(/unknown domain "politics"/);
  });
});

// ------------------------------------------------------------------ INV-A1

const USERS = ["u0", "u1", "u2"];
const domainSpecs: Record<DomainId, () => ContractSpec> = {
  earthquakes: () => quakeSpec("Will the demo catalogue list an M5.0+ event in the first three hours?", 3),
  weather: () => weatherSpec("Will the demo Kyoto station reach 10 C within three hours?", 3),
  hydrology: () => hydroSpec("Will the demo Tama gauge pass 2.5 m within three hours?", 3),
};

type Act = { k: "mint" | "merge"; u: string; n: number } | { k: "limit"; u: string; o: "YES" | "NO"; s: "buy" | "sell"; p: number; q: number } | { k: "market"; u: string; o: "YES" | "NO"; s: "buy" | "sell"; q: number } | { k: "mm"; h: number };
const user = fc.constantFrom(...USERS);
const out = fc.constantFrom("YES" as const, "NO" as const);
const side = fc.constantFrom("buy" as const, "sell" as const);
const act: fc.Arbitrary<Act> = fc.oneof(
  fc.record({ k: fc.constantFrom("mint" as const, "merge" as const), u: user, n: fc.integer({ min: 1, max: 20 }) }),
  fc.record({ k: fc.constant("limit" as const), u: user, o: out, s: side, p: fc.integer({ min: 1, max: 99 }), q: fc.integer({ min: 1, max: 25 }) }),
  fc.record({ k: fc.constant("market" as const), u: user, o: out, s: side, q: fc.integer({ min: 1, max: 25 }) }),
  fc.record({ k: fc.constant("mm" as const), h: fc.integer({ min: 1, max: 6 }) }),
);

function command(id: string, a: Act, i: number): FCommand {
  switch (a.k) {
    case "mint":
      return { type: "Mint", userId: a.u, contractId: id, pairs: a.n };
    case "merge":
      return { type: "Merge", userId: a.u, contractId: id, pairs: a.n };
    case "limit":
      return { type: "PlaceOrder", userId: a.u, contractId: id, outcome: a.o, side: a.s, orderType: "limit", tif: "GTC", price: a.p, qty: a.q, clientOrderId: `c${i}` };
    case "market":
      return { type: "PlaceOrder", userId: a.u, contractId: id, outcome: a.o, side: a.s, orderType: "market", tif: "IOC", qty: a.q, clientOrderId: `c${i}` };
    case "mm":
      return { type: "MarketMake", userId: "mm", contractId: id, halfSpread: a.h, size: 30 };
  }
}

describe("INV-A1: payout equals collateral in every domain", () => {
  for (const domain of ["earthquakes", "weather", "hydrology"] as DomainId[]) {
    it(`${domain}: random trades, resolution and settlement conserve points`, () => {
      let withCollateral = 0;
      let runs = 0;
      fc.assert(
        fc.property(fc.array(act, { minLength: 10, maxLength: 50 }), fc.constantFrom("YES", "NO", "VOID"), (acts, ending) => {
          const h = new Harness();
          for (const u of USERS) h.user(u, 20_000);
          h.user("mm", 500_000, "bot");
          const id = h.contract(domainSpecs[domain]());
          expect(domainOf(h.f.contract(id)!.spec.rule.source)).toBe(domain);
          acts.forEach((a, i) => {
            h.now += 1;
            h.run(command(id, a, i));
          });
          expect(checkForetell(h.f)).toEqual([]);
          const locked = h.f.escrow(id);
          runs++;
          if (locked > 0) withCollateral++;
          expect(locked).toBe(h.f.supply(id, "YES") * POINT);
          const c = h.f.contract(id)!;
          if (ending === "VOID") {
            h.ok({ type: "CloseTrading", contractId: id }, c.spec.closeAt);
            h.ok({ type: "BeginResolution", contractId: id }, c.finalityUntil);
            h.ok({ type: "ResolutionFailed", contractId: id, code: "OUTAGE", detail: "drill", url: "fixture://", retrievedAt: c.finalityUntil }, c.finalityUntil);
            h.ok({ type: "Void", contractId: id, reason: "source unavailable", by: "scheduler" }, c.resolveDeadline);
          } else {
            // a value on either side of the rule's threshold in this domain
            const yesValue = domain === "earthquakes" ? 2 : 50;
            h.resolve(id, ending === "YES" ? yesValue : 0);
            h.ok({ type: "Settle", contractId: id }, h.f.contract(id)!.disputeUntil!);
          }
          const s = h.f.contract(id)!.settlement!;
          expect(s.kind).toBe(ending === "VOID" ? "void" : "settle");
          if (ending !== "VOID") expect(s.outcome).toBe(ending);
          expect(s.collateralLocked).toBe(locked);
          expect(s.paidOut).toBe(locked);
          expect(h.f.escrow(id)).toBe(0);
          expect(h.f.supply(id, "YES")).toBe(0);
          const all = [...USERS, "mm"];
          const total = all.reduce((sum, u) => sum + Number(h.f.ex.ledger.available(u, PTS) + h.f.ex.ledger.reserved(u, PTS)), 0);
          expect(total).toBe(h.f.granted);
          expect(checkForetell(h.f)).toEqual([]);
        }),
        { numRuns: 60 },
      );
      expect(withCollateral / runs).toBeGreaterThan(0.5); // not a vacuous property
    });
  }
});
