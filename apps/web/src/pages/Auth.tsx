import { useEffect, useState } from "react";
import { api } from "../api";
import { useAuth, type Account } from "../auth";
import { go, safeNext, type Route } from "../router";
import { Field, Msg, NOTE_NO_MONEY, useAction } from "../ui";

const after = (a: Account, next: string | null) => go(!a.onboarded ? "/onboarding" : (next ?? "/dashboard"));

function OAuthButtons() {
  const { oauth } = useAuth();
  if (!oauth.length) return null;
  return (
    <div className="oauth">
      {oauth.map((p) => (
        <a key={p} className="btn" href={`/v1/auth/oauth/${p}/start`}>
          Continue with {p === "github" ? "GitHub" : "Google"}
        </a>
      ))}
    </div>
  );
}

let pendingChallenge: { challenge: string; methods: string[]; next: string | null } | null = null;

export function Login({ route }: { route: Route }) {
  const auth = useAuth();
  const a = useAction();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [deact, setDeact] = useState(false);
  const next = safeNext(route.query.get("next"));
  const oerr = route.query.get("error");
  const submit = (reactivate = false) =>
    a.run(async () => {
      try {
        const r = await api<{ account?: Account; twoFactor?: boolean; challenge?: string; methods?: string[] }>("/v1/auth/login", { method: "POST", body: { email, password, ...(reactivate ? { reactivate: true } : {}) } });
        if (r.twoFactor) {
          pendingChallenge = { challenge: r.challenge!, methods: r.methods!, next };
          go("/2fa");
          return;
        }
        auth.setAccount(r.account!);
        after(r.account!, next);
      } catch (e: any) {
        if (e?.code === "ACCOUNT_DEACTIVATED") {
          setDeact(true);
          return;
        }
        throw e;
      }
    });
  return (
    <div className="authbox">
      <h1>Log in</h1>
      <p className="muted small">{NOTE_NO_MONEY}</p>
      {next && <div className="note">Log in to continue.</div>}
      {oerr && <div className="note err">Sign-in with that provider did not work ({oerr}).</div>}
      <form className="ticket" onSubmit={(e) => (e.preventDefault(), setDeact(false), void submit())}>
        <Field label="Email"><input type="email" required autoComplete="email" value={email} onChange={(e) => setEmail(e.target.value)} /></Field>
        <Field label="Password"><input type="password" required autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} /></Field>
        <button className="btn primary" disabled={a.busy}>Log in</button>
        <Msg m={a.msg} />
        {deact && (
          <div className="note">
            This account is deactivated. Your data was kept.{" "}
            <button type="button" className="btn" onClick={() => void submit(true)} disabled={a.busy}>Reactivate and log in</button>
          </div>
        )}
      </form>
      <OAuthButtons />
      <p className="small"><a href="#/forgot">Forgot password?</a> · <a href="#/signup">Sign up</a></p>
      <DemoStart />
    </div>
  );
}

/** Demo key accounts keep working: no email, key stays in this browser. */
function DemoStart() {
  const auth = useAuth();
  const a = useAction();
  const [name, setName] = useState("");
  return (
    <details className="card" style={{ marginTop: 16 }}>
      <summary>Just looking? Start a demo account (no email)</summary>
      <form className="ticket" style={{ marginTop: 8 }} onSubmit={a.form(() => auth.demoStart(name))}>
        <p className="small muted">A demo account keeps its key in this browser only. You get 1,000 points; no settings, security or billing.</p>
        <Field label="Display name"><input maxLength={40} value={name} onChange={(e) => setName(e.target.value)} placeholder="Forecaster" /></Field>
        <button className="btn" disabled={a.busy}>Start demo account</button>
        <Msg m={a.msg} />
      </form>
    </details>
  );
}

export function Signup({ route }: { route: Route }) {
  const auth = useAuth();
  const a = useAction();
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const plan = route.query.get("plan");
  const planName = plan === "analyst" ? "Analyst" : plan === "desk" ? "Desk" : null;
  return (
    <div className="authbox">
      <h1>Create your account</h1>
      <p className="muted small">{NOTE_NO_MONEY} You start with 1,000 points.</p>
      {planName && <div className="note ok">You chose the simulated {planName} plan. You can confirm it under Billing after sign-up.</div>}
      <form
        className="ticket"
        onSubmit={a.form(async () => {
          const r = await api<{ account: Account }>("/v1/auth/signup", { method: "POST", body: { name: name.trim() || undefined, email, password, ...(planName ? { plan } : {}) } });
          auth.setAccount(r.account);
          after(r.account, null);
        })}
      >
        <Field label="Name (optional)"><input maxLength={40} autoComplete="name" value={name} onChange={(e) => setName(e.target.value)} /></Field>
        <Field label="Email"><input type="email" required autoComplete="email" value={email} onChange={(e) => setEmail(e.target.value)} /></Field>
        <Field label="Password" hint="8 characters or more"><input type="password" required minLength={8} autoComplete="new-password" value={password} onChange={(e) => setPassword(e.target.value)} /></Field>
        <button className="btn primary" disabled={a.busy}>Create account</button>
        <Msg m={a.msg} />
      </form>
      <OAuthButtons />
      <p className="small">Already have an account? <a href="#/login">Log in</a></p>
    </div>
  );
}

