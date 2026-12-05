import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import "./app.css";
import { api, session } from "./api";
import { Agora } from "./pages/Agora";
import { ContractPage } from "./pages/ContractPage";
import { Docs } from "./pages/Docs";
import { Markets } from "./pages/Markets";
import { Portfolio } from "./pages/Portfolio";
import { Scoreboard } from "./pages/Scoreboard";

function useHash(): string {
  const [h, setH] = useState(location.hash.slice(1) || "/");
  useEffect(() => {
    const on = () => setH(location.hash.slice(1) || "/");
    addEventListener("hashchange", on);
    return () => removeEventListener("hashchange", on);
  }, []);
  return h;
}

function Account({ onChange }: { onChange: () => void }) {
  const [name, setName] = useState("");
  const [open, setOpen] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const me = session.name();
  if (me)
    return (
      <div className="who">
        <span className="muted">Signed in as</span> <b>{me}</b>
        <a href="#/portfolio" className="btn">
          Portfolio
        </a>
      </div>
    );
  if (!open)
    return (
      <button className="btn primary" onClick={() => setOpen(true)}>
        Start a demo account
      </button>
    );
  return (
    <form
      className="who"
      onSubmit={async (e) => {
        e.preventDefault();
        try {
          const r = await api<{ apiKey: string; name: string }>("/v1/accounts", { method: "POST", body: { name: name.trim() || "Forecaster" } });
          session.set(r.apiKey, r.name);
          setOpen(false);
          onChange();
        } catch (x) {
          setErr((x as Error).message);
        }
      }}
    >
      <input aria-label="Display name" placeholder="Display name" value={name} maxLength={40} onChange={(e) => setName(e.target.value)} style={{ width: 160 }} autoFocus />
      <button className="btn primary">Get 1,000 points</button>
      {err && <span className="small" style={{ color: "var(--bad)" }}>{err}</span>}
    </form>
  );
}

function App() {
  const route = useHash();
  const [, bump] = useState(0);
  const parts = route.split("/").filter(Boolean);
  const nav = [
    ["/", "Markets"],
    ["/agora", "Agora"],
    ["/portfolio", "Portfolio"],
    ["/scoreboard", "Scoreboard"],
    ["/docs", "How it works"],
  ];
  let page: JSX.Element;
  if (parts[0] === "c" && parts[1]) page = <ContractPage id={parts[1]} />;
  else if (parts[0] === "agora") page = <Agora domain={parts[1]} />;
  else if (parts[0] === "portfolio") page = <Portfolio onSignOut={() => bump((x) => x + 1)} />;
  else if (parts[0] === "scoreboard") page = <Scoreboard />;
  else if (parts[0] === "docs") page = <Docs />;
  else page = <Markets />;
  const active = "/" + (parts[0] === "c" ? "" : (parts[0] ?? ""));
  return (
    <>
      <div className="banner">Simulation. Points have no cash value and can't be bought, sold or withdrawn.</div>
      <header className="top">
        <a className="logo" href="/" aria-label="Foretell home">
          <img src="/favicon.svg" width={22} height={22} alt="" />
          Foretell
        </a>
        <nav aria-label="Main">
          {nav.map(([href, label]) => (
            <a key={href} href={`#${href}`} className={active === href ? "on" : ""}>
              {label}
            </a>
          ))}
        </nav>
        <span className="spacer" />
        <Account onChange={() => bump((x) => x + 1)} />
      </header>
      <main>{page}</main>
      <footer className="foot">
        Foretell is a portfolio simulation built on the Counterpoint exchange engine. Resolution data: USGS earthquake catalogue (public domain) and offline
        synthetic catalogues for earthquakes, weather and river levels. Not a betting product. <a href="/">About</a>
      </footer>
    </>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
