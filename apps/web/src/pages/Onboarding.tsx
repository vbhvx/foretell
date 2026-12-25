import { useState } from "react";
import { api, pts } from "../api";
import { useAuth, type Account } from "../auth";
import { go } from "../router";
import { Field, Msg, useAction } from "../ui";
import { usePoll } from "../hooks";

interface CheckItem {
  id: string;
  label: string;
  done: boolean;
  href: string;
}

const ROLES: Array<[string, string]> = [["forecaster", "Forecaster"], ["trader", "Trader"], ["researcher", "Researcher"], ["student", "Student"], ["other", "Other"]];
const DOMAINS: Array<[string, string]> = [["earthquakes", "Earthquakes"], ["weather", "Weather"], ["hydrology", "River levels"]];

export function Onboarding({ account }: { account: Account }) {
  const auth = useAuth();
  const a = useAction();
  const p = account.profile;
  const step = Math.min(account.onboardingStep, 4);
  const [view, setView] = useState(step);
  const [f1, setF1] = useState({ name: account.name, organization: p.organization ?? "", role: p.role ?? "forecaster" });
  const [f2, setF2] = useState<{ interests: string[]; theme: string; notifyEmail: { resolution: boolean; disputes: boolean; product: boolean } }>({
    interests: p.interests ?? ["earthquakes"],
    theme: account.prefs.theme ?? "system",
    notifyEmail: { resolution: true, disputes: true, product: false, ...(account.prefs.notifyEmail ?? {}) },
  });
  const [f3, setF3] = useState({ portfolioName: p.portfolioName ?? `${account.name}'s portfolio`, timezone: account.prefs.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone ?? "UTC", focus: p.focus ?? "both" });
  const { data: dash, reload } = usePoll(() => (view === 4 ? api<{ checklist: CheckItem[]; stats: { availablePoints: number } }>("/v1/dashboard") : Promise.resolve(null)), [view], 5000);

  const save = (n: number, body: unknown) =>
    a.run(async () => {
      const r = await api<{ account: Account }>(`/v1/account/onboarding/${n}`, { method: "POST", body });
      auth.setAccount(r.account);
      setView(n + 1);
    });

  return (
    <div className="authbox wide">
      <ol className="steps" aria-label="Onboarding steps">
        {["Profile", "Preferences", "Your portfolio", "Launch checklist"].map((t, i) => (
          <li key={t} className={i + 1 === view ? "on" : i + 1 < view ? "done" : ""} aria-current={i + 1 === view ? "step" : undefined}>
            {i + 1}. {t}
          </li>
        ))}
      </ol>
      {view === 1 && (
        <form className="ticket" onSubmit={(e) => (e.preventDefault(), void save(1, f1))}>
          <h1>Profile</h1>
          <Field label="Display name (shown on the scoreboard)"><input required maxLength={40} value={f1.name} onChange={(e) => setF1({ ...f1, name: e.target.value })} /></Field>
          <Field label="Organization (optional)"><input maxLength={80} value={f1.organization} onChange={(e) => setF1({ ...f1, organization: e.target.value })} /></Field>
          <Field label="What describes you best?">
            <select value={f1.role} onChange={(e) => setF1({ ...f1, role: e.target.value })}>{ROLES.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select>
          </Field>
          <button className="btn primary" disabled={a.busy}>Continue</button>
          <Msg m={a.msg} />
        </form>
      )}
      {view === 2 && (
        <form className="ticket" onSubmit={(e) => (e.preventDefault(), void save(2, f2))}>
          <h1>Preferences</h1>
          <fieldset>
            <legend className="small muted">Domains you care about</legend>
            {DOMAINS.map(([v, l]) => (
              <label key={v} className="check">
                <input type="checkbox" checked={f2.interests.includes(v)} onChange={(e) => setF2({ ...f2, interests: e.target.checked ? [...f2.interests, v] : f2.interests.filter((x) => x !== v) })} /> {l}
              </label>
            ))}
          </fieldset>
          <Field label="Theme">
            <select value={f2.theme} onChange={(e) => setF2({ ...f2, theme: e.target.value })}><option value="system">Match my device</option><option value="light">Light</option><option value="dark">Dark</option></select>
          </Field>
          <fieldset>
            <legend className="small muted">Email me about</legend>
            {([["resolution", "Contracts I hold or forecast resolving"], ["disputes", "Disputes on contracts I hold"], ["product", "Product news"]] as const).map(([k, l]) => (
              <label key={k} className="check"><input type="checkbox" checked={f2.notifyEmail[k]} onChange={(e) => setF2({ ...f2, notifyEmail: { ...f2.notifyEmail, [k]: e.target.checked } })} /> {l}</label>
            ))}
          </fieldset>
          <div style={{ display: "flex", gap: 8 }}><button type="button" className="btn" onClick={() => setView(1)}>Back</button><button className="btn primary" disabled={a.busy}>Continue</button></div>
          <Msg m={a.msg} />
        </form>
      )}
      {view === 3 && (
        <form className="ticket" onSubmit={(e) => (e.preventDefault(), void save(3, f3))}>
          <h1>Set up your portfolio</h1>
          <p className="muted small">Your trading account already holds 1,000 starting points. They are simulated and have no cash value.</p>
          <Field label="Portfolio name"><input required maxLength={40} value={f3.portfolioName} onChange={(e) => setF3({ ...f3, portfolioName: e.target.value })} /></Field>
          <Field label="Time zone"><input required maxLength={60} value={f3.timezone} onChange={(e) => setF3({ ...f3, timezone: e.target.value })} /></Field>
          <Field label="Where do you want to start?">
            <select value={f3.focus} onChange={(e) => setF3({ ...f3, focus: e.target.value })}><option value="both">Trading and forecasting</option><option value="trading">Trading</option><option value="forecasting">Forecasting</option></select>
          </Field>
          <div style={{ display: "flex", gap: 8 }}><button type="button" className="btn" onClick={() => setView(2)}>Back</button><button className="btn primary" disabled={a.busy}>Continue</button></div>
          <Msg m={a.msg} />
        </form>
      )}
      {view === 4 && (
        <div className="ticket">
          <h1>Launch checklist</h1>
          <p className="muted small">Do these now or later from the dashboard. {dash ? `You have ${pts(dash.stats.availablePoints)} simulated points.` : ""}</p>
          <ul className="checklist">
            {(dash?.checklist ?? []).map((c) => (
              <li key={c.id} className={c.done ? "done" : ""}>
                <span aria-hidden>{c.done ? "✓" : "○"}</span> {c.done ? c.label : <a href={c.href.replace("/app", "")}>{c.label}</a>}
              </li>
            ))}
          </ul>
          <div style={{ display: "flex", gap: 8 }}>
            <button type="button" className="btn" onClick={() => setView(3)}>Back</button>
            <button type="button" className="btn" onClick={reload}>Refresh</button>
            <button
              className="btn primary"
              disabled={a.busy}
              onClick={() =>
                a.run(async () => {
                  const r = await api<{ account: Account }>("/v1/account/onboarding", { method: "POST" });
                  auth.setAccount(r.account);
                  go("/dashboard");
                })
              }
            >
              Finish onboarding
            </button>
          </div>
          <Msg m={a.msg} />
        </div>
      )}
    </div>
  );
}
