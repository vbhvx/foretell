import { api, pts, session } from "../api";
import { useAuth } from "../auth";
import { usePoll } from "../hooks";

interface Position {
  contractId: string;
  question: string;
  status: string;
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
interface Me {
  user: { id: string; name: string };
  portfolio: { points: { available: number; reserved: number }; positions: Position[]; totals: { mark: number; pnl: number; payoffIfAllYes: number; payoffIfAllNo: number } };
  orders: Array<{ id: number; symbol: string; side: string; price: number; remaining: number; state: string }>;
}

export function Portfolio() {
  const auth = useAuth();
  const key = session.active() ? "on" : null;
  const { data, error, reload } = usePoll(() => (key ? api<Me>("/v1/me") : Promise.resolve(null)), [key]);
  if (!key)
    return (
      <div className="card empty">
        <h2>You are not signed in</h2>
        <p>
          <a href="#/signup">Create an account</a> or <a href="#/login">log in</a>: you get 1,000 points with no cash value to try trading and forecasting.
        </p>
      </div>
    );
  if (error) return <div className="note err">{error}</div>;
  if (!data) return <div className="empty">Loading portfolio...</div>;
  const p = data.portfolio;
  return (
    <>
      <h1>{data.user.name}'s portfolio</h1>
      <p className="muted" style={{ marginTop: 0 }}>Positions and points. Points are simulated; there is nothing to withdraw.</p>
      <div className="card stats" style={{ marginBottom: 16 }}>
        <div>
          <span className="small muted">Available points</span>
          <b>{pts(p.points.available)}</b>
        </div>
        <div>
          <span className="small muted">Held in open orders</span>
          <b>{pts(p.points.reserved)}</b>
        </div>
        <div>
          <span className="small muted">Marked value</span>
          <b>{pts(p.totals.mark)}</b>
        </div>
        <div>
          <span className="small muted">Profit / loss (pts)</span>
          <b style={{ color: p.totals.pnl >= 0 ? "var(--good)" : "var(--bad)" }}>{pts(p.totals.pnl)}</b>
        </div>
      </div>
      <div className="card wrap">
        <h2>Positions</h2>
        {p.positions.length === 0 ? (
          <div className="empty">
            No positions yet. <a href="#/markets">Pick a market</a> and buy YES or NO.
          </div>
        ) : (
          <table className="data">
            <thead>
              <tr>
                <th>Contract</th>
                <th className="r">YES</th>
                <th className="r">NO</th>
                <th className="r">Pays if YES</th>
                <th className="r">Pays if NO</th>
                <th className="r">Net spent</th>
                <th className="r">P/L</th>
              </tr>
            </thead>
            <tbody>
              {p.positions.map((x) => (
                <tr key={x.contractId}>
                  <td>
                    <a href={`#/c/${x.contractId}`}>{x.question}</a> <span className={`chip ${x.status}`}>{x.status}</span>
                  </td>
                  <td className="r num">{x.yes}</td>
                  <td className="r num">{x.no}</td>
                  <td className="r num">{pts(x.payoffIfYes)}</td>
                  <td className="r num">{pts(x.payoffIfNo)}</td>
                  <td className="r num">{pts(-x.net)}</td>
                  <td className="r num">{x.pnl === null ? "n/a" : pts(x.pnl)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
      {data.orders.length > 0 && (
        <div className="card wrap" style={{ marginTop: 16 }}>
          <h2>Open orders</h2>
          <table className="data">
            <tbody>
              {data.orders.map((o) => (
                <tr key={o.id}>
                  <td className="num">{o.symbol}</td>
                  <td>{o.side}</td>
                  <td className="r num">{o.price}</td>
                  <td className="r num">{o.remaining} left</td>
                  <td className="r">
                    <button className="btn" onClick={() => api(`/v1/orders/${o.id}`, { method: "DELETE" }).then(reload)}>
                      Cancel
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {auth.state.status === "demo" && (
        <div className="card" style={{ marginTop: 16 }}>
          <h2>Demo account</h2>
          <p className="small muted">
            This is a demo key account kept in this browser. Deleting removes your display name and API key. Your past trades stay in the ledger under an anonymous id, so market totals don't change.{" "}
            <a href="#/signup">Create an email account</a> to get settings, security and billing.
          </p>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            <button className="btn" onClick={() => auth.logout()}>
              Sign out on this device
            </button>
            <button
              className="btn"
              style={{ color: "var(--bad)" }}
              onClick={async () => {
                if (!confirm("Delete this demo account? This can't be undone.")) return;
                await api("/v1/me", { method: "DELETE" });
                await auth.logout();
              }}
            >
              Delete demo account
            </button>
          </div>
        </div>
      )}
    </>
  );
}
