import { StrictMode, useEffect, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import "./app.css";
import { AuthProvider, useAuth } from "./auth";
import { decide, type Who } from "./guard";
import { go, useRoute, type Route } from "./router";
import { Agora } from "./pages/Agora";
import { ContractPage } from "./pages/ContractPage";
import { Docs } from "./pages/Docs";
import { Markets } from "./pages/Markets";
import { Portfolio } from "./pages/Portfolio";
import { Scoreboard } from "./pages/Scoreboard";
import { About, Contact, Explore, Pricing } from "./pages/Public";
import { Forgot, Login, Reset, Signup, TwoFactor, Verify } from "./pages/Auth";
import { Onboarding } from "./pages/Onboarding";
import { Dashboard } from "./pages/Dashboard";
import { BillingPage, Disputes, Forecasts, Help, Messages, Notifications, Profile, ResendBanner, Security, Settings } from "./pages/Account";
import { NOTE_NO_MONEY } from "./ui";

const PUBLIC_NAV = [["/explore", "Explore"], ["/pricing", "Pricing"], ["/about", "About"], ["/docs", "Docs"], ["/contact", "Contact"]];
const SIDE_NAV: Array<[string, string, boolean]> = [
  ["/dashboard", "Dashboard", false],
  ["/markets", "Markets", false],
  ["/agora", "Agora domains", false],
  ["/portfolio", "Positions", false],
  ["/forecasts", "Forecasts", false],
  ["/disputes", "Disputes", false],
  ["/scoreboard", "Scoreboard", false],
  ["/notifications", "Notifications", true],
  ["/messages", "Messages", true],
  ["/profile", "Profile", true],
  ["/settings", "Settings", true],
  ["/billing", "Billing", true],
  ["/security", "Security", true],
  ["/help", "Help", false],
];

function whoOf(state: ReturnType<typeof useAuth>["state"]): Who {
  if (state.status === "account") return { status: "account", onboarded: state.account.onboarded };
  return state.status === "demo" ? { status: "demo" } : { status: state.status };
}

function Page({ route }: { route: Route }) {
  const auth = useAuth();
  const s = auth.state;
  const p = route.parts;
  switch (p[0]) {
    case "explore": return <Explore />;
    case "pricing": return <Pricing />;
    case "about": return <About />;
    case "contact": return <Contact />;
    case "docs": return <Docs />;
    case "markets": return <Markets />;
    case "agora": return <Agora domain={p[1]} />;
    case "c": return p[1] ? <ContractPage id={p[1]} /> : <Markets />;
    case "scoreboard": return <Scoreboard />;
    case "help": return <Help signedIn={s.status !== "anon"} />;
    case "login": return <Login route={route} />;
    case "signup": return <Signup route={route} />;
    case "2fa": return <TwoFactor />;
    case "forgot": return <Forgot />;
    case "reset": return <Reset route={route} />;
    case "verify": return <Verify route={route} />;
    case "dashboard": return <Dashboard />;
    case "portfolio": return <Portfolio />;
    case "forecasts": return <Forecasts />;
    case "disputes": return <Disputes userId={s.status === "account" ? s.account.userId : null} />;
    case "onboarding": return s.status === "account" ? <Onboarding account={s.account} /> : null;
    case "notifications": return <Notifications />;
    case "messages": return <Messages />;
    case "profile": return s.status === "account" ? <Profile account={s.account} /> : null;
    case "settings": return s.status === "account" ? <Settings account={s.account} /> : null;
    case "billing": return <BillingPage />;
    case "security": return s.status === "account" ? <Security account={s.account} /> : null;
    default: return null;
  }
}

function NeedsAccount() {
  return (
    <div className="card empty">
      <h2>This needs an email account</h2>
      <p>You are using a demo key account. Settings, security, billing and messages belong to email accounts. <a href="#/signup">Create one</a> (you get 1,000 fresh simulated points).</p>
    </div>
  );
}

function Shell({ route, children }: { route: Route; children: ReactNode }) {
  const auth = useAuth();
  const s = auth.state;
  const signedIn = s.status === "account" || s.status === "demo";
  const active = "/" + (route.parts[0] === "c" ? "markets" : (route.parts[0] ?? ""));
  const onboarding = route.parts[0] === "onboarding";
  return (
    <>
      <div className="banner">Simulation. {NOTE_NO_MONEY}</div>
      <header className="top">
        <a className="logo" href="/" aria-label="Foretell home">
          <img src="/favicon.svg" width={22} height={22} alt="" />
          Foretell
        </a>
        {!signedIn && (
          <nav aria-label="Main">
            {PUBLIC_NAV.map(([href, label]) => <a key={href} href={`#${href}`} className={active === href ? "on" : ""}>{label}</a>)}
          </nav>
        )}
        <span className="spacer" />
        {s.status === "anon" && (<><a className="btn" href="#/login">Log in</a><a className="btn primary" href="#/signup">Sign up</a></>)}
        {signedIn && (
          <div className="who">
            <span className="muted">Signed in as</span> <b>{s.status === "account" ? s.account.name : s.name}</b>
            <button className="btn" onClick={() => void auth.logout()}>Log out</button>
          </div>
        )}
      </header>
      {s.status === "account" && !s.account.verified && !onboarding && <div className="verifybar"><ResendBanner /></div>}
      {signedIn && !onboarding ? (
        <div className="appgrid">
          <nav className="side" aria-label="App">
            {SIDE_NAV.filter(([, , accountOnly]) => s.status === "account" || !accountOnly).map(([href, label]) => (
              <a key={href} href={`#${href}`} className={active === href ? "on" : ""}>{label}</a>
            ))}
          </nav>
          <main>{children}</main>
        </div>
      ) : (
        <main>{children}</main>
      )}
      <footer className="foot">
        Foretell is a portfolio simulation built on the Counterpoint exchange engine. Points and plans have no cash value. Resolution data: USGS earthquake catalogue (public domain) and offline synthetic catalogues for
        earthquakes, weather and river levels. Not a betting product. <a href="#/about">About</a> · <a href="#/pricing">Pricing</a> · <a href="#/help">Help</a> · <a href="#/contact">Contact</a> · <a href="/">Home</a>
      </footer>
    </>
  );
}

function App() {
  const route = useRoute();
  const auth = useAuth();
  const d = decide(route.path, whoOf(auth.state));
  useEffect(() => {
    if (d.kind === "redirect") go(d.to);
  }, [d.kind, d.kind === "redirect" ? d.to : ""]);
  return (
    <Shell route={route}>
      {d.kind === "loading" && <div className="empty">Loading...</div>}
      {d.kind === "needs-account" && <NeedsAccount />}
      {d.kind === "render" && <Page route={route} />}
    </Shell>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <AuthProvider>
      <App />
    </AuthProvider>
  </StrictMode>,
);
