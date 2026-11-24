import { describe, expect, it } from "vitest";
import { assertForetell, checkForetell, Foretell, HOUR, MINUTE, POINT, PTS, TRANSITIONS, canTransition, yesAsset, noAsset } from "../src/index.js";
import { Harness, spec, T0 } from "./helpers.js";

function setup() {
  const h = new Harness();
  h.user("alice");
  h.user("bob");
  const id = h.contract();
  return { h, id };
}

describe("lifecycle state machine", () => {
  it("only allows the documented transitions", () => {
    expect(canTransition("DRAFT", "OPEN")).toBe(true);
    expect(canTransition("OPEN", "RESOLVED")).toBe(false);
    expect(canTransition("SETTLED", "VOID")).toBe(false);
    expect(TRANSITIONS.VOID).toEqual([]);
  });
});

describe("INV-1 complete sets and FR-2 trading on the P2 book", () => {
  it("mints pairs backed by exactly one point, trades YES on the engine book, merges back", () => {
    const { h, id } = setup();
    h.ok({ type: "Mint", userId: "alice", contractId: id, pairs: 10 });
    expect(h.f.escrow(id)).toBe(10 * POINT);
    expect(h.f.supply(id, "YES")).toBe(10);
    expect(h.f.supply(id, "NO")).toBe(10);
    // alice sells 4 YES at 0.62; bob buys 3 at up to 0.65 and pays the maker's price
    h.ok({ type: "PlaceOrder", userId: "alice", contractId: id, outcome: "YES", side: "sell", orderType: "limit", tif: "GTC", price: 62, qty: 4, clientOrderId: "a1" });
    const r = h.ok({ type: "PlaceOrder", userId: "bob", contractId: id, outcome: "YES", side: "buy", orderType: "limit", tif: "IOC", price: 65, qty: 3, clientOrderId: "b1" });
    expect((r.data.order as { state: string }).state).toBe("FILLED");
    expect(h.f.holding("bob", yesAsset(id))).toBe(3);
    expect(Number(h.f.ex.ledger.available("bob", PTS))).toBe(100_000 - 3 * 62);
    expect(h.f.trades(id)).toHaveLength(1);
    // merge 5 complete sets back to points
    h.ok({ type: "Merge", userId: "alice", contractId: id, pairs: 5 });
    expect(h.f.escrow(id)).toBe(5 * POINT);
    // can't merge more pairs than held (alice has 7 YES incl. 1 reserved... only 6 available after selling 3)
    expect(h.run({ type: "Merge", userId: "alice", contractId: id, pairs: 6 }).code).toBe("INSUFFICIENT_FUNDS");
    assertForetell(h.f);
  });

  it("rejects prices outside 0.01..0.99 and unfunded mints", () => {
    const { h, id } = setup();
    const o = { type: "PlaceOrder" as const, userId: "alice", contractId: id, outcome: "YES" as const, side: "buy" as const, orderType: "limit" as const, tif: "GTC" as const, qty: 1 };
    expect(h.run({ ...o, price: 0, clientOrderId: "p0" }).code).toBe("INVALID_PRICE");
    expect(h.run({ ...o, price: 100, clientOrderId: "p100" }).code).toBe("INVALID_PRICE");
    expect(h.run({ type: "Mint", userId: "alice", contractId: id, pairs: 1001 }).code).toBe("INSUFFICIENT_FUNDS");
    assertForetell(h.f);
  });

  it("duplicate clientOrderId is answered from state (idempotent order entry)", () => {
    const { h, id } = setup();
    const cmd = { type: "PlaceOrder" as const, userId: "bob", contractId: id, outcome: "NO" as const, side: "buy" as const, orderType: "limit" as const, tif: "GTC" as const, price: 40, qty: 2, clientOrderId: "dup" };
    h.ok(cmd);
    expect(h.f.precheck(cmd)?.duplicate).toBe(true);
    expect(h.f.precheck({ ...cmd, qty: 3 })?.code).toBe("DUPLICATE_ORDER");
  });
});

describe("INV-5 terms freeze at the first trade", () => {
  it("allows edits before any trade, rejects them after", () => {
    const { h, id } = setup();
    h.ok({ type: "EditContract", contractId: id, spec: spec({ initialProbability: 30 }) });
    expect(h.f.contract(id)!.frozenAt).toBeNull();
    h.ok({ type: "Mint", userId: "alice", contractId: id, pairs: 1 });
    const c = h.f.contract(id)!;
    expect(c.frozenAt).toBe(h.now);
    const r = h.run({ type: "EditContract", contractId: id, spec: spec({}, { threshold: 3 }) });
    expect(r.code).toBe("CONTRACT_FROZEN");
    expect(h.f.contract(id)!.spec.rule.threshold).toBe(1);
    // tampering with the in-memory rule is caught by the checker
    (h.f.contract(id)!.spec.rule as { threshold: number }).threshold = 3;
    expect(checkForetell(h.f).map((v) => v.invariant)).toContain("INV-5");
  });
});

