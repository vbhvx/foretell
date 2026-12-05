import { useState } from "react";
import { api, pct, pts, until, type Contract } from "../api";
import { usePoll } from "../hooks";

const FILTERS = [
  ["live", "Open"],
  ["resolving", "Resolving"],
  ["done", "Finished"],
  ["all", "All"],
] as const;

export function Markets() {
  const [filter, setFilter] = useState<(typeof FILTERS)[number][0]>("live");
  const [q, setQ] = useState("");
  const { data, error } = usePoll(() => api<{ contracts: Contract[] }>("/v1/contracts"), []);
  const list = (data?.contracts ?? []).filter((c) => {
    const f =
      filter === "all" ||
      (filter === "live" && c.status === "OPEN") ||
      (filter === "resolving" && ["CLOSED", "RESOLVING", "RESOLVED", "DISPUTED"].includes(c.status)) ||
      (filter === "done" && ["SETTLED", "VOID"].includes(c.status));
    return f && c.question.toLowerCase().includes(q.trim().toLowerCase());
  });
  return (
    <>
      <h1>Markets</h1>
      <p className="muted" style={{ margin: 0 }}>
        Each contract asks one question that a public data source answers. Prices run from 0.01 to 0.99 points per share; a share of the right answer pays 1 point.
      </p>
      <div className="filters" role="toolbar" aria-label="Filter markets">
        <div className="seg">
          {FILTERS.map(([k, label]) => (
            <button key={k} className={filter === k ? "on" : ""} onClick={() => setFilter(k)} aria-pressed={filter === k}>
              {label}
            </button>
          ))}
        </div>
        <input type="search" placeholder="Search questions" aria-label="Search questions" value={q} onChange={(e) => setQ(e.target.value)} />
      </div>
      {error && <div className="note err">{error}</div>}
      {!data && !error && <div className="empty">Loading markets...</div>}
      {data && list.length === 0 && <div className="card empty">No contracts match. Try another filter.</div>}
      <div className="markets">
        {list.map((c) => {
          const p = c.market?.probability ?? null;
          const outcome = c.settlement?.kind === "settle" ? c.settlement.outcome : c.status === "VOID" ? "VOID" : null;
          return (
            <a key={c.id} href={`#/c/${c.id}`} className="card mrow">
              <div>
                <div className="q">{c.question}</div>
                <div className="small muted">
                  {c.id} · {c.source === "usgs.earthquakes" ? "USGS catalogue (live)" : "offline demo catalogue"} ·{" "}
                  {c.status === "OPEN" ? `closes ${until(c.closeAt)}` : outcome ? `result ${outcome}` : `closed ${until(c.closeAt)}`}
                </div>
              </div>
              <div className="prob">
                {outcome ? (
                  <b>{outcome === "VOID" ? "Void: refunded" : `Resolved ${outcome}`}</b>
                ) : (
                  <>
                    <span>
                      <b className="num">{p === null ? "thin" : pct(p)}</b> <span className="small muted">YES</span>
                    </span>
                    <div className="bar" aria-hidden>
                      <i style={{ width: `${p === null ? 0 : p * 100}%` }} />
                    </div>
                  </>
                )}
              </div>
              <div className="hide-sm small">
                <span className="muted">spread</span>
                <div className="num">{c.market?.spread ?? "n/a"}</div>
              </div>
              <div className="hide-sm small">
                <span className="muted">volume (pts)</span>
                <div className="num">{c.market ? pts(c.market.volume.points) : "0.00"}</div>
              </div>
              <div>
                <span className={`chip ${c.status}`}>{c.status}</span>
              </div>
            </a>
          );
        })}
      </div>
    </>
  );
}
