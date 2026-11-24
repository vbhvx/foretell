import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from "react";
import { api, session } from "./api";

export interface Account {
  id: string;
  email: string;
  name: string;
  userId: string;
  verified: boolean;
  onboarded: boolean;
  onboardingStep: number;
  profile: Record<string, any>;
  prefs: Record<string, any>;
  plan: "free" | "analyst" | "desk";
  createdAt: string;
  twoFactor: { totp: boolean; emailCode: boolean };
  hasPassword: boolean;
}

export type AuthState = { status: "loading" } | { status: "anon" } | { status: "demo"; name: string } | { status: "account"; account: Account };

interface Ctx {
  state: AuthState;
  oauth: string[];
  setAccount: (a: Account) => void;
  refresh: () => Promise<void>;
  logout: () => Promise<void>;
  demoStart: (name: string) => Promise<void>;
}

const AuthCtx = createContext<Ctx>(null as unknown as Ctx);
export const useAuth = () => useContext(AuthCtx);

function applyTheme(t: unknown) {
  const el = document.documentElement;
  if (t === "light" || t === "dark") el.setAttribute("data-theme", t);
  else el.removeAttribute("data-theme");
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<AuthState>({ status: "loading" });
  const [oauth, setOauth] = useState<string[]>([]);

  const refresh = useCallback(async () => {
    if (session.key()) {
      session.setAccount(false);
      setState({ status: "demo", name: session.name() ?? "Demo" });
      return;
    }
    try {
      const r = await api<{ account: Account | null; oauth: string[] }>("/v1/auth/session");
      setOauth(r.oauth);
      session.setAccount(!!r.account);
      applyTheme(r.account?.prefs.theme);
      setState(r.account ? { status: "account", account: r.account } : { status: "anon" });
    } catch {
      session.setAccount(false);
      setState({ status: "anon" });
    }
  }, []);
  useEffect(() => {
    void refresh();
  }, [refresh]);

  const value: Ctx = {
    state,
    oauth,
    setAccount: (a) => {
      session.clear(); // an email login replaces any demo key on this device
      session.setAccount(true);
      applyTheme(a.prefs.theme);
      setState({ status: "account", account: a });
    },
    refresh,
    logout: async () => {
      if (state.status === "account") await api("/v1/auth/logout", { method: "POST" }).catch(() => undefined);
      session.clear();
      session.setAccount(false);
      applyTheme(undefined);
      setState({ status: "anon" });
      location.hash = "#/login";
    },
    demoStart: async (name) => {
      const r = await api<{ apiKey: string; name: string }>("/v1/accounts", { method: "POST", body: { name: name.trim() || "Forecaster" } });
      session.set(r.apiKey, r.name);
      setState({ status: "demo", name: r.name });
      location.hash = "#/dashboard";
    },
  };
  return <AuthCtx.Provider value={value}>{children}</AuthCtx.Provider>;
}