describe("INV-4 time gates", () => {
  it("no trading, minting or forecasting at or after close, even before CloseTrading runs", () => {
    const { h, id } = setup();
    const close = h.f.contract(id)!.spec.closeAt;
    h.ok({ type: "Mint", userId: "alice", contractId: id, pairs: 2 }, close - 1);
    expect(h.run({ type: "Mint", userId: "alice", contractId: id, pairs: 1 }, close).code).toBe("TRADING_CLOSED");
    expect(
      h.run({ type: "PlaceOrder", userId: "alice", contractId: id, outcome: "YES", side: "sell", orderType: "limit", tif: "GTC", price: 50, qty: 1, clientOrderId: "late" }, close).code,
    ).toBe("TRADING_CLOSED");
    expect(h.run({ type: "Forecast", userId: "alice", contractId: id, probability: 70 }, close).code).toBe("FORECASTS_CLOSED");
    expect(h.run({ type: "CloseTrading", contractId: id }, close - 1).code).toBe("TOO_EARLY");
  });

  it("closing cancels resting orders and releases reservations", () => {
    const { h, id } = setup();
    h.ok({ type: "PlaceOrder", userId: "bob", contractId: id, outcome: "YES", side: "buy", orderType: "limit", tif: "GTC", price: 30, qty: 10, clientOrderId: "rest" });
    expect(Number(h.f.ex.ledger.reserved("bob", PTS))).toBe(300);
    h.ok({ type: "CloseTrading", contractId: id }, h.f.contract(id)!.spec.closeAt);
    expect(Number(h.f.ex.ledger.reserved("bob", PTS))).toBe(0);
    expect(h.f.openOrders("bob")).toHaveLength(0);
  });

  it("no resolution before close + finality; no evidence read before finality", () => {
    const { h, id } = setup();
    const c = h.f.contract(id)!;
    h.ok({ type: "CloseTrading", contractId: id }, c.spec.closeAt);
    expect(h.run({ type: "BeginResolution", contractId: id }, c.finalityUntil - 1).code).toBe("TOO_EARLY");
    expect(h.run({ type: "RecordResolution", contractId: id, evidence: h.evidence(id, 1, c.finalityUntil) }, c.finalityUntil).code).toBe("NOT_RESOLVING");
    h.ok({ type: "BeginResolution", contractId: id }, c.finalityUntil);
    expect(h.run({ type: "RecordResolution", contractId: id, evidence: h.evidence(id, 1, c.finalityUntil - 1) }, c.finalityUntil).code).toBe("EVIDENCE_TOO_EARLY");
    expect(h.f.contract(id)!.resolution).toBeNull();
  });
});

describe("INV-6 evidence and INV-2 resolve once, settle once", () => {
  it("records evidence, refuses a second resolution, settles exactly once", () => {
    const { h, id } = setup();
    h.ok({ type: "Mint", userId: "alice", contractId: id, pairs: 10 });
    h.ok({ type: "PlaceOrder", userId: "alice", contractId: id, outcome: "YES", side: "sell", orderType: "limit", tif: "GTC", price: 55, qty: 4, clientOrderId: "s" });
    h.ok({ type: "PlaceOrder", userId: "bob", contractId: id, outcome: "YES", side: "buy", orderType: "limit", tif: "GTC", price: 55, qty: 4, clientOrderId: "b" });
    h.resolve(id, 3); // 3 >= 1: YES
    const c = h.f.contract(id)!;
    expect(c.resolution).toMatchObject({ outcome: "YES", value: 3, url: "fixture://quakes/query", payloadHash: "a".repeat(64), retrievedAt: c.finalityUntil });
    expect(h.run({ type: "RecordResolution", contractId: id, evidence: h.evidence(id, 0, c.finalityUntil) }, c.finalityUntil + 1).code).toBe("ALREADY_RESOLVED");
    expect(h.run({ type: "Settle", contractId: id }, c.disputeUntil! - 1).code).toBe("TOO_EARLY");

    const before = { alice: Number(h.f.ex.ledger.available("alice", PTS)), bob: Number(h.f.ex.ledger.available("bob", PTS)) };
    const s1 = h.ok({ type: "Settle", contractId: id }, c.disputeUntil!);
    expect(s1.data.settlement).toMatchObject({ kind: "settle", outcome: "YES", collateralLocked: 1000, paidOut: 1000 });
    // winners: alice holds 6 YES, bob 4 YES -> 1 point each
    expect(Number(h.f.ex.ledger.available("alice", PTS)) - before.alice).toBe(600);
    expect(Number(h.f.ex.ledger.available("bob", PTS)) - before.bob).toBe(400);
    const hash = h.f.ex.stateHash();
    // settle again: precheck answers it without logging; applying anyway changes nothing
    expect(h.f.precheck({ type: "Settle", contractId: id })?.duplicate).toBe(true);
    const s2 = h.ok({ type: "Settle", contractId: id }, c.disputeUntil! + 5);
    expect(s2.data.duplicate).toBe(true);
    expect(s2.engine).toHaveLength(0);
    expect(h.f.ex.stateHash()).toBe(hash);
    expect(h.f.contract(id)!.status).toBe("SETTLED");
    assertForetell(h.f);
  });

  it("NO outcome pays NO holders and burns YES", () => {
    const { h, id } = setup();
    h.ok({ type: "Mint", userId: "alice", contractId: id, pairs: 5 });
    h.ok({ type: "PlaceOrder", userId: "alice", contractId: id, outcome: "NO", side: "sell", orderType: "limit", tif: "GTC", price: 50, qty: 5, clientOrderId: "s" });
    h.ok({ type: "PlaceOrder", userId: "bob", contractId: id, outcome: "NO", side: "buy", orderType: "market", tif: "IOC", qty: 5, clientOrderId: "b" });
    h.resolve(id, 0);
    h.ok({ type: "Settle", contractId: id }, h.f.contract(id)!.disputeUntil!);
    expect(h.f.contract(id)!.settlement).toMatchObject({ outcome: "NO", paidOut: 500, holders: 2 });
    expect(Number(h.f.ex.ledger.available("bob", PTS))).toBe(100_000 - 250 + 500);
    expect(h.f.holding("alice", yesAsset(id))).toBe(0);
    expect(h.f.holding("bob", noAsset(id))).toBe(0);
    assertForetell(h.f);
  });
});

