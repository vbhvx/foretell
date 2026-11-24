import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { analytics, planQuotes, portfolio, POINT, MAX_DISPLAY_SPREAD } from "../src/index.js";
import { Harness } from "./helpers.js";

describe("Spreadcraft quoting", () => {
  it("never offers an arbitrage against minting or merging, and stays inside 0.01..0.99", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 99 }),
        fc.option(fc.integer({ min: 1, max: 99 }), { nil: null }),
        fc.nat({ max: 500 }),
        fc.nat({ max: 500 }),
        fc.integer({ min: 1, max: 20 }),
        fc.integer({ min: 1, max: 100 }),
        (fair, last, yes, no, h, size) => {
          const p = planQuotes({ fair, lastYesPrice: last, yes, no, points: 10_000_000, halfSpread: h, size });
          const get = (o: string, s: string) => p.quotes.find((q) => q.outcome === o && q.side === s)!;
          for (const q of p.quotes) expect(q.price >= 1 && q.price <= 99).toBe(true);
          expect(get("YES", "sell").price + get("NO", "sell").price).toBe(POINT + 2 * h);
          expect(get("YES", "buy").price + get("NO", "buy").price).toBe(POINT - 2 * h);
          expect(get("YES", "buy").price).toBeLessThan(get("YES", "sell").price);
        },
      ),
    );
  });

  it("moves fair value toward trades and skews against inventory", () => {
    expect(planQuotes({ fair: 50, lastYesPrice: 70, yes: 0, no: 0, points: 1e6, halfSpread: 2, size: 10 }).fair).toBe(60);
    const longYes = planQuotes({ fair: 50, lastYesPrice: null, yes: 100, no: 0, points: 1e6, halfSpread: 2, size: 10 });
    expect(longYes.centre).toBeLessThan(50);
  });

  it("does not quote bids it can't pay for", () => {
    const p = planQuotes({ fair: 50, lastYesPrice: null, yes: 5, no: 5, points: 10, halfSpread: 2, size: 10 });
    expect(p.quotes.filter((q) => q.side === "buy")).toEqual([]);
    expect(p.mintPairs).toBe(0);
  });
});

describe("Oddsight analytics (FR-6)", () => {
  it("merges both books into a YES-equivalent view with spread, depth and volume", () => {
    const h = new Harness();
    h.user("mm", 1_000_000, "bot");
    h.user("ann");
    const id = h.contract();
    h.ok({ type: "MarketMake", userId: "mm", contractId: id, halfSpread: 3, size: 20 });
    const a = analytics(h.f, id, h.now);
    expect(a.bestBid).toBe(47);
    expect(a.bestAsk).toBe(53);
    expect(a.spread).toBe(6);
    expect(a.mid).toBe(50);
    expect(a.probability).toBe(0.5);
    expect(a.thin).toBe(false);
    expect(a.combined.bids[0]).toEqual([47, 40]); // YES bid 47 x20 + NO ask 53 x20 (as YES bid 47)
    h.ok({ type: "PlaceOrder", userId: "ann", contractId: id, outcome: "YES", side: "buy", orderType: "market", tif: "IOC", qty: 5, clientOrderId: "x" });
    const b = analytics(h.f, id, h.now);
    expect(b.volume).toMatchObject({ trades: 1, shares: 5, points: 5 * 53, last24hShares: 5 });
    expect(b.lastYesPrice).toBe(53);
    expect(b.history).toEqual([{ ts: h.now, yes: 53, qty: 5 }]);
  });

  it("hides the probability of a thin market", () => {
    const h = new Harness();
    h.user("ann");
    h.user("ben");
    const id = h.contract();
    h.ok({ type: "Mint", userId: "ann", contractId: id, pairs: 5 });
    h.ok({ type: "PlaceOrder", userId: "ann", contractId: id, outcome: "YES", side: "sell", orderType: "limit", tif: "GTC", price: 95, qty: 1, clientOrderId: "a" });
    h.ok({ type: "PlaceOrder", userId: "ben", contractId: id, outcome: "YES", side: "buy", orderType: "limit", tif: "GTC", price: 90, qty: 1, clientOrderId: "b" });
    const a = analytics(h.f, id, h.now);
    expect(a.spread).toBeLessThanOrEqual(MAX_DISPLAY_SPREAD);
    expect(a.thin).toBe(true); // 1 share a side is below the display depth
    expect(a.probability).toBeNull();
  });
});

describe("Contingent positions", () => {
  it("tracks holdings, cost, payoff and mark-to-market P&L", () => {
    const h = new Harness();
    h.user("mm", 1_000_000, "bot");
    h.user("ann");
    const id = h.contract();
    h.ok({ type: "MarketMake", userId: "mm", contractId: id, halfSpread: 2, size: 20 });
    h.ok({ type: "PlaceOrder", userId: "ann", contractId: id, outcome: "YES", side: "buy", orderType: "limit", tif: "IOC", price: 60, qty: 10, clientOrderId: "x" });
    const p = portfolio(h.f, "ann", h.now);
    expect(p.positions).toHaveLength(1);
    expect(p.positions[0]).toMatchObject({ contractId: id, yes: 10, no: 0, spent: 520, received: 0, net: -520, payoffIfYes: 1000, payoffIfNo: 0 });
    expect(p.points.available).toBe(100_000 - 520);
    expect(p.positions[0]!.mark).toBe(500); // 10 YES at mid 50
    expect(p.positions[0]!.pnl).toBe(-20);
  });
});
