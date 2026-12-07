/**
 * Points: the only currency in Foretell. Points have NO cash value (INV-8). They are granted on
 * sign-up by simulated issuance and there is no path in the system that converts them to or from
 * anything of real value: no deposits of money, no withdrawals, no transfers out.
 *
 * Amounts are integer "centipoints" (1 point = 100 minor units) so that a share price of 1..99
 * minor units reads as 0.01..0.99 points and a winning share pays exactly 1 point (100 minor).
 */
export const PTS = "PTS";
/** Minor units per point. A complete set (1 YES + 1 NO) is backed by exactly this much collateral. */
export const POINT = 100;
/** Starter grant for a new demo account, in minor units (1,000 points). */
export const STARTER_GRANT = 1_000 * POINT;
/** Prices are minor units per share, strictly between 0 and 1 point. */
export const MIN_PRICE = 1;
export const MAX_PRICE = 99;

export function formatPoints(minor: number | bigint): string {
  const v = typeof minor === "bigint" ? Number(minor) : minor;
  const sign = v < 0 ? "-" : "";
  const a = Math.abs(v);
  return `${sign}${Math.floor(a / POINT).toLocaleString("en-US")}.${String(a % POINT).padStart(2, "0")}`;
}