describe("FR-4 disputes", () => {
  function resolved() {
    const { h, id } = setup();
    h.ok({ type: "Mint", userId: "alice", contractId: id, pairs: 4 });
    h.resolve(id, 2);
    return { h, id, c: h.f.contract(id)! };
  }

  it("uphold: settlement waits for the decision, then pays as resolved", () => {
    const { h, id, c } = resolved();
    const d = h.ok({ type: "OpenDispute", contractId: id, userId: "bob", reason: "the catalogue was revised after the read" }, c.resolution!.resolvedAt + MINUTE);
    expect(h.f.contract(id)!.status).toBe("DISPUTED");
    expect(h.run({ type: "Settle", contractId: id }, c.disputeUntil! + 1).code).toBe("NOT_RESOLVED");
    expect(h.run({ type: "OpenDispute", contractId: id, userId: "alice", reason: "second opinion please thanks" }, c.resolution!.resolvedAt + 2 * MINUTE).code).toBe("NOT_DISPUTABLE");
    const disputeId = (d.data.dispute as { id: number }).id;
    h.ok({ type: "DecideDispute", disputeId, decision: "uphold", reviewer: "reviewer", note: "re-read the payload; value stands" }, c.disputeUntil! + 2);
    expect(h.f.dispute(disputeId)).toMatchObject({ status: "UPHELD", reviewer: "reviewer" });
    expect(h.run({ type: "DecideDispute", disputeId, decision: "void", reviewer: "r", note: "" }, c.disputeUntil! + 3).code).toBe("DISPUTE_DECIDED");
    h.ok({ type: "Settle", contractId: id }, c.disputeUntil! + 3);
    expect(h.f.contract(id)!.settlement).toMatchObject({ kind: "settle", outcome: "YES", paidOut: 400 });
    assertForetell(h.f);
  });

  it("void: the resolution is annulled and each share refunds half a point", () => {
    const { h, id, c } = resolved();
    const d = h.ok({ type: "OpenDispute", contractId: id, userId: "alice", reason: "the region box in the rule was misread" }, c.resolution!.resolvedAt + 1);
    const before = Number(h.f.ex.ledger.available("alice", PTS));
    h.ok({ type: "DecideDispute", disputeId: (d.data.dispute as { id: number }).id, decision: "void", reviewer: "reviewer", note: "ambiguous" }, c.resolution!.resolvedAt + 2);
    expect(h.f.contract(id)!.status).toBe("VOID");
    expect(Number(h.f.ex.ledger.available("alice", PTS)) - before).toBe(400); // 4 YES + 4 NO at 0.5
    expect(h.run({ type: "Settle", contractId: id }, c.disputeUntil! + 1).code).toBe("ALREADY_VOID");
    assertForetell(h.f);
  });

  it("disputes close with the window, and need a reason", () => {
    const { h, id, c } = resolved();
    expect(h.run({ type: "OpenDispute", contractId: id, userId: "bob", reason: "short" }, c.resolution!.resolvedAt + 1).code).toBe("INVALID_REASON");
    expect(h.run({ type: "OpenDispute", contractId: id, userId: "bob", reason: "far too late to complain now" }, c.disputeUntil!).code).toBe("DISPUTE_WINDOW_CLOSED");
  });
});

