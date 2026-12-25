import { useEffect, useState } from "react";
import { api, pct, when } from "../api";
import { useAuth, type Account } from "../auth";
import { usePoll } from "../hooks";
import { dt, Field, Meter, money, Msg, NOTE_NO_MONEY, PageHead, useAction } from "../ui";

// ---------------------------------------------------------------- settings (and account lifecycle)

export function Settings({ account }: { account: Account }) {
  const auth = useAuth();
  const a = useAction();
  const pr = account.prefs;
  const [f, setF] = useState({
    name: account.name,
    organization: account.profile.organization ?? "",
    role: account.profile.role ?? "",
    language: pr.language ?? "en",
    timezone: pr.timezone ?? "UTC",
    theme: pr.theme ?? "system",
    notifyEmail: { resolution: true, disputes: true, product: false, ...(pr.notifyEmail ?? {}) } as Record<string, boolean>,
  });
  return (
    <>
      <PageHead title="Account settings">Your details and preferences. Signed in as {account.email}.</PageHead>
      <form
        className="card ticket"
        onSubmit={a.form(async () => {
          const r = await api<{ account: Account }>("/v1/account", { method: "PATCH", body: f });
          auth.setAccount(r.account);
          return "Saved.";
        })}
      >
        <div className="row2">
          <Field label="Display name"><input required maxLength={40} value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} /></Field>
          <Field label="Organization"><input maxLength={80} value={f.organization} onChange={(e) => setF({ ...f, organization: e.target.value })} /></Field>
        </div>
        <div className="row2">
          <Field label="Role"><input maxLength={60} value={f.role} onChange={(e) => setF({ ...f, role: e.target.value })} /></Field>
          <Field label="Time zone"><input maxLength={60} value={f.timezone} onChange={(e) => setF({ ...f, timezone: e.target.value })} /></Field>
        </div>
        <div className="row2">
          <Field label="Language"><select value={f.language} onChange={(e) => setF({ ...f, language: e.target.value })}><option value="en">English</option><option value="es">Spanish</option><option value="fr">French</option><option value="de">German</option></select></Field>
          <Field label="Theme"><select value={f.theme} onChange={(e) => setF({ ...f, theme: e.target.value })}><option value="system">Match my device</option><option value="light">Light</option><option value="dark">Dark</option></select></Field>
        </div>
        <fieldset>
          <legend className="small muted">Email notifications</legend>
          {([["resolution", "Contracts I hold or forecast resolving"], ["disputes", "Disputes on contracts I hold"], ["product", "Product news"]] as const).map(([k, l]) => (
            <label key={k} className="check"><input type="checkbox" checked={!!f.notifyEmail[k]} onChange={(e) => setF({ ...f, notifyEmail: { ...f.notifyEmail, [k]: e.target.checked } })} /> {l}</label>
          ))}
          <p className="small muted">Email is not sent in this build: messages go to the development outbox.</p>
        </fieldset>
        <div><button className="btn primary" disabled={a.busy}>Save settings</button></div>
        <Msg m={a.msg} />
      </form>
      <Lifecycle />
    </>
  );
}

function Lifecycle() {
  const auth = useAuth();
  const a = useAction();
  const [pw, setPw] = useState("");
  const call = (path: string, confirmText: string) =>
    a.run(async () => {
      if (!confirm(confirmText)) return;
      await api(path, { method: "POST", body: { password: pw } });
      await auth.logout();
    });
  return (
    <div className="card ticket danger" style={{ marginTop: 16 }}>
      <h2>Deactivate or delete</h2>
      <p className="small muted">
        <b>Deactivate</b> signs you out everywhere and stops your API keys; your data is kept and logging in offers reactivation. <b>Delete</b> removes your account, sign-in, keys and messages for good. Your past trades stay in the
        ledger under an anonymous id so market totals don't change. Points have no cash value, so there is nothing to withdraw.
      </p>
      <Field label="Confirm with your password"><input type="password" autoComplete="current-password" value={pw} onChange={(e) => setPw(e.target.value)} /></Field>
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
        <button className="btn" disabled={a.busy || !pw} onClick={() => call("/v1/account/deactivate", "Deactivate this account?")}>Deactivate account</button>
        <button className="btn" style={{ color: "var(--bad)" }} disabled={a.busy || !pw} onClick={() => call("/v1/account/delete", "Permanently delete this account? This cannot be undone.")}>Delete account</button>
      </div>
      <Msg m={a.msg} />
    </div>
  );
}

