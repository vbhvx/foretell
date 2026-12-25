/** Route guard rules, kept free of React and the DOM so the server test suite can check them. */
export type Who = { status: "loading" } | { status: "anon" } | { status: "demo" } | { status: "account"; onboarded: boolean };

/** Readable by anyone, signed in or not. */
export const PUBLIC = new Set(["explore", "pricing", "about", "contact", "docs", "markets", "agora", "c", "scoreboard", "help", "reset", "verify"]);
/** Only for people who are not signed in. */
export const GUEST = new Set(["login", "signup", "forgot", "2fa"]);
/** Any signed-in user (email account or demo key). */
export const APP_ANY = new Set(["dashboard", "portfolio", "forecasts", "disputes"]);
/** Email accounts only. */
export const ACCOUNT_ONLY = new Set(["onboarding", "notifications", "messages", "profile", "settings", "billing", "security"]);

export type Decision = { kind: "loading" } | { kind: "render" } | { kind: "needs-account" } | { kind: "redirect"; to: string };

export function decide(path: string, who: Who): Decision {
  if (who.status === "loading") return { kind: "loading" };
  const first = path.split("/").filter(Boolean)[0] ?? "";
  const signedIn = who.status !== "anon";
  const home = who.status === "account" && !who.onboarded ? "/onboarding" : "/dashboard";
  if (first === "") return { kind: "redirect", to: signedIn ? home : "/explore" };
  const known = PUBLIC.has(first) || GUEST.has(first) || APP_ANY.has(first) || ACCOUNT_ONLY.has(first);
  if (!known) return { kind: "redirect", to: signedIn ? home : "/login" };
  if (who.status === "account" && !who.onboarded && first !== "onboarding" && first !== "verify") return { kind: "redirect", to: "/onboarding" };
  if (who.status === "account" && who.onboarded && first === "onboarding") return { kind: "redirect", to: "/dashboard" };
  if (signedIn && GUEST.has(first)) return { kind: "redirect", to: home };
  if (!signedIn && (APP_ANY.has(first) || ACCOUNT_ONLY.has(first))) return { kind: "redirect", to: `/login?next=${encodeURIComponent(path)}` };
  if (who.status === "demo" && ACCOUNT_ONLY.has(first)) return { kind: "needs-account" };
  return { kind: "render" };
}
