/**
 * Forecaster scoring (Oddsight, module 85): Brier score and calibration bins.
 *
 * Brier score = mean over scored forecasts of (p - o)^2, p in [0, 1], o in {0, 1}.
 * 0 is perfect, 0.25 is what always saying 50% earns, 1 is confidently wrong every time.
 */
import type { ForecastRecord } from "./forecasts.js";

export interface ScoredPair {
  p: number;
  o: 0 | 1;
}

export function brier(pairs: readonly ScoredPair[]): number | null {
  if (pairs.length === 0) return null;
  let s = 0;
  for (const { p, o } of pairs) s += (p - o) ** 2;
  return s / pairs.length;
}

export interface CalibrationBin {
  lo: number;
  hi: number;
  n: number;
  meanForecast: number | null;
  observedRate: number | null;
}

/** Equal-width bins over [0, 1]; p = 1 falls in the last bin. */
export function calibrationBins(pairs: readonly ScoredPair[], bins = 10): CalibrationBin[] {
  const out: CalibrationBin[] = [];
  const acc = Array.from({ length: bins }, () => ({ n: 0, sp: 0, so: 0 }));
  for (const { p, o } of pairs) {
    const i = Math.min(bins - 1, Math.floor(p * bins));
    const a = acc[i]!;
    a.n++;
    a.sp += p;
    a.so += o;
  }
  for (let i = 0; i < bins; i++) {
    const a = acc[i]!;
    out.push({ lo: i / bins, hi: (i + 1) / bins, n: a.n, meanForecast: a.n ? a.sp / a.n : null, observedRate: a.n ? a.so / a.n : null });
  }
  return out;
}

export interface ScoredContract {
  id: string;
  closeAt: number;
  outcome: "YES" | "NO";
}

export interface ForecasterScore {
  userId: string;
  scored: number;
  brier: number | null;
  bins: CalibrationBin[];
}

/**
 * Score every forecaster. For each (forecaster, resolved contract) the LAST forecast made
 * strictly before the contract closed is used; anything at or after close is ignored (INV-7).
 * VOID contracts are not scored.
 */
export function scoreForecasters(forecasts: readonly ForecastRecord[], contracts: readonly ScoredContract[]): ForecasterScore[] {
  const byId = new Map(contracts.map((c) => [c.id, c]));
  const last = new Map<string, ForecastRecord>();
  for (const f of forecasts) {
    const c = byId.get(f.contractId);
    if (!c || f.ts >= c.closeAt) continue;
    last.set(`${f.userId}\u0000${f.contractId}`, f); // chain order: later wins
  }
  const per = new Map<string, ScoredPair[]>();
  for (const f of last.values()) {
    const c = byId.get(f.contractId)!;
    const list = per.get(f.userId) ?? [];
    list.push({ p: f.probability / 100, o: c.outcome === "YES" ? 1 : 0 });
    per.set(f.userId, list);
  }
  return [...per.entries()]
    .map(([userId, pairs]) => ({ userId, scored: pairs.length, brier: brier(pairs), bins: calibrationBins(pairs) }))
    .sort((a, b) => (a.brier ?? 1) - (b.brier ?? 1) || b.scored - a.scored || a.userId.localeCompare(b.userId));
}
