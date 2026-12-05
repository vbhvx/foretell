import { useState } from "react";
import { api } from "../api";
import { CalibrationChart, type Bin } from "../charts";
import { usePoll } from "../hooks";

interface Board {
  scoredContracts: number;
  forecasts: number;
  board: Array<{ userId: string; name: string; scored: number; brier: number | null; bins: Bin[] }>;
}
interface Verify {
  stored: { ok: boolean; length: number; head: string; brokenAt: number | null; reason: string | null };
  headsMatch: boolean;
}

export function Scoreboard() {
  const { data, error } = usePoll(() => api<Board>("/v1/scoreboard"), [], 10000);
  const { data: v } = usePoll(() => api<Verify>("/v1/forecasts/verify"), [], 15000);
  const [sel, setSel] = useState<string | null>(null);
  if (error) return <div className="note err">{error}</div>;
  if (!data) return <div className="empty">Loading scores...</div>;
  const chosen = data.board.find((b) => b.userId === sel) ?? data.board[0];
  return (
    <>
      <h1>Forecaster scoreboard</h1>
      <p className="muted" style={{ marginTop: 0 }}>
        Brier score over settled contracts: the mean of (forecast − outcome)², where 0 is perfect and 0.25 is what always saying 50% earns. Only each forecaster's last forecast before the
        contract closed counts.
      </p>
      {v && (
        <div className={`note ${v.stored.ok && v.headsMatch ? "ok" : "err"}`} style={{ marginBottom: 16 }}>
          {v.stored.ok && v.headsMatch
            ? `Forecast chain verified: ${v.stored.length} forecasts, each hash links to the one before (head ${v.stored.head.slice(0, 16)}...).`
            : `Forecast chain check FAILED at record ${v.stored.brokenAt}: ${v.stored.reason ?? "stored head differs from the log"}.`}
        </div>
      )}
      <div className="grid cols-2">
        <div className="card wrap">
          <h2>
            {data.board.length} forecasters · {data.scoredContracts} settled contracts
          </h2>
          {data.board.length === 0 ? (
            <div className="empty">No settled contracts with forecasts yet.</div>
          ) : (
            <table className="data">
              <thead>
                <tr>
                  <th>#</th>
                  <th>Forecaster</th>
                  <th className="r">Scored</th>
                  <th className="r">Brier</th>
                </tr>
              </thead>
              <tbody>
                {data.board.map((b, i) => (
                  <tr key={b.userId} onClick={() => setSel(b.userId)} style={{ cursor: "pointer", background: chosen?.userId === b.userId ? "var(--surface-2)" : undefined }}>
                    <td className="num">{i + 1}</td>
                    <td>
                      <button className="btn" style={{ padding: "2px 8px" }} onClick={() => setSel(b.userId)} aria-pressed={chosen?.userId === b.userId}>
                        {b.name}
                      </button>
                    </td>
                    <td className="r num">{b.scored}</td>
                    <td className="r num">{b.brier === null ? "n/a" : b.brier.toFixed(3)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
        <div className="card">
          <h2>Calibration{chosen ? `: ${chosen.name}` : ""}</h2>
          <p className="small muted" style={{ marginTop: -6 }}>
            Each dot is a band of forecasts: how sure they were (across) against how often YES happened (up). Dots on the dashed line are well calibrated.
          </p>
          {chosen ? <CalibrationChart bins={chosen.bins} /> : <div className="empty">Nothing to plot yet.</div>}
          {chosen && (
            <details>
              <summary className="small">Table view</summary>
              <table className="data">
                <thead>
                  <tr>
                    <th>Band</th>
                    <th className="r">Forecasts</th>
                    <th className="r">Mean forecast</th>
                    <th className="r">YES rate</th>
                  </tr>
                </thead>
                <tbody>
                  {chosen.bins
                    .filter((b) => b.n > 0)
                    .map((b) => (
                      <tr key={b.lo}>
                        <td className="num">
                          {Math.round(b.lo * 100)}-{Math.round(b.hi * 100)}%
                        </td>
                        <td className="r num">{b.n}</td>
                        <td className="r num">{Math.round((b.meanForecast ?? 0) * 100)}%</td>
                        <td className="r num">{Math.round((b.observedRate ?? 0) * 100)}%</td>
                      </tr>
                    ))}
                </tbody>
              </table>
            </details>
          )}
        </div>
      </div>
    </>
  );
}
