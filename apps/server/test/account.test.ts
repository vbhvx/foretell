/**
 * Account flow over HTTP + Postgres: signup, verification, login, 2FA, recovery, sessions, API keys, onboarding,
 * simulated billing and usage limits, deactivation and deletion, plus the rules that tie it together.
 * Identity stays outside the event log; billing never touches points.
 */
import type { InjectOptions, LightMyRequestResponse } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { STARTER_GRANT } from "@foretell/core";
import { totpAt } from "../src/account/crypto.js";
import type { Pool } from "../src/db/pool.js";
import { LogStore } from "../src/db/store.js";
import type { App } from "../src/http/app.js";
import { recoverMachine } from "../src/writer.js";
import { ADMIN, Clock, coid, createContract, freshPool, newAccount, startApp } from "./helpers.js";

let pool: Pool;
let app: App;
const clock = new Clock();
const inject = (o: InjectOptions) => app.fastify.inject(o);
const PW = "correct horse battery";

const cookieOf = (r: LightMyRequestResponse): string => {
  const raw = r.headers["set-cookie"];
  const list = Array.isArray(raw) ? raw : raw ? [raw] : [];
  const c = list.find((x) => x.startsWith("ft_session="));
  if (!c) throw new Error(`no session cookie: ${r.statusCode} ${r.body}`);
  return c.split(";")[0]!;
};
const as = (cookie: string) => ({ cookie });

let n = 0;
const uniq = (p = "u") => `${p}${process.pid}x${++n}@example.test`;

async function outbox(to: string) {
  return (await inject({ url: `/v1/dev/outbox?to=${encodeURIComponent(to)}` })).json().emails as Array<{ subject: string; body: string; link: string | null }>;
}
const tokenOf = (link: string) => new URL(link.replace("#", "")).searchParams.get("token")!;

async function signup(email = uniq(), extra: Record<string, unknown> = {}) {
  const r = await inject({ method: "POST", url: "/v1/auth/signup", payload: { email, password: PW, name: "Tess", ...extra } });
  if (r.statusCode !== 201) throw new Error(`signup ${r.statusCode} ${r.body}`);
  return { email, cookie: cookieOf(r), account: r.json().account };
}
async function verified(email = uniq()) {
  const u = await signup(email);
  const mail = (await outbox(email)).find((m) => m.subject.startsWith("Confirm"))!;
  const v = await inject({ method: "POST", url: "/v1/auth/verify-email", payload: { token: tokenOf(mail.link!) } });
  expect(v.statusCode).toBe(200);
  return u;
}
const login = (email: string, password = PW, extra: Record<string, unknown> = {}) => inject({ method: "POST", url: "/v1/auth/login", payload: { email, password, ...extra } });

beforeAll(async () => {
  pool = await freshPool();
  app = await startApp(pool, clock, true, {
    oauth: { github: { clientId: "gh-id", clientSecret: "gh-secret" } },
    fetchImpl: (async (url: string | URL | Request) => {
      const u = String(url);
      const json = (v: unknown) => new Response(JSON.stringify(v), { headers: { "content-type": "application/json" } });
      if (u.includes("login/oauth/access_token")) return json({ access_token: "tok" });
      if (u.endsWith("/user/emails")) return json([{ email: "Octo@Example.test", primary: true, verified: true }]);
      if (u.endsWith("/user")) return json({ id: 4242, login: "octo", name: "Octo Cat" });
      return new Response("nope", { status: 404 });
    }) as typeof fetch,
  });
});
afterAll(async () => {
  await app.close();
  await pool.end();
});