describe("NFR-2 a source outage never settles wrongly", () => {
  it("failed attempts leave the contract unresolved; after the deadline it is VOID and collateral returns", () => {
    const { h, id } = setup();
    h.ok({ type: "Mint", userId: "alice", contractId: id, pairs: 3 });
    const c = h.f.contract(id)!;
    h.ok({ type: "CloseTrading", contractId: id }, c.spec.closeAt);
    h.ok({ type: "BeginResolution", contractId: id }, c.finalityUntil);
    for (let i = 1; i <= 3; i++) {
      h.ok({ type: "ResolutionFailed", contractId: id, code: "OUTAGE", detail: "503", url: "fixture://x", retrievedAt: c.finalityUntil + i * MINUTE }, c.finalityUntil + i * MINUTE);
    }
    expect(h.f.contract(id)).toMatchObject({ status: "RESOLVING", attempts: 3, resolution: null, settlement: null });
    expect(h.run({ type: "Settle", contractId: id }, c.resolveDeadline).code).toBe("NOT_RESOLVED");
    expect(h.run({ type: "Void", contractId: id, reason: "source unavailable", by: "scheduler" }, c.resolveDeadline - 1).code).toBe("TOO_EARLY");
    const before = Number(h.f.ex.ledger.available("alice", PTS));
    h.ok({ type: "Void", contractId: id, reason: "source unavailable", by: "scheduler" }, c.resolveDeadline);
    expect(h.f.contract(id)!.settlement).toMatchObject({ kind: "void", collateralLocked: 300, paidOut: 300 });
    expect(Number(h.f.ex.ledger.available("alice", PTS)) - before).toBe(300);
    assertForetell(h.f);
  });

  it("evidence from a different source than the frozen one is refused", () => {
    const { h, id } = setup();
    const c = h.f.contract(id)!;
    h.ok({ type: "CloseTrading", contractId: id }, c.spec.closeAt);
    h.ok({ type: "BeginResolution", contractId: id }, c.finalityUntil);
    const ev = { ...h.evidence(id, 1, c.finalityUntil), source: "usgs.earthquakes" as const };
    expect(h.run({ type: "RecordResolution", contractId: id, evidence: ev }, c.finalityUntil).code).toBe("BAD_EVIDENCE");
    const noHash = { ...h.evidence(id, 1, c.finalityUntil), payloadHash: "" };
    expect(h.run({ type: "RecordResolution", contractId: id, evidence: noHash }, c.finalityUntil).code).toBe("BAD_EVIDENCE");
  });
});

describe("INV-8 points have no cash value", () => {
  it("points enter only through the sign-up grant; there is no command that takes them out", () => {
    const { h } = setup();
    expect(h.f.granted).toBe(200_000);
    assertForetell(h.f);
    // the command set has no deposit-of-money, withdraw, cash-out or transfer-to-user operation
    const commandTypes = ["RegisterUser", "DeleteUser", "CreateContract", "EditContract", "PublishContract", "Mint", "Merge", "PlaceOrder", "CancelOrder", "MarketMake", "CloseTrading", "BeginResolution", "ResolutionFailed", "RecordResolution", "OpenDispute", "DecideDispute", "Settle", "Void", "Forecast"];
    expect(commandTypes.filter((t) => /withdraw|cash|redeem|payout|transfer|deposit/i.test(t))).toEqual([]);
    expect(h.run({ type: "Withdraw" } as never).code).toBe("UNKNOWN_COMMAND");
  });
});

describe("determinism (NFR-1)", () => {
  it("replaying the log rebuilds the same engine state hash and contract states", () => {
    const { h, id } = setup();
    h.user("mm", 1_000_000, "bot");
    h.ok({ type: "MarketMake", userId: "mm", contractId: id, halfSpread: 2, size: 20 });
    h.ok({ type: "PlaceOrder", userId: "bob", contractId: id, outcome: "YES", side: "buy", orderType: "market", tif: "IOC", qty: 5, clientOrderId: "x" });
    h.ok({ type: "MarketMake", userId: "mm", contractId: id, halfSpread: 2, size: 20 }, h.now + 1);
    h.ok({ type: "Forecast", userId: "alice", contractId: id, probability: 64 });
    h.resolve(id, 1);
    h.ok({ type: "Settle", contractId: id }, h.f.contract(id)!.disputeUntil!);
    const g = new Foretell();
    for (const env of h.log) g.apply(env);
    expect(g.ex.stateHash()).toBe(h.f.ex.stateHash());
    expect(g.contract(id)).toEqual(h.f.contract(id));
    expect(g.forecasts()).toEqual(h.f.forecasts());
  });
});

void T0;
void HOUR;