// ---------------------------------------------------------------- profile

export function Profile({ account }: { account: Account }) {
  const { data } = usePoll(() => api<{ activity: Array<{ kind: string; detail: string; created_at: string }>; connected: string[] }>("/v1/account/activity"), [], 15000);
  const p = account.profile;
  return (
    <>
      <PageHead title="Profile">Personal information, connected accounts and recent activity.</PageHead>
      <div className="grid cols-2">
        <div className="card">
          <h2>Personal information</h2>
          <dl className="kv">
            <dt>Name</dt><dd>{account.name}</dd>
            <dt>Email</dt><dd>{account.email} {account.verified ? <span className="chip OPEN">verified</span> : <span className="chip CLOSED">not verified</span>}</dd>
            <dt>Organization</dt><dd>{p.organization || "n/a"}</dd>
            <dt>Role</dt><dd>{p.role || "n/a"}</dd>
            <dt>Portfolio</dt><dd>{p.portfolioName || "n/a"}</dd>
            <dt>Member since</dt><dd>{dt(account.createdAt)}</dd>
          </dl>
          <a className="btn" href="#/settings">Edit in settings</a>
        </div>
        <div className="grid">
          <div className="card">
            <h2>Connected accounts</h2>
            {data?.connected.length ? <ul className="plain">{data.connected.map((c) => <li key={c}>{c}</li>)}</ul> : <p className="small muted">None. Google and GitHub appear here when sign-in with them is configured and used.</p>}
          </div>
          <div className="card">
            <h2>Activity history</h2>
            <ul className="plain">{(data?.activity ?? []).map((r, i) => <li key={i} className="small">{r.detail || r.kind} <span className="muted">{dt(r.created_at)}</span></li>)}</ul>
          </div>
        </div>
      </div>
    </>
  );
}

// ---------------------------------------------------------------- security

interface Sess { id: string; userAgent: string | null; ip: string | null; lastSeen: string; current: boolean }
interface KeyRow { id: string; label: string; prefix: string; createdAt: string; lastUsed: string | null; revokedAt: string | null }

export function Security({ account }: { account: Account }) {
  const auth = useAuth();
  return (
    <>
      <PageHead title="Security">Two-factor sign-in, password, sessions and API keys. API keys trade your simulated points only.</PageHead>
      {!account.verified && <ResendBanner />}
      <div className="grid cols-2">
        <div className="grid">
          <TwoFA account={account} onChange={() => void auth.refresh()} />
          <Password />
        </div>
        <div className="grid">
          <Sessions />
          <ApiKeys verified={account.verified} />
        </div>
      </div>
    </>
  );
}

export function ResendBanner() {
  const a = useAction();
  return (
    <div className="note" style={{ marginBottom: 12 }}>
      Your email is not verified. Verify it to create API keys and receive emailed codes.{" "}
      <button className="btn" disabled={a.busy} onClick={() => a.run(async () => (await api("/v1/auth/resend-verification", { method: "POST" }), "Sent. In development the link is in the server log and GET /v1/dev/outbox."))}>Resend link</button>
      <Msg m={a.msg} />
    </div>
  );
}