export function TwoFactor() {
  const auth = useAuth();
  const a = useAction();
  const p = pendingChallenge;
  const [method, setMethod] = useState<"totp" | "email" | "recovery">("totp");
  const [code, setCode] = useState("");
  useEffect(() => {
    if (!p) go("/login");
  }, [p]);
  if (!p) return null;
  return (
    <div className="authbox">
      <h1>Two-factor check</h1>
      <p className="muted small">Enter a code to finish logging in.</p>
      <div className="seg" role="tablist">
        {(["totp", "email", "recovery"] as const).filter((m) => p.methods.includes(m)).map((m) => (
          <button key={m} type="button" className={method === m ? "on" : ""} onClick={() => setMethod(m)}>
            {m === "totp" ? "Authenticator" : m === "email" ? "Emailed code" : "Recovery code"}
          </button>
        ))}
      </div>
      <form
        className="ticket"
        style={{ marginTop: 12 }}
        onSubmit={a.form(async () => {
          const r = await api<{ account: Account }>("/v1/auth/2fa/verify", { method: "POST", body: { challenge: p.challenge, method, code } });
          pendingChallenge = null;
          auth.setAccount(r.account);
          after(r.account, p.next);
        })}
      >
        {method === "email" && (
          <button type="button" className="btn" disabled={a.busy} onClick={() => a.run(async () => (await api("/v1/auth/2fa/email", { method: "POST", body: { challenge: p.challenge } }), "A 6-digit code was sent (in development it is in the server log and outbox)."))}>
            Email me a code
          </button>
        )}
        <Field label={method === "recovery" ? "Recovery code" : "6-digit code"}>
          <input required autoComplete="one-time-code" inputMode={method === "recovery" ? "text" : "numeric"} value={code} onChange={(e) => setCode(e.target.value)} />
        </Field>
        <button className="btn primary" disabled={a.busy}>Verify and log in</button>
        <Msg m={a.msg} />
      </form>
      <p className="small"><a href="#/login">Back to log in</a></p>
    </div>
  );
}

export function Forgot() {
  const a = useAction();
  const [email, setEmail] = useState("");
  return (
    <div className="authbox">
      <h1>Reset your password</h1>
      <form className="ticket" onSubmit={a.form(async () => (await api("/v1/auth/forgot", { method: "POST", body: { email } }), "If an account exists for that address, a reset link is on its way."))}>
        <Field label="Email"><input type="email" required autoComplete="email" value={email} onChange={(e) => setEmail(e.target.value)} /></Field>
        <button className="btn primary" disabled={a.busy}>Send reset link</button>
        <Msg m={a.msg} />
      </form>
      <p className="small"><a href="#/login">Back to log in</a></p>
    </div>
  );
}

export function Reset({ route }: { route: Route }) {
  const a = useAction();
  const [password, setPassword] = useState("");
  const [done, setDone] = useState(false);
  const token = route.query.get("token") ?? "";
  if (done)
    return (
      <div className="authbox">
        <h1>Password changed</h1>
        <p>You were signed out everywhere. <a className="btn primary" href="#/login">Log in</a></p>
      </div>
    );
  return (
    <div className="authbox">
      <h1>Choose a new password</h1>
      <form className="ticket" onSubmit={a.form(async () => (await api("/v1/auth/reset", { method: "POST", body: { token, password } }), setDone(true)))}>
        <Field label="New password" hint="8 characters or more"><input type="password" required minLength={8} autoComplete="new-password" value={password} onChange={(e) => setPassword(e.target.value)} /></Field>
        <button className="btn primary" disabled={a.busy || !token}>Set password</button>
        {!token && <div className="note err">This link has no token. Request a new one.</div>}
        <Msg m={a.msg} />
      </form>
    </div>
  );
}

export function Verify({ route }: { route: Route }) {
  const auth = useAuth();
  const [state, setState] = useState<"working" | "ok" | "bad">("working");
  const token = route.query.get("token");
  useEffect(() => {
    if (!token) return setState("bad");
    api("/v1/auth/verify-email", { method: "POST", body: { token } }).then(
      () => (setState("ok"), void auth.refresh()),
      () => setState("bad"),
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token]);
  return (
    <div className="authbox">
      <h1>Email verification</h1>
      {state === "working" && <p>Checking your link...</p>}
      {state === "ok" && <div className="note ok">Your email is verified. You can now create API keys and receive emailed codes. <a href="#/dashboard">Continue</a></div>}
      {state === "bad" && <div className="note err">This link is invalid, used or expired. Log in and use "Resend" in the banner. <a href="#/login">Log in</a></div>}
    </div>
  );
}
