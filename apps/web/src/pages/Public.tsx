import { api } from "../api";
import { usePoll } from "../hooks";
import { money, NOTE_NO_MONEY } from "../ui";
import { useAuth } from "../auth";
import { Agora } from "./Agora";

const CTA = () => {
  const { state } = useAuth();
  if (state.status === "account" || state.status === "demo")
    return (
      <div className="card cta">
        <b>You are signed in.</b> <a className="btn primary" href="#/dashboard">Open your dashboard</a>
      </div>
    );
  return (
    <div className="card cta">
      <b>Try it with simulated points.</b> No money, no card.
      <span className="spacer" />
      <a className="btn primary" href="#/signup">Sign up</a>
      <a className="btn" href="#/login">Log in</a>
    </div>
  );
};

/** Explore: the catalogue of domains and modules, then the live market directory. All of it is public. */
export function Explore() {
  return (
    <>
      <h1>Explore</h1>
      <p className="muted" style={{ marginTop: 0 }}>Every domain, data source and market, open to read without an account. Trading and forecasting need one.</p>
      <div className="grid cols-3" style={{ margin: "16px 0" }}>
        {[
          ["Markets", "#/markets", "YES/NO contracts with a rule a computer can check, priced 0.01 to 0.99 points."],
          ["Agora", "#/agora", "Earthquakes, weather and river levels in one directory, each with its source badge."],
          ["Scoreboard", "#/scoreboard", "Brier scores and calibration for every forecaster, from hash-chained forecasts."],
        ].map(([t, href, d]) => (
          <a key={t} href={href} className="card dcard">
            <b>{t}</b>
            <span className="small muted">{d}</span>
          </a>
        ))}
      </div>
      <Agora domain={undefined} />
      <CTA />
    </>
  );
}

interface PlanRow {
  key: "free" | "analyst" | "desk";
  name: string;
  priceCents: number;
  blurb: string;
  limits: { orders: number; forecasts: number; apiRequests: number; apiKeys: number };
}

export function Pricing() {
  const { state } = useAuth();
  const { data } = usePoll(() => api<{ plans: PlanRow[] }>("/v1/plans"), [], 60_000);
  return (
    <>
      <h1>Pricing</h1>
      <p className="muted" style={{ marginTop: 0 }}>{NOTE_NO_MONEY} Plans are simulated and only change usage limits: every plan has every feature, and none changes your points.</p>
      <div className="grid cols-3 plans">
        {(data?.plans ?? []).map((p) => (
          <div key={p.key} className={`card plan ${p.key === "analyst" ? "hi" : ""}`}>
            <h2>{p.name}</h2>
            <div className="price">
              <b>{money(p.priceCents)}</b> <span className="muted small">simulated / month</span>
            </div>
            <p className="small muted">{p.blurb}</p>
            <ul className="small">
              <li>{p.limits.orders.toLocaleString("en-US")} orders a month</li>
              <li>{p.limits.forecasts.toLocaleString("en-US")} forecasts a month</li>
              <li>{p.limits.apiRequests.toLocaleString("en-US")} API requests a month</li>
              <li>{p.limits.apiKeys} API keys</li>
              <li>1,000 starting points, no cash value</li>
            </ul>
            <a className={`btn ${p.key === "analyst" ? "primary" : ""}`} href={state.status === "account" ? "#/billing" : `#/signup?plan=${p.key}`}>
              {state.status === "account" ? "Manage in billing" : p.key === "free" ? "Start free" : `Choose ${p.name}`}
            </a>
          </div>
        ))}
      </div>
      <CTA />
    </>
  );
}

export function About() {
  return (
    <div className="prose">
      <h1>About Foretell</h1>
      <p>
        Foretell is a <b>simulation</b> of a prediction market. It exists to show how a market can be run honestly: rules a computer can check, a public data source named up front, evidence kept, a dispute window,
        one settlement, and scoring that rewards calibrated forecasts.
      </p>
      <h2>Principles</h2>
      <ul>
        <li><b>No money.</b> Points have no cash value and can't be bought, sold, withdrawn or transferred. Plans and billing are simulated too and never touch points.</li>
        <li><b>Rules, not opinions.</b> A contract names one public source and a rule fixed at the first trade. No elections, no betting language.</li>
        <li><b>Evidence kept.</b> Every read of a source is stored with its hash so anyone can re-check a resolution.</li>
        <li><b>Honest scoring.</b> Forecasts are stamped by the server and chained by hash; they can't be backdated.</li>
      </ul>
      <p>It runs on the Counterpoint exchange engine (price-time order books, double-entry ledger). It is a portfolio project, not a betting product and not financial advice.</p>
      <CTA />
    </div>
  );
}

export function Contact() {
  const subject = encodeURIComponent("Foretell question");
  return (
    <div className="prose">
      <h1>Contact</h1>
      <p className="muted">Messages are not saved in the app: the button opens your email client. Signed-in users can also open a support thread under <a href="#/messages">Messages</a>.</p>
      <form
        className="card ticket"
        onSubmit={(e) => {
          e.preventDefault();
          const f = new FormData(e.currentTarget);
          const body = encodeURIComponent(`${f.get("message") ?? ""}\n\nFrom: ${f.get("name") ?? ""} <${f.get("email") ?? ""}>`);
          location.href = `mailto:hello@foretell.example?subject=${subject}&body=${body}`;
        }}
      >
        <label>Your name<input name="name" required maxLength={80} autoComplete="name" /></label>
        <label>Your email<input name="email" type="email" required maxLength={120} autoComplete="email" /></label>
        <label>Message<textarea name="message" required rows={5} maxLength={2000} /></label>
        <button className="btn primary">Open in my email app</button>
      </form>
      <CTA />
    </div>
  );
}

export { CTA };
