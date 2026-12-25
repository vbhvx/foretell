/** The route rules that tie the flow together (the web app's guard is a pure function). */
import { describe, expect, it } from "vitest";
import { decide, type Who } from "../../web/src/guard.js";

const anon: Who = { status: "anon" };
const demo: Who = { status: "demo" };
const fresh: Who = { status: "account", onboarded: false };
const ready: Who = { status: "account", onboarded: true };
const to = (path: string, who: Who) => decide(path, who);

describe("route guard rules", () => {
  it("logged-out user opening a protected page goes to login and comes back", () => {
    expect(to("/billing", anon)).toEqual({ kind: "redirect", to: "/login?next=%2Fbilling" });
    expect(to("/portfolio", anon)).toEqual({ kind: "redirect", to: "/login?next=%2Fportfolio" });
  });
  it("unfinished onboarding redirects every page to onboarding", () => {
    for (const p of ["/dashboard", "/markets", "/billing", "/c/C1", "/pricing"]) expect(to(p, fresh)).toEqual({ kind: "redirect", to: "/onboarding" });
    expect(to("/onboarding", fresh)).toEqual({ kind: "render" });
    expect(to("/verify", fresh)).toEqual({ kind: "render" }); // the emailed link must work
  });
  it("finished onboarding leaves the onboarding page", () => {
    expect(to("/onboarding", ready)).toEqual({ kind: "redirect", to: "/dashboard" });
  });
  it("logged-in user opening login or signup goes to the dashboard (or onboarding)", () => {
    expect(to("/login", ready)).toEqual({ kind: "redirect", to: "/dashboard" });
    expect(to("/signup", demo)).toEqual({ kind: "redirect", to: "/dashboard" });
    expect(to("/signup", fresh)).toEqual({ kind: "redirect", to: "/onboarding" });
  });
  it("unknown addresses go to the dashboard when logged in and to login when logged out", () => {
    expect(to("/nope/nothing", ready)).toEqual({ kind: "redirect", to: "/dashboard" });
    expect(to("/nope", anon)).toEqual({ kind: "redirect", to: "/login" });
  });
  it("the root goes to the dashboard or Explore", () => {
    expect(to("/", ready)).toEqual({ kind: "redirect", to: "/dashboard" });
    expect(to("/", anon)).toEqual({ kind: "redirect", to: "/explore" });
  });
  it("public pages stay open to everyone; demo accounts cannot open account-only pages", () => {
    for (const p of ["/explore", "/pricing", "/about", "/contact", "/docs", "/markets", "/c/C1", "/scoreboard", "/agora", "/help"]) expect(to(p, anon)).toEqual({ kind: "render" });
    expect(to("/security", demo)).toEqual({ kind: "needs-account" });
    expect(to("/portfolio", demo)).toEqual({ kind: "render" });
  });
  it("waits while the session is loading", () => {
    expect(to("/dashboard", { status: "loading" })).toEqual({ kind: "loading" });
  });
});
