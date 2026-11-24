/**
 * Whole-state checker for Foretell's INV-1..8 on top of the P2 engine's own invariants.
 * Run after every command in the property tests, after recovery in the server, and on demand at
 * GET /v1/admin/invariants.
 */
import { checkInvariants, ISSUANCE, systemKey } from "@counterpoint/engine";
import { verifyChain } from "./forecasts.js";
import type { Foretell } from "./machine.js";
import { POINT, PTS } from "./points.js";
import { ruleHash } from "./rules.js";

export interface Violation {
  invariant: string;
  message: string;
}

export function checkForetell(f: Foretell): Violation[] {
  const v: Violation[] = [];
  const bad = (invariant: string, message: string) => v.push({ invariant, message });

  for (const e of checkInvariants(f.ex)) bad(`P2-${e.invariant}`, e.message);

  for (const c of f.contracts()) {
    if (c.publishedAt === null) continue;
    const y = f.supply(c.id, "YES");
    const n = f.supply(c.id, "NO");
    const e = f.escrow(c.id);
    if (c.settlement) {
      // INV-3: paid out exactly what was locked; nothing left behind.
      if (c.settlement.paidOut !== c.settlement.collateralLocked) bad("INV-3", `${c.id} paid ${c.settlement.paidOut} of ${c.settlement.collateralLocked} locked`);
      if (e !== 0 || y !== 0 || n !== 0) bad("INV-3", `${c.id} final but escrow ${e}, YES ${y}, NO ${n} remain`);
    } else {
      // INV-1: pairs only, each backed by exactly one point.
      if (y !== n) bad("INV-1", `${c.id} YES supply ${y} != NO supply ${n}`);
      if (e !== y * POINT) bad("INV-1", `${c.id} escrow ${e} != ${POINT} x ${y} pairs`);
    }
    // INV-2: one resolution, one settlement, consistent with status.
    if (c.status === "SETTLED" && (!c.resolution || c.settlement?.kind !== "settle")) bad("INV-2", `${c.id} SETTLED without a resolution and settlement`);
    if (c.settlement?.kind === "settle" && c.settlement.outcome !== c.resolution?.outcome) bad("INV-2", `${c.id} settled ${c.settlement.outcome} but resolved ${c.resolution?.outcome}`);
    // INV-4: no trade at or after close; no resolution before finality.
    for (const t of f.trades(c.id)) if (t.ts >= c.spec.closeAt) bad("INV-4", `${c.id} trade ${t.id} at ${t.ts} after close ${c.spec.closeAt}`);
    if (c.resolution && (c.resolution.resolvedAt < c.finalityUntil || c.resolution.retrievedAt < c.finalityUntil)) bad("INV-4", `${c.id} resolved before finality`);
    // INV-5: frozen terms unchanged; frozen no later than the first trade.
    if (c.frozenAt !== null && c.frozenRuleHash !== ruleHash(c.spec.rule)) bad("INV-5", `${c.id} rule changed after freeze`);
    const first = f.trades(c.id)[0];
    if (first && (c.frozenAt === null || c.frozenAt > first.ts)) bad("INV-5", `${c.id} traded before its terms were frozen`);
    // INV-6: evidence complete.
    const r = c.resolution;
    if (r && (!r.url || !/^[0-9a-f]{64}$/.test(r.payloadHash) || !(r.retrievedAt > 0))) bad("INV-6", `${c.id} resolution without complete evidence`);
  }

  // INV-7: the forecast chain verifies.
  const chain = verifyChain(f.forecasts());
  if (!chain.ok) bad("INV-7", `forecast chain broken at ${chain.brokenAt}: ${chain.reason}`);

  // INV-8: points enter only through grants; nothing else ever issued PTS.
  const issued = Number(-f.ex.ledger.balance(systemKey(ISSUANCE, PTS)));
  if (issued !== f.granted) bad("INV-8", `PTS issued ${issued} != granted ${f.granted}`);
  return v;
}

export function assertForetell(f: Foretell): void {
  const v = checkForetell(f);
  if (v.length) throw new Error(`invariants violated:\n${v.map((x) => `${x.invariant}: ${x.message}`).join("\n")}`);
}
