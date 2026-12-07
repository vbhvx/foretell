/**
 * Spreadcraft (module 88), v1: a deterministic two-sided market maker for one binary contract.
 *
 * It quotes both books (YES/PTS and NO/PTS) around one fair value so the books never offer an
 * arbitrage against minting a complete set:
 *   YES bid = c - h   YES ask = c + h
 *   NO  bid = 100 - c - h   NO ask = 100 - c + h
 * so YES ask + NO ask = 100 + 2h (buying both costs more than minting) and
 *    YES bid + NO bid = 100 - 2h (selling both earns less than merging).
 *
 * Fair value moves halfway toward the latest traded YES price (a NO trade at p counts as YES at
 * 100 - p). The centre is skewed against inventory: holding more YES than NO lowers the centre,
 * which makes YES cheaper to buy from the bot and less attractive to sell to it.
 *
 * Pure function of its inputs, so a logged MarketMake command replays to the same orders.
 */
import { MAX_PRICE, MIN_PRICE, POINT } from "./points.js";

export interface QuoteInput {
  fair: number;
  /** Latest traded YES-equivalent price since the bot last quoted, if any. */
  lastYesPrice: number | null;
  /** Bot's total (available + reserved) YES and NO shares, after cancelling its quotes. */
  yes: number;
  no: number;
  /** Bot's available points in minor units after cancelling its quotes. */
  points: number;
  halfSpread: number;
  size: number;
}

export interface Quote {
  outcome: "YES" | "NO";
  side: "buy" | "sell";
  price: number;
  qty: number;
}

export interface QuotePlan {
  fair: number;
  centre: number;
  mintPairs: number;
  quotes: Quote[];
}

const clamp = (x: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, x));

export function planQuotes(i: QuoteInput): QuotePlan {
  const h = clamp(Math.trunc(i.halfSpread), 1, 20);
  const size = clamp(Math.trunc(i.size), 1, 10_000);
  const fair = clamp(i.lastYesPrice === null ? i.fair : Math.round((i.fair + i.lastYesPrice) / 2), MIN_PRICE, MAX_PRICE);
  const skew = clamp(Math.round((i.yes - i.no) / size), -5, 5);
  const centre = clamp(fair - skew, MIN_PRICE + h, MAX_PRICE - h);

  const yesBid = centre - h;
  const yesAsk = centre + h;
  const noBid = POINT - centre - h;
  const noAsk = POINT - centre + h;

  // Keep enough inventory to show `size` on both asks, with a buffer of 4x.
  const bidCost = (yesBid + noBid) * size;
  const want = Math.max(0, 4 * size - Math.min(i.yes, i.no));
  const affordable = Math.max(0, Math.floor((i.points - bidCost) / POINT));
  const mintPairs = Math.min(want, affordable);
  const yes = i.yes + mintPairs;
  const no = i.no + mintPairs;
  const left = i.points - mintPairs * POINT;

  const quotes: Quote[] = [];
  if (left >= bidCost) {
    quotes.push({ outcome: "YES", side: "buy", price: yesBid, qty: size });
    quotes.push({ outcome: "NO", side: "buy", price: noBid, qty: size });
  }
  if (yes > 0) quotes.push({ outcome: "YES", side: "sell", price: yesAsk, qty: Math.min(size, yes) });
  if (no > 0) quotes.push({ outcome: "NO", side: "sell", price: noAsk, qty: Math.min(size, no) });
  return { fair, centre, mintPairs, quotes };
}