function TwoFA({ account, onChange }: { account: Account; onChange: () => void }) {
  const a = useAction();
  const [setup, setSetup] = useState<{ secret: string; uri: string } | null>(null);
  const [code, setCode] = useState("");
  const [pw, setPw] = useState("");
  const [codes, setCodes] = useState<string[] | null>(null);
  const status = usePoll(() => api<{ enabled: boolean; recoveryCodesLeft: number }>("/v1/account/2fa"), [account.twoFactor.totp, codes], 30000);
  const enabled = status.data?.enabled ?? account.twoFactor.totp;
  return (
    <div className="card ticket">
      <h2>Two-factor sign-in</h2>
      <p className="small muted">After your password you enter an authenticator code, an emailed 6-digit code (verified email only) or a recovery code. It is optional and not part of sign-up.</p>
      {!enabled && !setup && <button className="btn primary" onClick={() => a.run(async () => void setSetup(await api("/v1/account/2fa/setup", { method: "POST" })))}>Set up authenticator</button>}
      {!enabled && setup && (
        <form className="ticket" onSubmit={a.form(async () => {
          const r = await api<{ recoveryCodes: string[] }>("/v1/account/2fa/enable", { method: "POST", body: { code } });
          setCodes(r.recoveryCodes);
          setSetup(null);
          setCode("");
          onChange();
        })}>
          <p className="small">Add this secret to an authenticator app (manual entry, 6 digits, 30 seconds): <code className="hash">{setup.secret}</code></p>
          <Field label="Code from the app"><input required inputMode="numeric" autoComplete="one-time-code" value={code} onChange={(e) => setCode(e.target.value)} /></Field>
          <button className="btn primary" disabled={a.busy}>Turn on</button>
        </form>
      )}
      {enabled && (
        <>
          <div className="note ok">Two-factor is on. {status.data ? `${status.data.recoveryCodesLeft} recovery codes left.` : ""}</div>
          <Field label="Password (to change two-factor)"><input type="password" autoComplete="current-password" value={pw} onChange={(e) => setPw(e.target.value)} /></Field>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            <button className="btn" disabled={a.busy || !pw} onClick={() => a.run(async () => setCodes((await api<{ recoveryCodes: string[] }>("/v1/account/2fa/recovery-codes", { method: "POST", body: { password: pw } })).recoveryCodes))}>New recovery codes</button>
            <button className="btn" disabled={a.busy || !pw} onClick={() => a.run(async () => { await api("/v1/account/2fa/disable", { method: "POST", body: { password: pw } }); setPw(""); setCodes(null); onChange(); return "Two-factor is off."; })}>Turn off</button>
          </div>
        </>
      )}
      {codes && (
        <div className="note">
          <b>Recovery codes. Save them now: each works once and they are not shown again.</b>
          <pre className="hash">{codes.join("\n")}</pre>
        </div>
      )}
      <Msg m={a.msg} />
    </div>
  );
}

function Password() {
  const a = useAction();
  const [cur, setCur] = useState("");
  const [pw, setPw] = useState("");
  return (
    <form className="card ticket" onSubmit={a.form(async () => {
      await api("/v1/account/password", { method: "POST", body: { current: cur, password: pw } });
      setCur(""); setPw("");
      return "Password changed. Other devices were signed out.";
    })}>
      <h2>Change password</h2>
      <Field label="Current password"><input type="password" required autoComplete="current-password" value={cur} onChange={(e) => setCur(e.target.value)} /></Field>
      <Field label="New password" hint="8 characters or more"><input type="password" required minLength={8} autoComplete="new-password" value={pw} onChange={(e) => setPw(e.target.value)} /></Field>
      <div><button className="btn primary" disabled={a.busy}>Change password</button></div>
      <Msg m={a.msg} />
    </form>
  );
}

