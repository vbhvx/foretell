/**
 * Property tests (spec section 11, FR-5 / INV-1 / INV-3): random trading, then settlement.
 * After every command: pairs only, escrow = 1 point x pairs, plus all P2 engine invariants.
 * After settlement: total paid out = collateral locked, escrow and supply are zero, and every
 * point ever granted is still in some account (no points created or destroyed).
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { checkForetell, noAsset, POINT, PTS, yesAsset, type FCommand } from "../src/index.js";
import { Harness } from "./helpers.js";

const USERS = ["u0", "u1", "u2", "u3"];
const user = fc.constantFrom(...USERS);
const outcome = fc.constantFrom("YES" as const, "NO" as const);
const side = fc.constantFrom("buy" as const, "sell" as const);

type Act =
  | { k: "mint"; u: string; n: number }
  | { k: "merge"; u: string; n: number }
  | { k: "limit"; u: string; o: "YES" | "NO"; s: "buy" | "sell"; p: number; q: number; ioc: boolean }
  | { k: "market"; u: string; o: "YES" | "NO"; s: "buy" | "sell"; q: number }
  | { k: "cancel"; u: string; pick: number }
  | { k: "mm"; h: number; size: number }
  | { k: "forecast"; u: string; p: number };

const act: fc.Arbitrary<Act> = fc.oneof(
  { weight: 2, arbitrary: fc.record({ k: fc.constant("mint" as const), u: user, n: fc.integer({ min: 1, max: 25 }) }) },
  { weight: 1, arbitrary: fc.record({ k: fc.constant("merge" as const), u: user, n: fc.integer({ min: 1, max: 25 }) }) },
  { weight: 3, arbitrary: fc.record({ k: fc.constant("limit" as const), u: user, o: outcome, s: side, p: fc.integer({ min: 1, max: 99 }), q: fc.integer({ min: 1, max: 30 }), ioc: fc.boolean() }) },
  { weight: 3, arbitrary: fc.record({ k: fc.constant("market" as const), u: user, o: outcome, s: side, q: fc.integer({ min: 1, max: 30 }) }) },
  { weight: 1, arbitrary: fc.record({ k: fc.constant("cancel" as const), u: user, pick: fc.nat() }) },
  { weight: 3, arbitrary: fc.record({ k: fc.constant("mm" as const), h: fc.integer({ min: 1, max: 6 }), size: fc.integer({ min: 1, max: 40 }) }) },
  { weight: 1, arbitrary: fc.record({ k: fc.constant("forecast" as const), u: user, p: fc.integer({ min: 0, max: 100 }) }) },
);

const ending = fc.constantFrom("yes", "no", "outage-void", "dispute-void", "dispute-uphold");

function toCommand(h: Harness, id: string, a: Act, i: number): FCommand | null {
  switch (a.k) {
    case "mint":
      return { type: "Mint", userId: a.u, contractId: id, pairs: a.n };
    case "merge":
      return { type: "Merge", userId: a.u, contractId: id, pairs: a.n };
    case "limit":
      return { type: "PlaceOrder", userId: a.u, contractId: id, outcome: a.o, side: a.s, orderType: "limit", tif: a.ioc ? "IOC" : "GTC", price: a.p, qty: a.q, clientOrderId: `c${i}` };
    case "market":
      return { type: "PlaceOrder", userId: a.u, contractId: id, outcome: a.o, side: a.s, orderType: "market", tif: "IOC", qty: a.q, clientOrderId: `c${i}` };
    case "cancel": {
      const open = h.f.openOrders(a.u, id);
      if (!open.length) return null;
      return { type: "CancelOrder", userId: a.u, orderId: open[a.pick % open.length]!.id };
    }
    case "mm":
      return { type: "MarketMake", userId: "mm", contractId: id, halfSpread: a.h, size: a.size };
    case "forecast":
      return { type: "Forecast", userId: a.u, contractId: id, probability: a.p };
  }
}

describe("INV-1 / INV-3 property: collateral equals payout obligation", () => {
  it("holds after every random command and through every kind of ending", () => {
    const stats = { runs: 0, withTrades: 0, withCollateral: 0, trades: 0 };
    fc.assert(
      fc.property(fc.array(act, { minLength: 15, maxLength: 80 }), ending, (acts, end) => {
        const h = new Harness();
        for (const u of USERS) h.user(u, 20_000);
        h.user("mm", 500_000, "bot");
        const id = h.contract();
        acts.forEach((a, i) => {
          const cmd = toCommand(h, id, a, i);
          if (!cmd) return;
          h.now += 1;
          h.run(cmd);
          const v = checkForetell(h.f);
          if (v.length) throw new Error(`after ${cmd.type}: ${v.map((x) => `${x.invariant} ${x.message}`).join("; ")}`);
        });
        const all = [...USERS, "mm"];
        const y = Object.fromEntries(all.map((u) => [u, h.f.holding(u, yesAsset(id))]));
        const n = Object.fromEntries(all.map((u) => [u, h.f.holding(u, noAsset(id))]));
        const pts = (u: string) => Number(h.f.ex.ledger.available(u, PTS) + h.f.ex.ledger.reserved(u, PTS));
        const before = Object.fromEntries(all.map((u) => [u, pts(u)]));
        const locked = h.f.escrow(id);
        stats.runs++;
        stats.trades += h.f.trades(id).length;
        if (h.f.trades(id).length > 0) stats.withTrades++;
        if (locked > 0) stats.withCollateral++;
        expect(locked).toBe(h.f.supply(id, "YES") * POINT);

        const c = h.f.contract(id)!;
        if (end === "outage-void") {
          h.ok({ type: "CloseTrading", contractId: id }, c.spec.closeAt);
          h.ok({ type: "BeginResolution", contractId: id }, c.finalityUntil);
          h.ok({ type: "ResolutionFailed", contractId: id, code: "OUTAGE", detail: "drill", url: "fixture://", retrievedAt: c.finalityUntil }, c.finalityUntil);
          h.ok({ type: "Void", contractId: id, reason: "source unavailable", by: "scheduler" }, c.resolveDeadline);
        } else {
          h.resolve(id, end === "no" ? 0 : 2);
          if (end.startsWith("dispute")) {
            const d = h.ok({ type: "OpenDispute", contractId: id, userId: "u0", reason: "property-test dispute reason" }, c.finalityUntil + 1);
            h.ok({ type: "DecideDispute", disputeId: (d.data.dispute as { id: number }).id, decision: end === "dispute-void" ? "void" : "uphold", reviewer: "r", note: "" }, c.finalityUntil + 2);
          }
          if (h.f.contract(id)!.status === "RESOLVED") {
            h.ok({ type: "Settle", contractId: id }, h.f.contract(id)!.disputeUntil!);
            // INV-2: a second settle changes nothing
            const hash = h.f.ex.stateHash();
            h.ok({ type: "Settle", contractId: id }, h.f.contract(id)!.disputeUntil! + 1);
            expect(h.f.ex.stateHash()).toBe(hash);
          }
        }
        const s = h.f.contract(id)!.settlement!;
        expect(s.collateralLocked).toBe(locked);
        expect(s.paidOut).toBe(locked); // INV-3
        expect(h.f.escrow(id)).toBe(0);
        expect(h.f.supply(id, "YES")).toBe(0);
        expect(h.f.supply(id, "NO")).toBe(0);
        for (const u of all) {
          const expected =
            s.kind === "void" ? (y[u]! + n[u]!) * (POINT / 2) : s.outcome === "YES" ? y[u]! * POINT : n[u]! * POINT;
          expect(pts(u) - before[u]!).toBe(expected);
        }
        // conservation: every granted point is in some account
        expect(all.reduce((sum, u) => sum + pts(u), 0)).toBe(h.f.granted);
        expect(checkForetell(h.f)).toEqual([]);
      }),
      { numRuns: 200 },
    );
    // guard against a vacuous property: most runs really trade and lock collateral
    expect(stats.withTrades / stats.runs).toBeGreaterThan(0.5);
    expect(stats.withCollateral / stats.runs).toBeGreaterThan(0.5);
    console.log(`property runs: ${stats.runs}, with trades: ${stats.withTrades}, total trades: ${stats.trades}`);
  });
});
