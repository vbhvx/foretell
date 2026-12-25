import { useState } from "react";
import { api, cents, pct, pts, session, until, when, type Book, type Contract } from "../api";
import { ProbabilityChart } from "../charts";
import { usePoll } from "../hooks";

interface Resolution {
  verification: null | { hashMatches: boolean; recomputedValue: number | null; recomputedOutcome: string | null; matchesRecorded: boolean };
  attempts: Array<{ id: number; ok: boolean; url: string; payloadHash: string | null; payloadBytes: number | null; value: number | null; retrievedAt: number; error: string | null }>;
}

const newId = () => `web-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

function BookTable({ book, mid }: { book: Book; mid: number | null }) {
  const asks = book.asks.slice(0, 8).reverse();
  const bids = book.bids.slice(0, 8);
  const max = Math.max(1, ...asks.map((l) => l[1]), ...bids.map((l) => l[1]));
  if (!asks.length && !bids.length) return <div className="empty">The book is empty.</div>;
  return (
    <table className="book" aria-label="Order book, YES-equivalent prices">
      <tbody>
        {asks.map(([p, q]) => (
          <tr key={`a${p}`} className="ask">
            <td>{cents(p)}</td>
            <td>
              <span className="depth" style={{ width: `${(q / max) * 100}%` }} />
              {q}
            </td>
          </tr>
        ))}
        <tr className="midrow">
          <td>{mid === null ? "no mid" : `mid ${cents(mid)}`}</td>
          <td>shares</td>
        </tr>
        {bids.map(([p, q]) => (
          <tr key={`b${p}`} className="bid">
            <td>{cents(p)}</td>
            <td>
              <span className="depth" style={{ width: `${(q / max) * 100}%` }} />
              {q}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function Ticket({ c, onDone }: { c: Contract; onDone: () => void }) {
  const [outcome, setOutcome] = useState<"YES" | "NO">("YES");
  const [side, setSide] = useState<"buy" | "sell">("buy");
  const [price, setPrice] = useState(c.market?.mid ? Math.round(outcomeMid(c, "YES")) : 50);
  const [qty, setQty] = useState(10);
  const [pairs, setPairs] = useState(5);
  const [forecast, setForecast] = useState(50);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const open = c.status === "OPEN" && Date.now() < c.closeAt;
  if (!session.active())
    return (
      <div className="card ticket">
        <h2>Trade</h2>
        <p className="muted small">
          <a href="#/signup">Create an account</a> or <a href="#/login">log in</a> to get 1,000 points. Points are simulated and have no cash value.
        </p>
      </div>
    );
  if (!open)
    return (
      <div className="card ticket">
        <h2>Trading closed</h2>
        <p className="muted small">This contract stopped trading at {when(c.closeAt)}. Positions settle automatically after resolution and the dispute window.</p>
      </div>
    );
  const act = async (fn: () => Promise<string>) => {
    setBusy(true);
    setMsg(null);
    try {
      setMsg({ ok: true, text: await fn() });
      onDone();
    } catch (e) {
      setMsg({ ok: false, text: (e as Error).message });
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="card ticket">
      <h2>Trade</h2>
      <div className="toggle" role="group" aria-label="Outcome">
        <button className={outcome === "YES" ? "on yes" : ""} onClick={() => (setOutcome("YES"), setPrice(Math.round(outcomeMid(c, "YES"))))} aria-pressed={outcome === "YES"}>
          YES
        </button>
        <button className={outcome === "NO" ? "on no" : ""} onClick={() => (setOutcome("NO"), setPrice(Math.round(outcomeMid(c, "NO"))))} aria-pressed={outcome === "NO"}>
          NO
        </button>
      </div>
      <div className="toggle" role="group" aria-label="Side">
        <button className={side === "buy" ? "on side" : ""} onClick={() => setSide("buy")} aria-pressed={side === "buy"}>
          Buy
        </button>
        <button className={side === "sell" ? "on side" : ""} onClick={() => setSide("sell")} aria-pressed={side === "sell"}>
          Sell
        </button>
      </div>
      <div className="row2">
        <label>
          Price, 1 to 99
          <input type="number" min={1} max={99} value={price} onChange={(e) => setPrice(Number(e.target.value))} aria-describedby="price-help" />
        </label>
        <label>
          Shares
          <input type="number" min={1} max={100000} value={qty} onChange={(e) => setQty(Number(e.target.value))} />
        </label>
      </div>
      <div id="price-help" className="small muted">
        Price {price} = {cents(price)} pts per share, so {qty} shares {side === "buy" ? "cost" : "raise"} up to <b className="num">{pts(price * qty)}</b> pts. Each {outcome} share pays 1 pt if {outcome} wins.
      </div>
      <button
        className={`btn ${outcome === "YES" ? "yes" : "no"}`}
        disabled={busy}
        onClick={() =>
          act(async () => {
            const r = await api<{ order: { state: string; filled: number } }>(`/v1/contracts/${c.id}/trade`, {
              method: "POST",
              body: { outcome, side, type: "limit", price, quantity: qty, tif: "GTC", clientOrderId: newId() },
            });
            return `${side === "buy" ? "Bought" : "Sold"} ${r.order.filled} of ${qty} ${outcome}; order ${r.order.state.toLowerCase()}.`;
          })
        }
      >
        {side === "buy" ? "Buy" : "Sell"} {outcome}
      </button>
      <details>
        <summary className="small">Complete sets: 1 YES + 1 NO for 1 point</summary>
        <div className="row2" style={{ marginTop: 8 }}>
          <input type="number" min={1} aria-label="Pairs" value={pairs} onChange={(e) => setPairs(Number(e.target.value))} />
          <div className="row2">
            <button className="btn" disabled={busy} onClick={() => act(async () => (await api(`/v1/contracts/${c.id}/mint`, { method: "POST", body: { pairs } }), `Minted ${pairs} pairs.`))}>
              Mint
            </button>
            <button className="btn" disabled={busy} onClick={() => act(async () => (await api(`/v1/contracts/${c.id}/merge`, { method: "POST", body: { pairs } }), `Merged ${pairs} pairs back to points.`))}>
              Merge
            </button>
          </div>
        </div>
      </details>
      <div>
        <label>
          <span>
            Your forecast: <b className="num">{forecast}%</b> YES
          </span>
          <input type="range" min={0} max={100} value={forecast} onChange={(e) => setForecast(Number(e.target.value))} style={{ padding: 0 }} />
        </label>
        <button
          className="btn"
          style={{ marginTop: 6, width: "100%" }}
          disabled={busy}
          onClick={() =>
            act(async () => {
              const r = await api<{ forecast: { hash: string } }>(`/v1/contracts/${c.id}/forecasts`, { method: "POST", body: { probability: forecast } });
              return `Forecast logged and chained (hash ${r.forecast.hash.slice(0, 12)}...). It counts toward your Brier score.`;
            })
          }
        >
          Log forecast
        </button>
      </div>
      {msg && <div className={`note ${msg.ok ? "ok" : "err"}`}>{msg.text}</div>}
    </div>
  );
}

function outcomeMid(c: Contract, o: "YES" | "NO"): number {
  const m = c.market?.mid ?? c.initialProbability;
  return o === "YES" ? m : 100 - m;
}

function Timeline({ c }: { c: Contract }) {
  const now = Date.now();
  const steps: Array<[string, number | null, boolean]> = [
    ["Published", c.publishedAt, c.publishedAt !== null],
    ["Terms frozen at first trade", c.frozenAt, c.frozenAt !== null],
    ["Trading closes", c.closeAt, now >= c.closeAt],
    ["Finality window ends: source is read", c.finalityUntil, c.resolution !== null || ["RESOLVING", "VOID"].includes(c.status)],
    ["Resolved from evidence", c.resolution?.resolvedAt ?? null, c.resolution !== null],
    ["Dispute window ends", c.disputeUntil, c.disputeUntil !== null && now >= c.disputeUntil],
    [c.settlement?.kind === "void" ? "Voided: collateral returned" : "Settled: 1 pt per winning share", c.settlement?.at ?? null, c.settlement !== null],
  ];
  return (
    <ol className="timeline">
      {steps.map(([label, t, done]) => (
        <li key={label} className={done ? "done" : ""}>
          <span className="dot" aria-hidden />
          <span>{label}</span>
          <span className="small muted num">{t === null ? "pending" : when(t)}</span>
        </li>
      ))}
    </ol>
  );
}

function Dispute({ c, onDone }: { c: Contract; onDone: () => void }) {
  const [reason, setReason] = useState("");
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const canOpen = c.status === "RESOLVED" && c.disputeUntil !== null && Date.now() < c.disputeUntil && session.active();
  return (
    <div className="card">
      <h2>Disputes</h2>
      {(c.disputes ?? []).length === 0 && <p className="muted small">No disputes on this contract.</p>}
      {(c.disputes ?? []).map((d) => (
        <div key={d.id} className="note" style={{ marginBottom: 8 }}>
          <b>
            #{d.id} by {d.openedByName}
          </b>{" "}
          <span className={`chip ${d.status === "OPEN" ? "DISPUTED" : d.status === "UPHELD" ? "SETTLED" : "VOID"}`}>{d.status === "UPHELD" ? "resolution upheld" : d.status === "VOIDED" ? "contract voided" : "under review"}</span>
          <div className="small">{d.reason}</div>
          {d.note && <div className="small muted">Reviewer: {d.note}</div>}
        </div>
      ))}
      {canOpen ? (
        <form
          onSubmit={async (e) => {
            e.preventDefault();
            try {
              await api(`/v1/contracts/${c.id}/disputes`, { method: "POST", body: { reason } });
              setMsg({ ok: true, text: "Dispute opened. Settlement waits for the reviewer's decision." });
              onDone();
            } catch (x) {
              setMsg({ ok: false, text: (x as Error).message });
            }
          }}
          style={{ display: "grid", gap: 8 }}
        >
          <label>
            Challenge this resolution (open until {when(c.disputeUntil)})
            <textarea rows={3} minLength={10} maxLength={1000} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="What in the evidence looks wrong?" />
          </label>
          <button className="btn">Open dispute</button>
        </form>
      ) : (
        <p className="small muted">
          {c.status === "RESOLVED" && c.disputeUntil && Date.now() < c.disputeUntil
            ? "Sign in to challenge this resolution."
            : "Disputes open for a fixed window after a resolution is recorded. A reviewer either upholds the resolution or voids the contract."}
        </p>
      )}
      {msg && <div className={`note ${msg.ok ? "ok" : "err"}`}>{msg.text}</div>}
    </div>
  );
}

export function ContractPage({ id }: { id: string }) {
  const { data: c, error, reload } = usePoll(() => api<Contract>(`/v1/contracts/${id}`), [id]);
  const { data: res } = usePoll(() => api<Resolution>(`/v1/contracts/${id}/resolution`), [id], 8000);
  if (error) return <div className="note err">{error}</div>;
  if (!c) return <div className="empty">Loading contract...</div>;
  const m = c.market;
  const outcome = c.settlement?.kind === "settle" ? c.settlement.outcome : c.resolution?.outcome;
  return (
    <>
      <p className="small">
        <a href="#/markets">Markets</a> / {c.id}
      </p>
      <div style={{ display: "flex", gap: 12, alignItems: "center", flexWrap: "wrap" }}>
        <span className={`chip ${c.status}`}>{c.status}</span>
        <span className="small muted">{c.status === "OPEN" ? `closes ${until(c.closeAt)} (${when(c.closeAt)})` : `closed ${when(c.closeAt)}`}</span>
      </div>
      <h1 style={{ marginTop: 8 }}>{c.question}</h1>
      <div className="card" style={{ margin: "12px 0 16px" }}>
        <h3>Resolution rule</h3>
        <p style={{ margin: "0 0 8px" }}>{c.ruleText}</p>
        <div className="small muted">
          Source:{" "}
          {c.source === "usgs.earthquakes" ? (
            <a href={c.sourceUrl} rel="noreferrer noopener" target="_blank">
              USGS FDSN query
            </a>
          ) : (
            <code>{c.sourceUrl.slice(0, 60)}...</code>
          )}{" "}
          · rule hash <span className="hash">{c.ruleHash.slice(0, 16)}</span> · {c.frozenAt ? `frozen ${when(c.frozenAt)}` : "editable until the first trade"}
        </div>
        <div className="small muted">{c.sourceTerms}</div>
      </div>

      <div className="grid cols-3">
        <div className="grid">
          <div className="card">
            <h2>{c.status === "VOID" ? "Void: collateral returned" : outcome ? `Result: ${outcome}` : m?.probability != null ? `${pct(m.probability)} chance of YES` : "Implied probability hidden: thin market"}</h2>
            <ProbabilityChart points={c.history ?? []} start={c.publishedAt ?? c.closeAt} end={Math.min(Date.now(), c.closeAt)} />
          </div>
          <div className="card stats">
            <div>
              <span className="small muted">Spread</span>
              <b>{m?.spread ?? "n/a"}</b>
            </div>
            <div>
              <span className="small muted">Depth near mid</span>
              <b>
                {m ? `${m.depth.bidShares}/${m.depth.askShares}` : "n/a"}
              </b>
            </div>
            <div>
              <span className="small muted">Volume (pts)</span>
              <b>{m ? pts(m.volume.points) : "0.00"}</b>
            </div>
            <div>
              <span className="small muted">Collateral (pts)</span>
              <b>{m ? pts(m.collateral) : "0.00"}</b>
            </div>
          </div>
        </div>
        <div className="card">
          <h2>Order book</h2>
          <p className="small muted" style={{ marginTop: -6 }}>
            YES-equivalent prices: both books merged (a NO bid at p is a YES offer at 1 - p).
          </p>
          {c.books ? <BookTable book={c.books.combined} mid={m?.mid ?? null} /> : <div className="empty">Not published yet.</div>}
        </div>
        <Ticket c={c} onDone={reload} />
      </div>

      <div className="grid cols-2" style={{ marginTop: 16 }}>
        <div className="card">
          <h2>Resolution and evidence</h2>
          <Timeline c={c} />
          {c.resolution && (
            <div className="note" style={{ marginTop: 12 }}>
              Source value <b className="num">{c.resolution.value}</b> → <b>{c.resolution.outcome}</b>. Payload SHA-256 <span className="hash">{c.resolution.payloadHash}</span>, read {when(c.resolution.retrievedAt)}.
              {res?.verification && (
                <div style={{ marginTop: 6 }}>
                  Re-checked from the stored payload: hash {res.verification.hashMatches ? "matches" : "DOES NOT match"}, recomputed value {res.verification.recomputedValue}, outcome{" "}
                  {res.verification.matchesRecorded ? "matches the record." : "DIFFERS from the record."}
                </div>
              )}
            </div>
          )}
          {c.settlement && (
            <div className="note ok" style={{ marginTop: 8 }}>
              {c.settlement.kind === "void" ? `Voided (${c.settlement.reason}).` : `Settled ${c.settlement.outcome}.`} Collateral {pts(c.settlement.collateralLocked)} pts, paid out {pts(c.settlement.paidOut)} pts to {c.settlement.holders} holders.
            </div>
          )}
          {res && res.attempts.length > 0 && (
            <div className="wrap" style={{ marginTop: 12 }}>
              <table className="data">
                <thead>
                  <tr>
                    <th>Read at</th>
                    <th>Result</th>
                    <th>Payload</th>
                  </tr>
                </thead>
                <tbody>
                  {res.attempts.map((a) => (
                    <tr key={a.id}>
                      <td className="small num">{when(a.retrievedAt)}</td>
                      <td className="small">{a.ok ? `value ${a.value}` : a.error}</td>
                      <td className="small">
                        {a.payloadHash ? (
                          <a href={`/v1/contracts/${c.id}/evidence/${a.id}/payload`} target="_blank" rel="noreferrer">
                            {a.payloadHash.slice(0, 12)}... ({a.payloadBytes} B)
                          </a>
                        ) : (
                          "none"
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {c.lastAttemptError && c.status === "RESOLVING" && (
            <div className="note err" style={{ marginTop: 8 }}>
              Source not answering ({c.attempts} attempts): {c.lastAttemptError}. No outcome is guessed; if it stays down until {when(c.resolveDeadline)} the contract is voided and collateral returned.
            </div>
          )}
        </div>
        <Dispute c={c} onDone={reload} />
      </div>
    </>
  );
}
