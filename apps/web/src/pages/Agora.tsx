import { useState } from "react";
import { api, pct, pts, until, type AgoraEntry, type DomainSummary, type SourceBadge } from "../api";
import { usePoll } from "../hooks";

const STATUS = [
  ["live", "Open"],
  ["resolving", "Resolving"],
  ["done", "Finished"],
  ["all", "All"],
] as const;
type Status = (typeof STATUS)[number][0];

export function Badge({ b }: { b: SourceBadge }) {
  return (
    <span className={`srcbadge ${b.mode}`} title={b.terms}>
      {b.label} · {b.mode === "live" ? "live feed" : "offline fixture"}
    </span>
  );
}

interface Listing {
  count: number;
  entries: AgoraEntry[];
}

/** One place to browse and trade every domain. Rows open the usual contract page to trade. */
export function Agora({ domain }: { domain?: string }) {
  const [status, setStatus] = useState<Status>("live");
  const [sort, setSort] = useState<"closing" | "volume">("closing");
  const [desc, setDesc] = useState(false);
  const [q, setQ] = useState("");
  const domains = usePoll(() => api<{ domains: DomainSummary[] }>("/v1/agora/domains"), []);
  const known = domains.data?.domains.find((d) => d.id === domain);
  const params = new URLSearchParams({ status, sort, dir: desc ? "desc" : "asc" });
  if (q.trim()) params.set("q", q.trim());
  if (domain) params.set("domain", domain);
  const list = usePoll(() => api<Listing>(`/v1/agora?${params.toString()}`), [params.toString()]);
  const missing = domain !== undefined && domains.data && !known;

  return (
    <>
      <h1>{known ? known.label : "Agora"}</h1>
      <p className="muted" style={{ margin: 0 }}>
        {known
          ? known.blurb
          : "Every domain in one place. Each market names the public data source that settles it; trading works the same way everywhere, in points with no cash value."}
      </p>
      <div className="domains" role="navigation" aria-label="Domains">
        <a href="#/agora" className={`card dcard ${!domain ? "on" : ""}`}>
          <b>All domains</b>
          <span className="small muted">{domains.data ? `${domains.data.domains.reduce((n, d) => n + d.open, 0)} open markets` : "Loading"}</span>
        </a>
        {domains.data?.domains.map((d) => (
          <a key={d.id} href={`#/agora/${d.id}`} className={`card dcard ${domain === d.id ? "on" : ""}`}>
            <b>{d.label}</b>
            <span className="small muted">
              {d.open} open of {d.contracts} · {pts(d.volumePoints)} pts traded
            </span>
            <div style={{ marginTop: 6, display: "flex", gap: 4, flexWrap: "wrap" }}>
              {d.badges.map((b) => (
                <Badge key={b.source} b={b} />
              ))}
            </div>
          </a>
        ))}
      </div>
      {missing && <div className="note err">No domain called "{domain}". Pick one above.</div>}
      <div className="filters" role="toolbar" aria-label="Filter markets">
        <div className="seg">
          {STATUS.map(([k, label]) => (
            <button key={k} className={status === k ? "on" : ""} onClick={() => setStatus(k)} aria-pressed={status === k}>
              {label}
            </button>
          ))}
        </div>
        <input type="search" placeholder="Search questions, stations" aria-label="Search markets" value={q} onChange={(e) => setQ(e.target.value)} />
        <label className="small muted" htmlFor="agora-sort">
          Sort
        </label>
        <select id="agora-sort" value={sort} onChange={(e) => (setSort(e.target.value as "closing" | "volume"), setDesc(e.target.value === "volume"))}>
          <option value="closing">Closing time</option>
          <option value="volume">Volume</option>
        </select>
        <button className="btn" onClick={() => setDesc(!desc)} aria-label="Reverse sort order">
          {desc ? "Descending" : "Ascending"}
        </button>
      </div>
      {list.error && <div className="note err">{list.error}</div>}
      {!list.data && !list.error && <div className="empty">Loading markets...</div>}
      {list.data && list.data.count === 0 && !missing && <div className="card empty">No markets match. Try another filter or clear the search.</div>}
      <div className="markets">
        {list.data?.entries.map((e) => (
          <a key={e.id} href={`#/c/${e.id}`} className="card mrow agrow">
            <div>
              <div className="q">{e.question}</div>
              <div className="small muted">
                {e.id} · {e.domain} · {e.subject || "worldwide catalogue"} ·{" "}
                {e.status === "OPEN" ? `closes ${until(e.closeAt)}` : `closed ${until(e.closeAt)}`}
              </div>
              <div style={{ marginTop: 4 }}>
                <Badge b={e.badge} />
              </div>
            </div>
            <div className="prob">
              <span>
                <b className="num">{e.probability === null ? "thin" : pct(e.probability)}</b> <span className="small muted">YES</span>
              </span>
            </div>
            <div className="hide-sm small">
              <span className="muted">volume (pts)</span>
              <div className="num">{pts(e.volumePoints)}</div>
            </div>
            <div>
              <span className={`chip ${e.status}`}>{e.status}</span>
            </div>
          </a>
        ))}
      </div>
    </>
  );
}
