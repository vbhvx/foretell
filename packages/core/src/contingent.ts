/**
 * Contingent (module 87), basics: a forecaster's positions and points across contracts.
 *
 * For each contract the account holds YES and NO shares (available + reserved in open orders).
 *   payoffIfYes = YES x 1 point, payoffIfNo = NO x 1 point (what settlement would pay)
 *   mark        = YES x mid + NO x (1 - mid) at the current combined mid, when there is one
 *   net         = points received from the contract - points spent on it
 *   pnl         = net + mark (or net alone once settled)
 */
import type { ContractStatus, Foretell } from "./machine.js";
import { noAsset, yesAsset } from "./machine.js";
import { analytics } from "./oddsight.js";
import { POINT, PTS } from "./points.js";

export interface Position {
  contractId: string;
  question: string;
  status: ContractStatus;
  yes: number;
  no: number;
  openOrders: number;
  spent: number;
  received: number;
  net: number;
  mark: number | null;
  payoffIfYes: number;
  payoffIfNo: number;
  pnl: number | null;
}

export interface Portfolio {
  userId: string;
  points: { available: number; reserved: number };
  positions: Position[];
  totals: { mark: number; pnl: number; payoffIfAllYes: number; payoffIfAllNo: number };
}

export function portfolio(f: Foretell, userId: string, now: number): Portfolio {
  const positions: Position[] = [];
  for (const c of f.contracts()) {
    if (c.status === "DRAFT") continue;
    const yes = f.holding(userId, yesAsset(c.id));
    const no = f.holding(userId, noAsset(c.id));
    const flow = f.flow(userId, c.id);
    const openOrders = f.openOrders(userId, c.id).length;
    if (yes === 0 && no === 0 && flow.spent === 0 && flow.received === 0 && openOrders === 0) continue;
    const final = c.status === "SETTLED" || c.status === "VOID";
    const a = final ? null : analytics(f, c.id, now, 0);
    const mid = a?.mid ?? null;
    const mark = final ? 0 : mid === null ? null : Math.round(yes * mid + no * (POINT - mid));
    const net = flow.received - flow.spent;
    positions.push({
      contractId: c.id,
      question: c.spec.question,
      status: c.status,
      yes,
      no,
      openOrders,
      spent: flow.spent,
      received: flow.received,
      net,
      mark,
      payoffIfYes: yes * POINT,
      payoffIfNo: no * POINT,
      pnl: mark === null ? null : net + mark,
    });
  }
  const sum = (k: (p: Position) => number) => positions.reduce((s, p) => s + k(p), 0);
  return {
    userId,
    points: { available: Number(f.ex.ledger.available(userId, PTS)), reserved: Number(f.ex.ledger.reserved(userId, PTS)) },
    positions,
    totals: { mark: sum((p) => p.mark ?? 0), pnl: sum((p) => p.pnl ?? p.net), payoffIfAllYes: sum((p) => p.payoffIfYes), payoffIfAllNo: sum((p) => p.payoffIfNo) },
  };
}