function Sessions() {
  const a = useAction();
  const { data, reload } = usePoll(() => api<{ sessions: Sess[] }>("/v1/account/sessions"), [], 15000);
  return (
    <div className="card">
      <h2>Sessions</h2>
      <table className="data">
        <tbody>
          {(data?.sessions ?? []).map((s) => (
            <tr key={s.id}>
              <td className="small">{(s.userAgent || "unknown device").slice(0, 60)} {s.current && <span className="chip OPEN">this device</span>}<div className="muted">{s.ip} · last seen {dt(s.lastSeen)}</div></td>
              <td className="r">{!s.current && <button className="btn" disabled={a.busy} onClick={() => a.run(async () => { await api(`/v1/account/sessions/${s.id}`, { method: "DELETE" }); reload(); })}>Revoke</button>}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <Msg m={a.msg} />
    </div>
  );
}

function ApiKeys({ verified }: { verified: boolean }) {
  const a = useAction();
  const [label, setLabel] = useState("");
  const [shown, setShown] = useState<string | null>(null);
  const { data, reload } = usePoll(() => api<{ keys: KeyRow[] }>("/v1/account/api-keys"), [], 15000);
  return (
    <div className="card ticket">
      <h2>API keys</h2>
      <p className="small muted">Send a key as <code>Authorization: Bearer ftsim_…</code>. Keys act on your simulated account and stop if you deactivate or delete it. Needs a verified email.</p>
      <form style={{ display: "flex", gap: 8 }} onSubmit={a.form(async () => {
        const r = await api<{ apiKey: string }>("/v1/account/api-keys", { method: "POST", body: { label } });
        setShown(r.apiKey); setLabel(""); reload();
      })}>
        <input aria-label="Key label" required maxLength={40} placeholder="Label, e.g. my bot" value={label} onChange={(e) => setLabel(e.target.value)} />
        <button className="btn primary" disabled={a.busy || !verified}>Create key</button>
      </form>
      {!verified && <div className="note">Verify your email first.</div>}
      {shown && <div className="note ok">Copy this key now; it is not shown again.<pre className="hash">{shown}</pre></div>}
      <table className="data">
        <tbody>
          {(data?.keys ?? []).map((k) => (
            <tr key={k.id}>
              <td className="small"><b>{k.label}</b> <span className="num muted">{k.prefix}…</span><div className="muted">created {dt(k.createdAt)} · {k.lastUsed ? `used ${dt(k.lastUsed)}` : "never used"}</div></td>
              <td className="r">{k.revokedAt ? <span className="chip">revoked</span> : <button className="btn" disabled={a.busy} onClick={() => a.run(async () => { await api(`/v1/account/api-keys/${k.id}`, { method: "DELETE" }); reload(); })}>Revoke</button>}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <Msg m={a.msg} />
    </div>
  );
}

// ---------------------------------------------------------------- billing (simulated)

interface Billing {
  plan: "free" | "analyst" | "desk";
  plans: Array<{ key: "free" | "analyst" | "desk"; name: string; priceCents: number; blurb: string; limits: Record<string, number> }>;
  periodEnd: string;
  cancelAtPeriodEnd: boolean;
  chosenPlan: string | null;
  usage: Array<{ metric: string; label: string; used: number; limit: number }>;
  cards: Array<{ id: string; brand: string; last4: string; expMonth: number; expYear: number; default: boolean }>;
  invoices: Array<{ id: string; plan: string; amountCents: number; description: string; createdAt: string }>;
  notice: string;
}

export function BillingPage() {
  const a = useAction();
  const { data, reload } = usePoll(() => api<Billing>("/v1/billing"), [], 20000);
  const [card, setCard] = useState({ number: "4242 4242 4242 4242", expMonth: 12, expYear: new Date().getFullYear() + 2 });
  if (!data) return <div className="empty">Loading billing...</div>;
  const act = (path: string, body?: unknown, ok?: string) => a.run(async () => { await api(path, { method: "POST", body }); reload(); return ok; });
  return (
    <>
      <PageHead title="Billing and subscription">{NOTE_NO_MONEY} Plans only change usage limits and never change your points.</PageHead>
      <div className="note" style={{ marginBottom: 12 }}>{data.notice}</div>
      {data.chosenPlan && <div className="note ok" style={{ marginBottom: 12 }}>You chose the {data.chosenPlan} plan at sign-up. Add a simulated card, then select it below.</div>}
      <div className="grid cols-3 plans">
        {data.plans.map((p) => (
          <div key={p.key} className={`card plan ${data.plan === p.key ? "hi" : ""}`}>
            <h2>{p.name} {data.plan === p.key && <span className="chip OPEN">current</span>}</h2>
            <div className="price"><b>{money(p.priceCents)}</b> <span className="muted small">simulated / month</span></div>
            <p className="small muted">{p.blurb}</p>
            <ul className="small">
              <li>{p.limits.orders!.toLocaleString("en-US")} orders a month</li>
              <li>{p.limits.forecasts!.toLocaleString("en-US")} forecasts a month</li>
              <li>{p.limits.apiRequests!.toLocaleString("en-US")} API requests a month</li>
              <li>{p.limits.apiKeys} API keys</li>
            </ul>
            {data.plan !== p.key && <button className="btn primary" disabled={a.busy} onClick={() => act("/v1/billing/plan", { plan: p.key }, `Switched to ${p.name} (simulated).`)}>{p.priceCents > PLAN_PRICE(data, data.plan) ? "Upgrade" : "Downgrade"} to {p.name}</button>}
          </div>
        ))}
      </div>
      <Msg m={a.msg} />
      <div className="grid cols-2" style={{ marginTop: 16 }}>
        <div className="grid">
          <div className="card">
            <h2>Current period</h2>
            <p className="small muted">Ends {dt(data.periodEnd)}. {data.cancelAtPeriodEnd ? "Set to cancel: you move to Free then." : data.plan === "free" ? "The Free plan has no renewal." : "Renews automatically (simulated)."}</p>
            {data.usage.map((u) => <Meter key={u.metric} label={u.label} used={u.used} limit={u.limit} />)}
            {data.plan !== "free" && (data.cancelAtPeriodEnd
              ? <button className="btn" disabled={a.busy} onClick={() => act("/v1/billing/resume", undefined, "Subscription resumed.")}>Resume subscription</button>
              : <button className="btn" disabled={a.busy} onClick={() => act("/v1/billing/cancel", undefined, "Will cancel at period end.")}>Cancel at period end</button>)}
          </div>
          <div className="card">
            <h2>Invoices (simulated)</h2>
            {data.invoices.length === 0 ? <p className="small muted">No invoices.</p> : (
              <table className="data"><tbody>{data.invoices.map((i) => <tr key={i.id}><td className="small">{i.description}<div className="muted">{dt(i.createdAt)}</div></td><td className="r num">{money(i.amountCents)}</td></tr>)}</tbody></table>
            )}
          </div>
        </div>
        <div className="card ticket">
          <h2>Payment cards (simulated)</h2>
          <p className="small muted">Only simulated test cards are accepted (4242 4242 4242 4242, 5555 5555 5555 4444, 3782 822463 10005). Real cards are refused and only a brand and last four digits are kept.</p>
          {data.cards.map((c) => (
            <div key={c.id} className="small" style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
              <span>{c.brand} ending {c.last4} · {c.expMonth}/{c.expYear} {c.default && <span className="chip">default</span>}</span>
              <button className="btn" disabled={a.busy} onClick={() => a.run(async () => { await api(`/v1/billing/cards/${c.id}`, { method: "DELETE" }); reload(); })}>Remove</button>
            </div>
          ))}
          <form className="ticket" onSubmit={a.form(async () => { await api("/v1/billing/cards", { method: "POST", body: card }); reload(); return "Simulated card added."; })}>
            <Field label="Test card number"><input value={card.number} onChange={(e) => setCard({ ...card, number: e.target.value })} autoComplete="off" /></Field>
            <div className="row2">
              <Field label="Expiry month"><input type="number" min={1} max={12} value={card.expMonth} onChange={(e) => setCard({ ...card, expMonth: Number(e.target.value) })} /></Field>
              <Field label="Expiry year"><input type="number" min={2025} value={card.expYear} onChange={(e) => setCard({ ...card, expYear: Number(e.target.value) })} /></Field>
            </div>
            <button className="btn" disabled={a.busy}>Add simulated card</button>
          </form>
        </div>
      </div>
    </>
  );
}
const PLAN_PRICE = (b: Billing, k: string) => b.plans.find((p) => p.key === k)?.priceCents ?? 0;

// ---------------------------------------------------------------- notifications

interface Note { id: number; kind: string; title: string; body: string; link: string | null; read_at: string | null; created_at: string }
export function Notifications() {
  const a = useAction();
  const { data, reload } = usePoll(() => api<{ notifications: Note[]; unread: number }>("/v1/notifications"), [], 8000);
  return (
    <>
      <PageHead title="Notifications">Account events and updates on contracts you hold or forecast. They refresh every few seconds.</PageHead>
      <div style={{ marginBottom: 12 }}><button className="btn" disabled={a.busy || !data?.unread} onClick={() => a.run(async () => { await api("/v1/notifications/read-all", { method: "POST" }); reload(); })}>Mark all read</button></div>
      {data && data.notifications.length === 0 && <div className="card empty">Nothing yet.</div>}
      <div className="grid">
        {(data?.notifications ?? []).map((n) => (
          <div key={n.id} className={`card note-row ${n.read_at ? "" : "unread"}`}>
            <div><b>{n.title}</b> {!n.read_at && <span className="chip OPEN">new</span>}<div className="small muted">{n.body}</div></div>
            <div className="small muted">{dt(n.created_at)}{n.link && <> · <a href={n.link.replace("/app", "")} onClick={() => void api(`/v1/notifications/${n.id}/read`, { method: "POST" })}>Open</a></>}</div>
          </div>
        ))}
      </div>
    </>
  );
}

// ---------------------------------------------------------------- messages and help

interface Thread { id: number; subject: string; status: string; updated_at: string }
export function Messages({ openId }: { openId?: number }) {
  const a = useAction();
  const [sel, setSel] = useState<number | null>(openId ?? null);
  const [subject, setSubject] = useState("");
  const [body, setBody] = useState("");
  const [reply, setReply] = useState("");
  const list = usePoll(() => api<{ threads: Thread[] }>("/v1/threads"), [], 10000);
  const thread = usePoll(() => (sel ? api<{ thread: Thread; messages: Array<{ id: number; author: string; body: string; created_at: string }> }>(`/v1/threads/${sel}`) : Promise.resolve(null)), [sel], 6000);
  return (
    <>
      <PageHead title="Messages">Support conversations. Replies from support appear here and in Notifications.</PageHead>
      <div className="grid cols-2">
        <div className="grid">
          <form className="card ticket" onSubmit={a.form(async () => {
            const r = await api<{ id: number }>("/v1/threads", { method: "POST", body: { subject, body } });
            setSubject(""); setBody(""); setSel(r.id); list.reload();
          })}>
            <h2>New conversation</h2>
            <Field label="Subject"><input required minLength={3} maxLength={120} value={subject} onChange={(e) => setSubject(e.target.value)} /></Field>
            <Field label="Message"><textarea required minLength={3} maxLength={4000} rows={4} value={body} onChange={(e) => setBody(e.target.value)} /></Field>
            <div><button className="btn primary" disabled={a.busy}>Send</button></div>
            <Msg m={a.msg} />
          </form>
          <div className="card">
            <h2>Conversations</h2>
            {(list.data?.threads ?? []).length === 0 && <p className="small muted">None yet.</p>}
            <ul className="plain">{(list.data?.threads ?? []).map((t) => <li key={t.id}><button className="linkbtn" onClick={() => setSel(t.id)}>{t.subject}</button> <span className={`chip ${t.status === "open" ? "OPEN" : ""}`}>{t.status}</span></li>)}</ul>
          </div>
        </div>
        <div className="card ticket">
          {!thread.data ? <p className="muted">Select a conversation.</p> : (
            <>
              <h2>{thread.data.thread.subject} <span className="chip">{thread.data.thread.status}</span></h2>
              <div className="msgs">{thread.data.messages.map((m) => <div key={m.id} className={`msg ${m.author}`}><div className="small muted">{m.author === "user" ? "You" : "Support"} · {dt(m.created_at)}</div>{m.body}</div>)}</div>
              {thread.data.thread.status === "open" ? (
                <>
                  <form className="ticket" onSubmit={a.form(async () => { await api(`/v1/threads/${sel}/reply`, { method: "POST", body: { body: reply } }); setReply(""); thread.reload(); })}>
                    <textarea aria-label="Reply" required rows={3} maxLength={4000} value={reply} onChange={(e) => setReply(e.target.value)} />
                    <div style={{ display: "flex", gap: 8 }}><button className="btn primary" disabled={a.busy}>Reply</button>
                    <button type="button" className="btn" onClick={() => a.run(async () => { await api(`/v1/threads/${sel}/close`, { method: "POST" }); thread.reload(); list.reload(); })}>Close</button></div>
                  </form>
                </>
              ) : <button className="btn" onClick={() => a.run(async () => { await api(`/v1/threads/${sel}/reopen`, { method: "POST" }); thread.reload(); list.reload(); })}>Reopen</button>}
            </>
          )}
        </div>
      </div>
    </>
  );
}

export function Help({ signedIn }: { signedIn: boolean }) {
  const [q, setQ] = useState("");
  const [term, setTerm] = useState("");
  useEffect(() => { const t = setTimeout(() => setTerm(q), 200); return () => clearTimeout(t); }, [q]);
  const { data } = usePoll(() => api<{ articles: Array<{ id: string; title: string; body: string }> }>(`/v1/help?q=${encodeURIComponent(term)}`), [term], 600_000);
  return (
    <>
      <PageHead title="Help and support">Search the help articles, or {signedIn ? <a href="#/messages">open a support conversation</a> : <><a href="#/login">log in</a> to open a support conversation</>}.</PageHead>
      <input type="search" aria-label="Search help" placeholder="Search help" value={q} onChange={(e) => setQ(e.target.value)} style={{ maxWidth: 360, marginBottom: 12 }} />
      {data && data.articles.length === 0 && <div className="card empty">No article matches. Try another word, or contact support.</div>}
      <div className="grid">{(data?.articles ?? []).map((a) => <details key={a.id} className="card"><summary><b>{a.title}</b></summary><p>{a.body}</p></details>)}</div>
    </>
  );
}

// ---------------------------------------------------------------- forecasts and disputes (this app's main sections)

export function Forecasts() {
  const { data, error } = usePoll(() => api<{ forecasts: Array<{ id: number; contractId: string; question: string; probability: number; ts: number; status: string; outcome: string | null }> }>("/v1/me/forecasts"), [], 8000);
  if (error) return <div className="note err">{error}</div>;
  return (
    <>
      <PageHead title="Forecasts">Probabilities you filed. They are stamped by the server and chained by hash, so they cannot be backdated. See <a href="#/scoreboard">the scoreboard</a> for scores.</PageHead>
      <div className="card wrap">
        {!data ? <div className="empty">Loading...</div> : data.forecasts.length === 0 ? <div className="empty">No forecasts yet. Open a <a href="#/markets">market</a> and file one.</div> : (
          <table className="data">
            <thead><tr><th>Contract</th><th className="r">Your forecast</th><th>Filed</th><th>Outcome</th></tr></thead>
            <tbody>{data.forecasts.map((f) => <tr key={f.id}><td><a href={`#/c/${f.contractId}`}>{f.question}</a> <span className={`chip ${f.status}`}>{f.status}</span></td><td className="r num">{pct(f.probability / 100)}</td><td className="small">{when(f.ts)}</td><td>{f.outcome ?? "pending"}</td></tr>)}</tbody>
          </table>
        )}
      </div>
    </>
  );
}

export function Disputes({ userId }: { userId: string | null }) {
  const { data, error } = usePoll(() => api<{ disputes: Array<{ id: number; contractId: string; openedBy: string; openedByName: string; reason: string; status: string; openedAt: number; note: string | null }> }>("/v1/disputes"), [], 8000);
  if (error) return <div className="note err">{error}</div>;
  return (
    <>
      <PageHead title="Disputes">Anyone with an account can dispute a resolution during its window. While a dispute is open nothing is paid; a curator upholds the result or voids the contract.</PageHead>
      <div className="card wrap">
        {!data ? <div className="empty">Loading...</div> : data.disputes.length === 0 ? <div className="empty">No disputes have been opened.</div> : (
          <table className="data">
            <thead><tr><th>Contract</th><th>Reason</th><th>Status</th><th>Opened</th></tr></thead>
            <tbody>{data.disputes.map((d) => <tr key={d.id}><td><a href={`#/c/${d.contractId}`}>{d.contractId}</a> {userId && d.openedBy === userId && <span className="chip OPEN">yours</span>}</td><td className="small">{d.reason}{d.note && <div className="muted">Curator: {d.note}</div>}</td><td><span className={`chip ${d.status === "OPEN" ? "DISPUTED" : "RESOLVED"}`}>{d.status}</span></td><td className="small">{when(d.openedAt)}</td></tr>)}</tbody>
          </table>
        )}
      </div>
    </>
  );
}
