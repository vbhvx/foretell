import { api, pts, when } from "../api";
import { usePoll } from "../hooks";
import { Meter } from "../ui";
import { useAuth } from "../auth";
import { go } from "../router";

interface Dash {
  account: { name: string; plan: string; verified: boolean };
  stats: { availablePoints: number; reservedPoints: number; positions: number; openOrders: number; forecasts: number; notifications: number; openThreads: number };
  checklist: Array<{ id: string; label: string; done: boolean; href: string }>;
  plan: { key: string; name: string; chosenPlan: string | null; usage: Array<{ metric: string; label: string; used: number; limit: number }> };
  recent: Array<{ kind: string; detail: string; created_at: string }>;
}

export function Dashboard() {
  const { state } = useAuth();
  if (state.status === "demo") return <DemoDashboard name={state.name} />;
  return <AccountDashboard />;
}

function DemoDashboard({ name }: { name: string }) {
  const { data } = usePoll(() => api<{ portfolio: { points: { available: number }; positions: unknown[] } }>("/v1/me"), []);
  return (
    <>
      <h1>Welcome, {name}</h1>
      <p className="muted" style={{ marginTop: 0 }}>Demo account. Points are simulated and have no cash value.</p>
      <div className="card stats">
        <div><span className="small muted">Available points</span><b>{data ? pts(data.portfolio.points.available) : "…"}</b></div>
        <div><span className="small muted">Positions</span><b>{data?.portfolio.positions.length ?? "…"}</b></div>
      </div>
      <div className="card" style={{ marginTop: 16 }}>
        <h2>Quick actions</h2>
        <div className="quick"><a className="btn primary" href="#/markets">Browse markets</a><a className="btn" href="#/portfolio">Portfolio</a><a className="btn" href="#/signup">Create an email account</a></div>
      </div>
    </>
  );
}

function AccountDashboard() {
  const { data, error } = usePoll(() => api<Dash>("/v1/dashboard"), [], 8000);
  if (error) return <div className="note err">{error}</div>;
  if (!data) return <div className="empty">Loading dashboard...</div>;
  const s = data.stats;
  const left = data.checklist.filter((c) => !c.done).length;
  return (
    <>
      <h1>Dashboard</h1>
      <p className="muted" style={{ marginTop: 0 }}>Points and plans here are simulated. Nothing has cash value.</p>
      {data.plan.chosenPlan && (
        <div className="note" style={{ marginBottom: 12 }}>You picked the {data.plan.chosenPlan} plan at sign-up. <a href="#/billing">Confirm it in Billing</a> (simulated).</div>
      )}
      <div className="card stats" style={{ marginBottom: 16 }}>
        <div><span className="small muted">Available points</span><b>{pts(s.availablePoints)}</b></div>
        <div><span className="small muted">Positions</span><b>{s.positions}</b></div>
        <div><span className="small muted">Open orders</span><b>{s.openOrders}</b></div>
        <div><span className="small muted">Forecasts</span><b>{s.forecasts}</b></div>
      </div>
      <div className="grid cols-2">
        <div className="grid">
          <div className="card">
            <h2>Quick actions</h2>
            <div className="quick">
              <a className="btn primary" href="#/markets">Browse markets</a>
              <a className="btn" href="#/agora">Explore domains</a>
              <button className="btn" onClick={() => go("/security")}>Create an API key</button>
              <a className="btn" href="#/help">Get help</a>
            </div>
          </div>
          <div className="card">
            <h2>Get started {left > 0 ? <span className="chip">{left} left</span> : <span className="chip OPEN">done</span>}</h2>
            <ul className="checklist">
              {data.checklist.map((c) => (
                <li key={c.id} className={c.done ? "done" : ""}>
                  <span aria-hidden>{c.done ? "✓" : "○"}</span> {c.done ? c.label : <a href={c.href.replace("/app", "")}>{c.label}</a>}
                </li>
              ))}
            </ul>
          </div>
          <div className="card">
            <h2>Recent activity</h2>
            {data.recent.length === 0 ? <p className="muted small">Nothing yet.</p> : (
              <ul className="plain">
                {data.recent.map((r, i) => <li key={i} className="small"><b>{r.detail || r.kind}</b> <span className="muted">{when(Date.parse(r.created_at))}</span></li>)}
              </ul>
            )}
          </div>
        </div>
        <div className="grid">
          <div className="card">
            <h2>Plan usage <span className="chip">{data.plan.name} (simulated)</span></h2>
            {data.plan.usage.map((u) => <Meter key={u.metric} label={u.label} used={u.used} limit={u.limit} />)}
            <p className="small muted">Usage limits reset each month. <a href="#/billing">Change plan</a></p>
          </div>
          <div className="card stats">
            <div><span className="small muted">Unread notifications</span><b><a href="#/notifications">{s.notifications}</a></b></div>
            <div><span className="small muted">Open conversations</span><b><a href="#/messages">{s.openThreads}</a></b></div>
          </div>
        </div>
      </div>
    </>
  );
}
