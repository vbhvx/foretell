/**
 * Oddsight (module 85): market analytics read from the engine's books and the trade tape.
 *
 * The YES-equivalent view merges both books: a NO ask at p is a YES bid at 100 - p (sell NO =
 * buy YES exposure), and a NO bid at p is a YES ask at 100 - p.
 *
 * Thin-market guard: the implied probability is only displayed when the combined spread is at
 * most MAX_DISPLAY_SPREAD and each side shows at least MIN_DISPLAY_DEPTH shares within 10 of the
 * mid. Otherwise `probability` is null and `thin` is true, so a single small order can't paint
 * a misleading number on the page.
 */
import type { Foretell } from "./machine.js";
import { yesAsset, noAsset } from "./machine.js";
import { POINT } from "./points.js";

export const MAX_DISPLAY_SPREAD = 20;
export const MIN_DISPLAY_DEPTH = 10;

export type Ladder = Array<[price: number, qty: number]>;

export interface ContractAnalytics {
  contractId: string;
  yesBook: { bids: Ladder; asks: Ladder };
  noBook: { bids: Ladder; asks: Ladder };
  /** YES-equivalent combined ladder. */
  combined: { bids: Ladder; asks: Ladder };
  bestBid: number | null;
  bestAsk: number | null;
  spread: number | null;
  mid: number | null;
  /** Implied P(YES) in [0, 1], or null when the market is too thin to display one. */
  probability: number | null;
  thin: boolean;
  depth: { bidShares: number; askShares: number };
  volume: { trades: number; shares: number; points: number; last24hShares: number };
  lastYesPrice: number | null;
  history: Array<{ ts: number; yes: number; qty: number }>;
}

function ladder(levels: Array<[bigint, bigint, number]>): Ladder {
  return levels.map(([p, q]) => [Number(p), Number(q)]);
}

function mergeLadder(a: Ladder, b: Ladder, desc: boolean): Ladder {
  const m = new Map<number, number>();
  for (const [p, q] of [...a, ...b]) m.set(p, (m.get(p) ?? 0) + q);
  return [...m.entries()].sort((x, y) => (desc ? y[0] - x[0] : x[0] - y[0]));
}

export function analytics(f: Foretell, contractId: string, now: number, historyPoints = 200): ContractAnalytics {
  const c = f.contract(contractId);
  if (!c) throw new Error(`unknown contract ${contractId}`);
  const yd = f.ex.market(yesAsset(contractId)) ? f.ex.depth(yesAsset(contractId), 50) : { bids: [], asks: [] };
  const nd = f.ex.market(noAsset(contractId)) ? f.ex.depth(noAsset(contractId), 50) : { bids: [], asks: [] };
  const yesBook = { bids: ladder(yd.bids), asks: ladder(yd.asks) };
  const noBook = { bids: ladder(nd.bids), asks: ladder(nd.asks) };
  const flip = (l: Ladder): Ladder => l.map(([p, q]) => [POINT - p, q]);
  const combined = {
    bids: mergeLadder(yesBook.bids, flip(noBook.asks), true),
    asks: mergeLadder(yesBook.asks, flip(noBook.bids), false),
  };
  const bestBid = combined.bids[0]?.[0] ?? null;
  const bestAsk = combined.asks[0]?.[0] ?? null;
  const spread = bestBid !== null && bestAsk !== null ? bestAsk - bestBid : null;
  const mid = bestBid !== null && bestAsk !== null ? (bestBid + bestAsk) / 2 : null;
  const near = (p: number) => mid !== null && Math.abs(p - mid) <= 10;
  const depth = {
    bidShares: combined.bids.filter(([p]) => near(p)).reduce((s, [, q]) => s + q, 0),
    askShares: combined.asks.filter(([p]) => near(p)).reduce((s, [, q]) => s + q, 0),
  };
  const thin = spread === null || spread > MAX_DISPLAY_SPREAD || depth.bidShares < MIN_DISPLAY_DEPTH || depth.askShares < MIN_DISPLAY_DEPTH;
  const trades = f.trades(contractId);
  const dayAgo = now - 86_400_000;
  const tape = trades.length > historyPoints ? trades.slice(trades.length - historyPoints) : trades;
  return {
    contractId,
    yesBook,
    noBook,
    combined,
    bestBid,
    bestAsk,
    spread,
    mid,
    probability: thin || mid === null ? null : mid / POINT,
    thin,
    depth,
    volume: {
      trades: c.stats.trades,
      shares: c.stats.volumeShares,
      points: c.stats.volumeNotional,
      last24hShares: trades.filter((t) => t.ts >= dayAgo).reduce((s, t) => s + t.qty, 0),
    },
    lastYesPrice: c.stats.lastYesPrice,
    history: tape.map((t) => ({ ts: t.ts, yes: t.yesPrice, qty: t.qty })),
  };
}