describe("signup, verification and login", () => {
  it("creates an account, logs in at once, links a funded trading user, keeps the email out of the log", async () => {
    const u = await signup("ann@example.test");
    expect(u.account).toMatchObject({ email: "ann@example.test", verified: false, onboarded: false, plan: "free" });
    const me = (await inject({ url: "/v1/me", headers: as(u.cookie) })).json();
    expect(me.portfolio.points.available).toBe(STARTER_GRANT);
    expect(me.user.id).toBe(u.account.userId);
    const log = await pool.query<{ t: string }>("SELECT string_agg(payload::text, ' ') AS t FROM commands");
    expect(log.rows[0]!.t).not.toMatch(/ann@example\.test/);
    expect(log.rows[0]!.t).not.toMatch(/Tess/);
    const sent = await outbox("ann@example.test");
    expect(sent[0]!.subject).toMatch(/Confirm your email/);
  });

  it("refuses a duplicate email and a weak password", async () => {
    const dup = await inject({ method: "POST", url: "/v1/auth/signup", payload: { email: "ANN@example.test", password: PW } });
    expect(dup.statusCode).toBe(409);
    const weak = await inject({ method: "POST", url: "/v1/auth/signup", payload: { email: uniq(), password: "short" } });
    expect(weak.statusCode).toBe(400);
  });

  it("login does not reveal whether an email exists", async () => {
    const wrong = await login("ann@example.test", "not the password");
    const unknown = await login("nobody-here@example.test", PW);
    expect(wrong.statusCode).toBe(401);
    expect(unknown.statusCode).toBe(401);
    expect(wrong.json()).toEqual(unknown.json());
  });

  it("verification link works once and marks the email verified", async () => {
    const u = await signup();
    const mail = (await outbox(u.email))[0]!;
    const t = tokenOf(mail.link!);
    expect((await inject({ method: "POST", url: "/v1/auth/verify-email", payload: { token: t } })).statusCode).toBe(200);
    expect((await inject({ method: "POST", url: "/v1/auth/verify-email", payload: { token: t } })).statusCode).toBe(400);
    expect((await inject({ url: "/v1/account", headers: as(u.cookie) })).json().account.verified).toBe(true);
    const row = await pool.query("SELECT token_hash FROM account_tokens WHERE kind = 'verify'");
    expect(row.rows.map((r) => r.token_hash)).not.toContain(t); // hashed at rest
  });

  it("locks out repeated wrong passwords for one email", async () => {
    const email = uniq();
    await signup(email);
    let last = 0;
    for (let i = 0; i < 12; i++) last = (await login(email, "wrong password")).statusCode;
    expect(last).toBe(429);
    expect((await login(email)).statusCode).toBe(429);
  });

  it("login without a session sends protected account routes to 401", async () => {
    for (const url of ["/v1/account", "/v1/dashboard", "/v1/billing", "/v1/notifications", "/v1/threads"]) expect((await inject({ url })).statusCode).toBe(401);
  });
});

describe("password recovery", () => {
  it("answers the same for unknown and known emails; the link works once and signs out everywhere", async () => {
    const u = await signup();
    const other = await login(u.email);
    const otherCookie = cookieOf(other);
    const a = await inject({ method: "POST", url: "/v1/auth/forgot", payload: { email: "ghost@example.test" } });
    const b = await inject({ method: "POST", url: "/v1/auth/forgot", payload: { email: u.email } });
    expect(a.statusCode).toBe(200);
    expect(a.json()).toEqual(b.json());
    expect(await outbox("ghost@example.test")).toHaveLength(0);
    const mail = (await outbox(u.email)).find((m) => m.subject.startsWith("Reset"))!;
    const token = tokenOf(mail.link!);
    const r = await inject({ method: "POST", url: "/v1/auth/reset", payload: { token, password: "a brand new password" } });
    expect(r.statusCode).toBe(200);
    expect((await inject({ method: "POST", url: "/v1/auth/reset", payload: { token, password: "another password 1" } })).statusCode).toBe(400);
    expect((await inject({ url: "/v1/account", headers: as(u.cookie) })).statusCode).toBe(401);
    expect((await inject({ url: "/v1/account", headers: as(otherCookie) })).statusCode).toBe(401);
    expect((await login(u.email)).statusCode).toBe(401);
    expect((await login(u.email, "a brand new password")).statusCode).toBe(200);
  });
});

describe("two-factor", () => {
  it("authenticator, recovery codes and emailed codes", async () => {
    const u = await verified();
    const setup = (await inject({ method: "POST", url: "/v1/account/2fa/setup", headers: as(u.cookie) })).json();
    expect(setup.uri).toMatch(/^otpauth:\/\/totp\//);
    const bad = await inject({ method: "POST", url: "/v1/account/2fa/enable", headers: as(u.cookie), payload: { code: "000000" } });
    expect(bad.statusCode).toBe(400);
    const now = Date.now();
    const enable = await inject({ method: "POST", url: "/v1/account/2fa/enable", headers: as(u.cookie), payload: { code: totpAt(setup.secret, now) } });
    expect(enable.statusCode).toBe(200);
    const codes = enable.json().recoveryCodes as string[];
    expect(codes).toHaveLength(8);
    const stored = await pool.query("SELECT code_hash FROM recovery_codes");
    expect(stored.rows.map((r) => r.code_hash)).not.toContain(codes[0]);

    // login now needs a second step; it is not part of signup
    const first = await login(u.email);
    expect(first.json()).toMatchObject({ twoFactor: true });
    expect(first.headers["set-cookie"]).toBeUndefined();
    const ch = first.json().challenge as string;
    const wrong = await inject({ method: "POST", url: "/v1/auth/2fa/verify", payload: { challenge: ch, method: "totp", code: "123456" } });
    expect(wrong.statusCode).toBe(401);
    // the setup code's time step is spent, so it cannot be replayed; use the next step
    const next = totpAt(setup.secret, now + 30_000);
    const ok = await inject({ method: "POST", url: "/v1/auth/2fa/verify", payload: { challenge: ch, method: "totp", code: next } });
    expect(ok.statusCode).toBe(200);
    const sess = cookieOf(ok);
    expect((await inject({ url: "/v1/account", headers: as(sess) })).statusCode).toBe(200);
    const replay = await inject({ method: "POST", url: "/v1/auth/2fa/verify", payload: { challenge: ch, method: "totp", code: next } });
    expect(replay.statusCode).toBe(401); // challenge is used up

    // emailed code (verified email)
    const c2 = (await login(u.email)).json().challenge as string;
    expect((await inject({ method: "POST", url: "/v1/auth/2fa/email", payload: { challenge: c2 } })).statusCode).toBe(200);
    const mail = (await outbox(u.email)).find((m) => m.subject.startsWith("Your Foretell code"))!;
    const code = mail.subject.match(/(\d{6})/)![1]!;
    const viaMail = await inject({ method: "POST", url: "/v1/auth/2fa/verify", payload: { challenge: c2, method: "email", code } });
    expect(viaMail.statusCode).toBe(200);

    // recovery code works once
    const c3 = (await login(u.email)).json().challenge as string;
    const rc = await inject({ method: "POST", url: "/v1/auth/2fa/verify", payload: { challenge: c3, method: "recovery", code: codes[0] } });
    expect(rc.statusCode).toBe(200);
    const c4 = (await login(u.email)).json().challenge as string;
    const again = await inject({ method: "POST", url: "/v1/auth/2fa/verify", payload: { challenge: c4, method: "recovery", code: codes[0] } });
    expect(again.statusCode).toBe(401);

    // turning it off needs the password
    expect((await inject({ method: "POST", url: "/v1/account/2fa/disable", headers: as(sess), payload: { password: "wrong password" } })).statusCode).toBe(403);
    expect((await inject({ method: "POST", url: "/v1/account/2fa/disable", headers: as(sess), payload: { password: PW } })).statusCode).toBe(200);
    expect((await login(u.email)).json().account).toBeDefined();
  });

  it("emailed codes need a verified email", async () => {
    const u = await signup();
    const setup = (await inject({ method: "POST", url: "/v1/account/2fa/setup", headers: as(u.cookie) })).json();
    await inject({ method: "POST", url: "/v1/account/2fa/enable", headers: as(u.cookie), payload: { code: totpAt(setup.secret, Date.now()) } });
    const ch = (await login(u.email)).json();
    expect(ch.methods).not.toContain("email");
    const r = await inject({ method: "POST", url: "/v1/auth/2fa/email", payload: { challenge: ch.challenge } });
    expect(r.statusCode).toBe(403);
  });
});

describe("sessions and password change", () => {
  it("lists sessions, revokes one, and a password change signs out the others", async () => {
    const u = await signup();
    const s2 = cookieOf(await login(u.email));
    const list = (await inject({ url: "/v1/account/sessions", headers: as(u.cookie) })).json().sessions as Array<{ id: string; current: boolean }>;
    expect(list).toHaveLength(2);
    const other = list.find((x) => !x.current)!;
    expect((await inject({ method: "DELETE", url: `/v1/account/sessions/${other.id}`, headers: as(u.cookie) })).statusCode).toBe(200);
    expect((await inject({ url: "/v1/account", headers: as(s2) })).statusCode).toBe(401);
    const s3 = cookieOf(await login(u.email));
    const wrong = await inject({ method: "POST", url: "/v1/account/password", headers: as(u.cookie), payload: { current: "nope nope nope", password: "new password 123" } });
    expect(wrong.statusCode).toBe(403);
    const ok = await inject({ method: "POST", url: "/v1/account/password", headers: as(u.cookie), payload: { current: PW, password: "new password 123" } });
    expect(ok.statusCode).toBe(200);
    expect((await inject({ url: "/v1/account", headers: as(s3) })).statusCode).toBe(401);
    expect((await inject({ url: "/v1/account", headers: as(u.cookie) })).statusCode).toBe(200);
  });

  it("logout ends the session", async () => {
    const u = await signup();
    expect((await inject({ method: "POST", url: "/v1/auth/logout", headers: as(u.cookie) })).statusCode).toBe(200);
    expect((await inject({ url: "/v1/account", headers: as(u.cookie) })).statusCode).toBe(401);
  });
});

describe("API keys need a verified email and obey plan limits", () => {
  it("refuses until verified, then works as a Bearer key for the same trading account", async () => {
    const u = await signup();
    const no = await inject({ method: "POST", url: "/v1/account/api-keys", headers: as(u.cookie), payload: { label: "bot" } });
    expect(no.statusCode).toBe(403);
    expect(no.json().error).toBe("EMAIL_NOT_VERIFIED");
    const v = await verified();
    const k = await inject({ method: "POST", url: "/v1/account/api-keys", headers: as(v.cookie), payload: { label: "bot" } });
    expect(k.statusCode).toBe(201);
    const key = k.json().apiKey as string;
    expect(key).toMatch(/^ftsim_/);
    const me = (await inject({ url: "/v1/me", headers: { authorization: `Bearer ${key}` } })).json();
    expect(me.user.id).toBe(v.account.userId);
    const stored = await pool.query("SELECT key_hash FROM account_api_keys");
    expect(stored.rows.map((r) => r.key_hash)).not.toContain(key);
    await inject({ method: "POST", url: "/v1/account/api-keys", headers: as(v.cookie), payload: { label: "second" } });
    const third = await inject({ method: "POST", url: "/v1/account/api-keys", headers: as(v.cookie), payload: { label: "third" } });
    expect(third.statusCode).toBe(429); // Free allows 2
    const id = k.json().id as string;
    expect((await inject({ method: "DELETE", url: `/v1/account/api-keys/${id}`, headers: as(v.cookie) })).statusCode).toBe(200);
    expect((await inject({ url: "/v1/me", headers: { authorization: `Bearer ${key}` } })).statusCode).toBe(401);
  });

  it("an account key cannot manage the account (session only)", async () => {
    const v = await verified();
    const key = (await inject({ method: "POST", url: "/v1/account/api-keys", headers: as(v.cookie), payload: { label: "k" } })).json().apiKey as string;
    expect((await inject({ url: "/v1/account", headers: { authorization: `Bearer ${key}` } })).statusCode).toBe(401);
  });
});

describe("onboarding", () => {
  it("takes three saved steps then finishes; the checklist reflects the account", async () => {
    const v = await verified();
    expect((await inject({ method: "POST", url: "/v1/account/onboarding", headers: as(v.cookie) })).statusCode).toBe(409);
    const s1 = await inject({ method: "POST", url: "/v1/account/onboarding/1", headers: as(v.cookie), payload: { name: "Vera", organization: "Lab", role: "researcher" } });
    expect(s1.json().account).toMatchObject({ name: "Vera", onboardingStep: 2 });
    const s2 = await inject({ method: "POST", url: "/v1/account/onboarding/2", headers: as(v.cookie), payload: { interests: ["weather"], theme: "dark", notifyEmail: { resolution: true, disputes: false, product: false } } });
    expect(s2.statusCode).toBe(200);
    const bad = await inject({ method: "POST", url: "/v1/account/onboarding/3", headers: as(v.cookie), payload: { portfolioName: "", timezone: "UTC", focus: "both" } });
    expect(bad.statusCode).toBe(400);
    await inject({ method: "POST", url: "/v1/account/onboarding/3", headers: as(v.cookie), payload: { portfolioName: "Main", timezone: "UTC", focus: "both" } });
    const fin = await inject({ method: "POST", url: "/v1/account/onboarding", headers: as(v.cookie) });
    expect(fin.json().account.onboarded).toBe(true);
    const d = (await inject({ url: "/v1/dashboard", headers: as(v.cookie) })).json();
    expect(d.stats.availablePoints).toBe(STARTER_GRANT);
    expect(d.checklist.find((c: { id: string }) => c.id === "verify").done).toBe(true);
    expect(d.checklist.find((c: { id: string }) => c.id === "trade").done).toBe(false);
    expect(d.plan.usage.map((x: { metric: string }) => x.metric)).toEqual(["orders", "forecasts", "apiRequests", "apiKeys"]);
    // the display name also updated the trading user (outside the log)
    expect((await inject({ url: "/v1/me", headers: as(v.cookie) })).json().user.name).toBe("Vera");
  });
});

describe("trading with an email account, usage limits and simulated billing", () => {
  let id: string;
  it("trades, forecasts, and the checklist ticks; usage is metered", async () => {
    id = await createContract(app);
    await inject({ method: "POST", url: "/v1/admin/tick", headers: ADMIN });
    const v = await verified();
    const t = await inject({ method: "POST", url: `/v1/contracts/${id}/trade`, headers: as(v.cookie), payload: { outcome: "YES", side: "buy", type: "limit", price: 55, quantity: 3, tif: "IOC", clientOrderId: coid() } });
    expect(t.statusCode).toBe(201);
    expect((await inject({ method: "POST", url: `/v1/contracts/${id}/forecasts`, headers: as(v.cookie), payload: { probability: 70 } })).statusCode).toBe(201);
    const d = (await inject({ url: "/v1/dashboard", headers: as(v.cookie) })).json();
    expect(d.checklist.find((c: { id: string }) => c.id === "trade").done).toBe(true);
    expect(d.checklist.find((c: { id: string }) => c.id === "forecast").done).toBe(true);
    expect(d.plan.usage.find((x: { metric: string }) => x.metric === "orders").used).toBe(1);
    const mine = (await inject({ url: "/v1/me/forecasts", headers: as(v.cookie) })).json().forecasts;
    expect(mine).toHaveLength(1);
  });

  it("enforces the monthly forecast limit and lifts it on upgrade; billing never touches points", async () => {
    const v = await verified();
    const before = (await inject({ url: "/v1/me", headers: as(v.cookie) })).json().portfolio.points;
    await pool.query("INSERT INTO usage_counters (account_id, period, metric, n) VALUES ($1, to_char(now() at time zone 'utc', 'YYYY-MM'), 'forecasts', 50)", [v.account.id]);
    const blocked = await inject({ method: "POST", url: `/v1/contracts/${id}/forecasts`, headers: as(v.cookie), payload: { probability: 60 } });
    expect(blocked.statusCode).toBe(429);
    expect(blocked.json().error).toBe("USAGE_LIMIT");

    const noCard = await inject({ method: "POST", url: "/v1/billing/plan", headers: as(v.cookie), payload: { plan: "analyst" } });
    expect(noCard.statusCode).toBe(409);
    const real = await inject({ method: "POST", url: "/v1/billing/cards", headers: as(v.cookie), payload: { number: "4111 1111 1111 1111", expMonth: 12, expYear: 2031 } });
    expect(real.statusCode).toBe(400);
    expect(real.json().error).toBe("SIMULATED_ONLY");
    const card = await inject({ method: "POST", url: "/v1/billing/cards", headers: as(v.cookie), payload: { number: "4242 4242 4242 4242", expMonth: 12, expYear: 2031 } });
    expect(card.json().cards[0]).toMatchObject({ brand: "Visa", last4: "4242" });
    expect(JSON.stringify((await pool.query("SELECT * FROM sim_cards")).rows)).not.toMatch(/4242424242424242/);
    const up = await inject({ method: "POST", url: "/v1/billing/plan", headers: as(v.cookie), payload: { plan: "analyst" } });
    expect(up.statusCode).toBe(200);
    expect(up.json()).toMatchObject({ plan: "analyst", simulated: true });
    expect(up.json().invoices[0]).toMatchObject({ plan: "analyst", amountCents: 900 });
    expect((await inject({ method: "POST", url: `/v1/contracts/${id}/forecasts`, headers: as(v.cookie), payload: { probability: 60 } })).statusCode).toBe(201);

    const after = (await inject({ url: "/v1/me", headers: as(v.cookie) })).json().portfolio.points;
    expect(after).toEqual(before);
    const inv = (await inject({ url: "/v1/admin/invariants" })).json();
    expect(inv.ok).toBe(true);
  });

  it("cancels at period end, resumes, and drops to Free once the period lapses", async () => {
    const v = await verified();
    await inject({ method: "POST", url: "/v1/billing/cards", headers: as(v.cookie), payload: { number: "5555555555554444", expMonth: 1, expYear: 2032 } });
    await inject({ method: "POST", url: "/v1/billing/plan", headers: as(v.cookie), payload: { plan: "desk" } });
    expect((await inject({ method: "POST", url: "/v1/billing/cancel", headers: as(v.cookie) })).json().cancelAtPeriodEnd).toBe(true);
    expect((await inject({ method: "POST", url: "/v1/billing/resume", headers: as(v.cookie) })).json().cancelAtPeriodEnd).toBe(false);
    await inject({ method: "POST", url: "/v1/billing/cancel", headers: as(v.cookie) });
    await pool.query("UPDATE accounts SET period_end = now() - interval '1 minute' WHERE id = $1", [v.account.id]);
    const b = (await inject({ url: "/v1/billing", headers: as(v.cookie) })).json();
    expect(b).toMatchObject({ plan: "free", cancelAtPeriodEnd: false });
  });

  it("notifies on account events and market results, and marks them read", async () => {
    const v = await signup();
    const list = (await inject({ url: "/v1/notifications", headers: as(v.cookie) })).json();
    expect(list.unread).toBeGreaterThan(0);
    expect(list.notifications[0].title).toMatch(/Welcome/);
    await inject({ method: "POST", url: "/v1/notifications/read-all", headers: as(v.cookie) });
    expect((await inject({ url: "/v1/notifications", headers: as(v.cookie) })).json().unread).toBe(0);
  });
});

describe("support threads and help", () => {
  it("opens, replies, closes and reopens a thread; staff reply notifies", async () => {
    const v = await signup();
    const t = await inject({ method: "POST", url: "/v1/threads", headers: as(v.cookie), payload: { subject: "Question about void", body: "Why was my contract voided?" } });
    expect(t.statusCode).toBe(201);
    const tid = t.json().id;
    await inject({ method: "POST", url: `/v1/threads/${tid}/reply`, headers: as(v.cookie), payload: { body: "More detail" } });
    expect((await inject({ method: "POST", url: `/v1/admin/threads/${tid}/reply`, payload: { body: "x" } })).statusCode).toBe(403);
    expect((await inject({ method: "POST", url: `/v1/admin/threads/${tid}/reply`, headers: ADMIN, payload: { body: "The source was down." } })).statusCode).toBe(200);
    expect((await inject({ method: "POST", url: `/v1/threads/${tid}/close`, headers: as(v.cookie) })).json().status).toBe("closed");
    expect((await inject({ method: "POST", url: `/v1/threads/${tid}/reply`, headers: as(v.cookie), payload: { body: "late" } })).statusCode).toBe(409);
    expect((await inject({ method: "POST", url: `/v1/threads/${tid}/reopen`, headers: as(v.cookie) })).json().status).toBe("open");
    const msgs = (await inject({ url: `/v1/threads/${tid}`, headers: as(v.cookie) })).json().messages;
    expect(msgs.map((m: { author: string }) => m.author)).toEqual(["user", "user", "support"]);
    // another account cannot read it
    const other = await signup();
    expect((await inject({ url: `/v1/threads/${tid}`, headers: as(other.cookie) })).statusCode).toBe(404);
  });

  it("searches help articles without signing in", async () => {
    const all = (await inject({ url: "/v1/help" })).json().articles;
    const hit = (await inject({ url: "/v1/help?q=dispute" })).json().articles;
    expect(hit.length).toBeGreaterThan(0);
    expect(hit.length).toBeLessThan(all.length);
  });
});

describe("same-origin check", () => {
  it("refuses a cross-site POST that rides on the session cookie, accepts the same origin", async () => {
    const v = await signup();
    const evil = await inject({ method: "POST", url: "/v1/billing/cancel", headers: { ...as(v.cookie), origin: "https://evil.example" } });
    expect(evil.statusCode).toBe(403);
    expect(evil.json().error).toBe("BAD_ORIGIN");
    const loginCsrf = await inject({ method: "POST", url: "/v1/auth/login", headers: { origin: "https://evil.example" }, payload: { email: v.email, password: PW } });
    expect(loginCsrf.statusCode).toBe(403);
    const same = await inject({ method: "POST", url: "/v1/auth/logout", headers: { ...as(v.cookie), origin: "http://localhost:8686", host: "localhost:8686" } });
    expect(same.statusCode).toBe(200);
  });
  it("session cookie is HttpOnly and SameSite=Lax", async () => {
    const r = await inject({ method: "POST", url: "/v1/auth/signup", payload: { email: uniq(), password: PW } });
    const c = String(([] as string[]).concat(r.headers["set-cookie"] as string)[0]);
    expect(c).toMatch(/HttpOnly/);
    expect(c).toMatch(/SameSite=Lax/);
  });
});

describe("OAuth only when configured", () => {
  it("lists only configured providers; unconfigured ones 404", async () => {
    expect((await inject({ url: "/v1/auth/session" })).json().oauth).toEqual(["github"]);
    expect((await inject({ url: "/v1/auth/oauth/google/start" })).statusCode).toBe(404);
  });
  it("github: state check, then a verified account is created and signed in", async () => {
    const start = await inject({ url: "/v1/auth/oauth/github/start" });
    expect(start.statusCode).toBe(302);
    const loc = new URL(String(start.headers.location));
    const state = loc.searchParams.get("state")!;
    const oauthCookie = String(([] as string[]).concat(start.headers["set-cookie"] as string).find((c) => c.startsWith("ft_oauth="))).split(";")[0]!;
    const bad = await inject({ url: "/v1/auth/oauth/github/callback?code=abc&state=wrong", headers: { cookie: oauthCookie } });
    expect(bad.headers.location).toMatch(/oauth_state/);
    const ok = await inject({ url: `/v1/auth/oauth/github/callback?code=abc&state=${state}`, headers: { cookie: oauthCookie } });
    expect(ok.statusCode).toBe(302);
    expect(ok.headers.location).toBe("/app#/dashboard");
    const acct = (await inject({ url: "/v1/account", headers: as(cookieOf(ok)) })).json().account;
    expect(acct).toMatchObject({ email: "octo@example.test", verified: true, name: "Octo Cat", hasPassword: false });
  });
});

describe("deactivation and deletion", () => {
  it("deactivate needs the password, stops keys and sessions, and login offers reactivation", async () => {
    const v = await verified();
    const key = (await inject({ method: "POST", url: "/v1/account/api-keys", headers: as(v.cookie), payload: { label: "k" } })).json().apiKey as string;
    expect((await inject({ method: "POST", url: "/v1/account/deactivate", headers: as(v.cookie), payload: { password: "wrong password" } })).statusCode).toBe(403);
    expect((await inject({ url: "/v1/account", headers: as(v.cookie) })).statusCode).toBe(200);
    expect((await inject({ method: "POST", url: "/v1/account/deactivate", headers: as(v.cookie), payload: { password: PW } })).statusCode).toBe(200);
    expect((await inject({ url: "/v1/account", headers: as(v.cookie) })).statusCode).toBe(401);
    expect((await inject({ url: "/v1/me", headers: { authorization: `Bearer ${key}` } })).statusCode).toBe(401);
    const l = await login(v.email);
    expect(l.statusCode).toBe(403);
    expect(l.json().error).toBe("ACCOUNT_DEACTIVATED");
    expect((await login(v.email, "wrong password", { reactivate: true })).statusCode).toBe(401);
    const back = await login(v.email, PW, { reactivate: true });
    expect(back.statusCode).toBe(200);
    expect((await inject({ url: "/v1/me", headers: { authorization: `Bearer ${key}` } })).statusCode).toBe(200); // data was kept
  });

  it("delete needs the password, removes the account, keeps the ledger intact and frees the email", async () => {
    const v = await verified();
    const key = (await inject({ method: "POST", url: "/v1/account/api-keys", headers: as(v.cookie), payload: { label: "k" } })).json().apiKey as string;
    expect((await inject({ method: "DELETE", url: "/v1/me", headers: as(v.cookie) })).statusCode).toBe(403); // not a back door around the password
    expect((await inject({ method: "POST", url: "/v1/account/delete", headers: as(v.cookie), payload: { password: "wrong password" } })).statusCode).toBe(403);
    const del = await inject({ method: "POST", url: "/v1/account/delete", headers: as(v.cookie), payload: { password: PW } });
    expect(del.statusCode).toBe(200);
    expect((await inject({ url: "/v1/account", headers: as(v.cookie) })).statusCode).toBe(401);
    expect((await inject({ url: "/v1/me", headers: { authorization: `Bearer ${key}` } })).statusCode).toBe(401);
    expect((await login(v.email)).statusCode).toBe(401);
    const row = await pool.query("SELECT name, deleted_at FROM users WHERE id = $1", [v.account.userId]);
    expect(row.rows[0]).toMatchObject({ name: null });
    expect(row.rows[0].deleted_at).not.toBeNull();
    expect((await pool.query("SELECT 1 FROM accounts WHERE id = $1", [v.account.id])).rows).toHaveLength(0);
    expect((await inject({ url: "/v1/admin/invariants" })).json().ok).toBe(true);
    await signup(v.email); // the address can be used again
  });
});

describe("demo key accounts and the event log are untouched", () => {
  it("demo accounts still work alongside email accounts", async () => {
    const demo = await newAccount(app, "Demo");
    const me = (await inject({ url: "/v1/me", headers: demo.auth })).json();
    expect(me.portfolio.points.available).toBe(STARTER_GRANT);
    expect((await inject({ method: "DELETE", url: "/v1/me", headers: demo.auth })).statusCode).toBe(200); // demo deletion unchanged
    expect((await inject({ url: "/v1/account", headers: demo.auth })).statusCode).toBe(401); // demo keys have no email account
  });

  it("replaying the log rebuilds the same state with accounts present", async () => {
    await signup();
    await app.writer.atCommitted(() => undefined);
    const live = app.writer.machine;
    const { m } = await recoverMachine(new LogStore(pool));
    expect(m.seq).toBe(live.seq);
    expect(m.ex.stateHash()).toBe(live.ex.stateHash());
    const types = await pool.query<{ type: string }>("SELECT DISTINCT type FROM commands");
    expect(types.rows.map((r) => r.type).sort()).toEqual(expect.not.arrayContaining(["Signup", "Login", "ChangePlan"]));
  });
});
