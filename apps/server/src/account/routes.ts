/**
 * Account flow: email accounts, sessions, verification, 2FA, recovery, onboarding, security, simulated billing,
 * notifications, support threads and the account lifecycle.
 *
 * Boundaries (owner decision):
 *   - Identity data lives in its own tables and is NEVER written to the command log. The only thing an account
 *     adds to the log is the same `RegisterUser` / `DeleteUser` command a demo account already uses.
 *   - An account points at its trading user by reference (accounts.user_id).
 *   - Billing is simulated. Nothing here submits a points, order or settlement command.
 *   - Demo API-key accounts (`ftsim_` keys from POST /v1/accounts) keep working unchanged.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type pg from "pg";
import { portfolio, STARTER_GRANT, type FCommand, type FResult, type Foretell } from "@foretell/core";
import { z } from "zod";
import { hashKey, newApiKey, newUserId, type KeyRing, type Principal } from "../auth.js";
import type { Extra } from "../db/store.js";
import { generateTotpSecret, hashPassword, MemoryLimiter, newId, newRecoveryCodes, newToken, normalizeRecovery, sha256, sixDigits, totpUri, verifyPassword, verifyTotp } from "./crypto.js";
import { sendMail, resetPasswordMail, verifyEmailMail, otpMail } from "./mail.js";
import { HELP_ARTICLES, isPlanKey, METRIC_LABEL, period, PLAN_ORDER, PLANS, withinLimit, type Metric, type PlanKey } from "./plans.js";

export interface OAuthProviderConfig {
  clientId: string;
  clientSecret: string;
}

export interface AccountOptions {
  authPerMinute?: number;
  /** Public origin of the app (used in emailed links and OAuth redirects). */
  appUrl?: string;
  oauth?: { google?: OAuthProviderConfig; github?: OAuthProviderConfig };
  fetchImpl?: typeof fetch;
  /** Set the Secure flag on cookies (also on when x-forwarded-proto is https). */
  secureCookies?: boolean;
  /** Expose GET /v1/dev/outbox. Off unless NODE_ENV is development or test, or MAIL_DEV_OUTBOX=1. */
  devOutbox?: boolean;
}

export interface AccountCtx {
  app: FastifyInstance;
  pool: pg.Pool;
  keys: KeyRing;
  m: () => Foretell;
  submit: (cmd: FCommand, extra?: Extra) => Promise<FResult>;
  fail: (reply: FastifyReply, status: number, code: string, detail?: string) => FastifyReply;
  parse: <T>(schema: z.ZodType<T>, v: unknown, reply: FastifyReply) => T | null;
  admin: (req: FastifyRequest, reply: FastifyReply) => boolean;
  plain: (v: unknown) => unknown;
  accountsPerHourPerIp: number;
  opts: AccountOptions;
}

export const COOKIE = "ft_session";
const SESSION_MS = 30 * 24 * 3600_000;
const DAY = 24 * 3600_000;

interface AccountRow {
  id: string;
  email: string;
  password_hash: string | null;
  user_id: string;
  name: string;
  verified_at: Date | null;
  onboarding_step: number;
  onboarded_at: Date | null;
  profile: Record<string, unknown>;
  prefs: Record<string, unknown>;
  plan: PlanKey;
  period_start: Date;
  period_end: Date;
  cancel_at_period_end: boolean;
  totp_secret: string | null;
  totp_enabled: boolean;
  totp_last_step: string | null;
  deactivated_at: Date | null;
  created_at: Date;
}

export type Gate = { status: number; code: string; detail: string };

const Email = z.string().trim().toLowerCase().email().max(200);
const Password = z.string().min(8, "at least 8 characters").max(200);

export function registerAccountRoutes(ctx: AccountCtx) {
  const { app, pool, keys, fail, parse } = ctx;
  const o = ctx.opts;
  const authMax = o.authPerMinute ?? 30;
  const limiter = new MemoryLimiter();
  const fetchImpl = o.fetchImpl ?? fetch;
  const appUrl = (o.appUrl ?? process.env.APP_URL ?? "http://localhost:8686").replace(/\/$/, "");
  const secureEnv = o.secureCookies ?? process.env.COOKIE_SECURE === "1";
  const devOutbox = o.devOutbox ?? (["development", "test"].includes(process.env.NODE_ENV ?? "") || process.env.MAIL_DEV_OUTBOX === "1");
  const mailOpts = { appUrl, devOutbox, pool };
  const authRoute = { config: { rateLimit: { max: authMax, timeWindow: "1 minute" } } };
  const q = <T extends pg.QueryResultRow = any>(sql: string, params: unknown[] = []) => pool.query<T>(sql, params);
  const wall = () => Date.now();

  // ------------------------------------------------------------------ helpers

  const ipOf = (req: FastifyRequest) => req.ip;
  const cookieOf = (req: FastifyRequest, name: string): string | null => {
    const h = req.headers.cookie;
    if (!h) return null;
    for (const part of h.split(";")) {
      const i = part.indexOf("=");
      if (i > 0 && part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
    }
    return null;
  };
  const setCookie = (req: FastifyRequest, reply: FastifyReply, name: string, value: string, maxAgeSec: number) => {
    const secure = secureEnv || req.headers["x-forwarded-proto"] === "https";
    const c = `${name}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}${secure ? "; Secure" : ""}`;
    const prev = reply.getHeader("set-cookie");
    reply.header("set-cookie", prev ? [...(Array.isArray(prev) ? prev : [String(prev)]), c] : c);
  };
  const clearCookie = (req: FastifyRequest, reply: FastifyReply, name: string) => setCookie(req, reply, name, "", 0);

  const activity = (accountId: string, kind: string, detail = "") => q("INSERT INTO account_activity (account_id, kind, detail) VALUES ($1,$2,$3)", [accountId, kind, detail]);
  const notify = (accountId: string, kind: string, title: string, body = "", link: string | null = null, dedupe: string | null = null) =>
    q("INSERT INTO account_notifications (account_id, kind, title, body, link, dedupe_key) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING", [accountId, kind, title, body, link, dedupe]);

  async function accountById(id: string): Promise<AccountRow | null> {
    const r = await q<AccountRow>("SELECT * FROM accounts WHERE id = $1", [id]);
    const a = r.rows[0] ?? null;
    return a ? settlePeriod(a) : null;
  }
  async function accountByEmail(email: string): Promise<AccountRow | null> {
    const r = await q<AccountRow>("SELECT * FROM accounts WHERE lower(email) = lower($1)", [email]);
    return r.rows[0] ?? null;
  }

  /** Simulated renewal: when the period ends, either drop to Free (cancelled) or roll the period and add a simulated invoice. */
  async function settlePeriod(a: AccountRow): Promise<AccountRow> {
    if (a.period_end.getTime() > wall()) return a;
    if (a.plan === "free") {
      const r = await q<AccountRow>("UPDATE accounts SET period_start = now(), period_end = now() + interval '30 days' WHERE id = $1 RETURNING *", [a.id]);
      return r.rows[0]!;
    }
    if (a.cancel_at_period_end) {
      const r = await q<AccountRow>("UPDATE accounts SET plan = 'free', cancel_at_period_end = false, period_start = now(), period_end = now() + interval '30 days' WHERE id = $1 RETURNING *", [a.id]);
      await activity(a.id, "billing", "Subscription ended; moved to Free");
      return r.rows[0]!;
    }
    const r = await q<AccountRow>("UPDATE accounts SET period_start = now(), period_end = now() + interval '30 days' WHERE id = $1 RETURNING *", [a.id]);
    await invoice(a.id, a.plan, `${PLANS[a.plan].name} renewal (simulated)`);
    return r.rows[0]!;
  }
  const invoice = (accountId: string, plan: PlanKey, description: string) =>
    q("INSERT INTO sim_invoices (id, account_id, plan, amount_cents, description) VALUES ($1,$2,$3,$4,$5)", [newId("inv"), accountId, plan, PLANS[plan].priceCents, description]);

  const publicAccount = (a: AccountRow) => ({
    id: a.id,
    email: a.email,
    name: a.name,
    userId: a.user_id,
    verified: !!a.verified_at,
    onboarded: !!a.onboarded_at,
    onboardingStep: a.onboarding_step,
    profile: a.profile,
    prefs: a.prefs,
    plan: a.plan,
    createdAt: a.created_at,
    twoFactor: { totp: a.totp_enabled, emailCode: !!a.verified_at },
    hasPassword: !!a.password_hash,
  });

  async function startSession(req: FastifyRequest, reply: FastifyReply, accountId: string) {
    const token = newToken();
    await q("INSERT INTO account_sessions (id, account_id, token_hash, user_agent, ip, expires_at) VALUES ($1,$2,$3,$4,$5,$6)", [
      newId("ses"),
      accountId,
      sha256(token),
      String(req.headers["user-agent"] ?? "").slice(0, 200),
      ipOf(req),
      new Date(wall() + SESSION_MS),
    ]);
    setCookie(req, reply, COOKIE, token, SESSION_MS / 1000);
  }

  /** Session cookie -> live account (not deactivated). Refreshes last_seen at most once a minute. */
  async function sessionAccount(req: FastifyRequest): Promise<{ a: AccountRow; sessionId: string } | null> {
    const t = cookieOf(req, COOKIE);
    if (!t) return null;
    const r = await q<{ sid: string; last_seen: Date } & { account_id: string }>(
      "SELECT id AS sid, last_seen, account_id FROM account_sessions WHERE token_hash = $1 AND expires_at > now()",
      [sha256(t)],
    );
    const s = r.rows[0];
    if (!s) return null;
    const a = await accountById(s.account_id);
    if (!a || a.deactivated_at) return null;
    if (wall() - s.last_seen.getTime() > 60_000) await q("UPDATE account_sessions SET last_seen = now() WHERE id = $1", [s.sid]);
    return { a, sessionId: s.sid };
  }

  async function requireAccount(req: FastifyRequest, reply: FastifyReply): Promise<{ a: AccountRow; sessionId: string } | null> {
    const s = await sessionAccount(req);
    if (!s) void fail(reply, 401, "UNAUTHORIZED", "sign in required");
    return s;
  }

  async function confirmPassword(a: AccountRow, password: unknown, reply: FastifyReply): Promise<boolean> {
    const wait = limiter.hit(`pw:${a.id}`, 10, 15 * 60_000);
    if (wait) {
      void fail(reply, 429, "TOO_MANY_ATTEMPTS", `try again in ${wait}s`);
      return false;
    }
    if (typeof password !== "string" || !a.password_hash || !(await verifyPassword(password, a.password_hash))) {
      void fail(reply, 403, "PASSWORD_REQUIRED", "confirm with your current password");
      return false;
    }
    return true;
  }

  // ------------------------------------------------------------------ same-origin check for state-changing calls

  app.addHook("onRequest", async (req, reply) => {
    if (req.method === "GET" || req.method === "HEAD" || req.method === "OPTIONS") return;
    if (req.headers.authorization?.startsWith("Bearer ") || req.headers["x-admin-token"]) return; // not ambient credentials
    const origin = req.headers.origin;
    if (typeof origin === "string" && origin !== "null") {
      let host = "";
      try {
        host = new URL(origin).host;
      } catch {
        /* falls through to refusal */
      }
      const own = [req.headers.host, req.headers["x-forwarded-host"], appUrl ? new URL(appUrl).host : ""].filter(Boolean);
      if (!own.includes(host)) return fail(reply, 403, "BAD_ORIGIN", "cross-site request refused");
    } else if (origin === "null" || req.headers["sec-fetch-site"] === "cross-site") {
      return fail(reply, 403, "BAD_ORIGIN", "cross-site request refused");
    }
  });

  // ------------------------------------------------------------------ principal resolution (called by app.ts)

  async function resolve(req: FastifyRequest): Promise<{ p: Principal } | { gate: Gate } | null> {
    const h = req.headers.authorization;
    if (h?.startsWith("Bearer ")) {
      const key = h.slice(7);
      if (!key.startsWith("ftsim_") || key.length > 100) return null;
      const r = await q<{ id: string; account_id: string; user_id: string; name: string }>(
        `SELECT k.id, k.account_id, a.user_id, a.name FROM account_api_keys k JOIN accounts a ON a.id = k.account_id
          WHERE k.key_hash = $1 AND k.revoked_at IS NULL AND a.deactivated_at IS NULL`,
        [hashKey(key)],
      );
      const k = r.rows[0];
      if (!k) return null;
      const acct = await accountById(k.account_id);
      if (!acct) return null;
      const used = await usageOf(k.account_id, "apiRequests");
      if (!withinLimit(acct.plan, "apiRequests", used)) {
        return { gate: { status: 429, code: "USAGE_LIMIT", detail: `the ${PLANS[acct.plan].name} plan allows ${PLANS[acct.plan].limits.apiRequests.toLocaleString("en-US")} API requests a month` } };
      }
      await bumpUsage(k.account_id, "apiRequests");
      await q("UPDATE account_api_keys SET last_used = now() WHERE id = $1", [k.id]);
      return { p: { userId: k.user_id, name: k.name, kind: "human", accountId: k.account_id, via: "apikey" } };
    }
    const s = await sessionAccount(req);
    if (s) return { p: { userId: s.a.user_id, name: s.a.name, kind: "human", accountId: s.a.id, via: "session" } };
    return null;
  }

  // ------------------------------------------------------------------ usage

  async function usageOf(accountId: string, metric: Metric): Promise<number> {
    if (metric === "apiKeys") {
      const r = await q<{ n: string }>("SELECT count(*)::text AS n FROM account_api_keys WHERE account_id = $1 AND revoked_at IS NULL", [accountId]);
      return Number(r.rows[0]!.n);
    }
    const r = await q<{ n: string }>("SELECT n::text FROM usage_counters WHERE account_id = $1 AND period = $2 AND metric = $3", [accountId, period(wall()), metric]);
    return Number(r.rows[0]?.n ?? 0);
  }
  const bumpUsage = (accountId: string, metric: Metric) =>
    q("INSERT INTO usage_counters (account_id, period, metric, n) VALUES ($1,$2,$3,1) ON CONFLICT (account_id, period, metric) DO UPDATE SET n = usage_counters.n + 1", [accountId, period(wall()), metric]);

  /** Usage limits apply to email accounts only; demo-key callers are unlimited, as before. */
  async function guard(p: Principal, metric: "orders" | "forecasts"): Promise<Gate | null> {
    if (!p.accountId) return null;
    const a = await accountById(p.accountId);
    if (!a) return null;
    const used = await usageOf(a.id, metric);
    if (withinLimit(a.plan, metric, used)) return null;
    return { status: 429, code: "USAGE_LIMIT", detail: `the ${PLANS[a.plan].name} plan allows ${PLANS[a.plan].limits[metric].toLocaleString("en-US")} ${METRIC_LABEL[metric].toLowerCase()} a month; change plan in Billing (simulated)` };
  }
  const record = async (p: Principal, metric: "orders" | "forecasts") => {
    if (p.accountId) await bumpUsage(p.accountId, metric);
  };

  async function usageSummary(a: AccountRow) {
    const out: Array<{ metric: Metric; label: string; used: number; limit: number }> = [];
    for (const metric of ["orders", "forecasts", "apiRequests", "apiKeys"] as Metric[]) out.push({ metric, label: METRIC_LABEL[metric], used: await usageOf(a.id, metric), limit: PLANS[a.plan].limits[metric] });
    return out;
  }

  // ------------------------------------------------------------------ account creation (shared by signup and OAuth)

  async function createAccount(input: { email: string; name?: string; passwordHash: string | null; verified: boolean; chosenPlan?: string }): Promise<AccountRow | "EMAIL_TAKEN" | "UNAVAILABLE"> {
    if (await accountByEmail(input.email)) return "EMAIL_TAKEN";
    const name = (input.name?.trim() || input.email.split("@")[0]!).slice(0, 40) || "Forecaster";
    const userId = newUserId();
    const r = await ctx.submit({ type: "RegisterUser", userId, kind: "human", grant: STARTER_GRANT }, { user: { name, apiKeyHash: null } }).catch(() => null);
    if (!r || !r.ok) return "UNAVAILABLE";
    keys.add(null, { userId, name, kind: "human" });
    const id = newId("acc");
    const profile = input.chosenPlan && isPlanKey(input.chosenPlan) && input.chosenPlan !== "free" ? { chosenPlan: input.chosenPlan } : {};
    try {
      await q("INSERT INTO accounts (id, email, password_hash, user_id, name, verified_at, profile) VALUES ($1,$2,$3,$4,$5,$6,$7)", [
        id,
        input.email,
        input.passwordHash,
        userId,
        name,
        input.verified ? new Date() : null,
        JSON.stringify(profile),
      ]);
    } catch {
      // Lost a race on the unique email: retire the just-created trading user so no orphan keeps points.
      await ctx.submit({ type: "DeleteUser", userId }).catch(() => undefined);
      keys.remove(userId);
      return "EMAIL_TAKEN";
    }
    await activity(id, "signup", input.verified ? "Account created (verified by provider)" : "Account created");
    await notify(id, "welcome", "Welcome to Foretell", `You have ${STARTER_GRANT / 100} simulated points. They have no cash value.`, "/app#/dashboard");
    if (!input.verified) await sendVerification(id, input.email);
    return (await accountById(id))!;
  }

  async function sendVerification(accountId: string, email: string) {
    await q("DELETE FROM account_tokens WHERE account_id = $1 AND kind = 'verify'", [accountId]);
    const token = newToken();
    await q("INSERT INTO account_tokens (account_id, kind, token_hash, expires_at) VALUES ($1,'verify',$2,$3)", [accountId, sha256(token), new Date(wall() + DAY)]);
    await sendMail(mailOpts, verifyEmailMail(appUrl, email, token));
  }

  // ------------------------------------------------------------------ auth: signup, login, 2FA, logout

  app.post("/v1/auth/signup", { config: { rateLimit: { max: Math.min(authMax, ctx.accountsPerHourPerIp), timeWindow: "1 minute" } } }, async (req, reply) => {
    const b = parse(z.object({ name: z.string().trim().max(40).optional(), email: Email, password: Password, plan: z.string().max(20).optional() }).strict(), req.body, reply);
    if (!b) return;
    const wait = limiter.hit(`signup:${ipOf(req)}`, ctx.accountsPerHourPerIp, 3600_000);
    if (wait) return fail(reply, 429, "TOO_MANY_ATTEMPTS", `try again in ${wait}s`);
    const hash = await hashPassword(b.password);
    const a = await createAccount({ email: b.email, name: b.name, passwordHash: hash, verified: false, chosenPlan: b.plan });
    if (a === "EMAIL_TAKEN") return fail(reply, 409, "EMAIL_TAKEN", "an account with this email exists; log in or reset the password");
    if (a === "UNAVAILABLE") return fail(reply, 503, "UNAVAILABLE", "could not create the trading account");
    await startSession(req, reply, a.id);
    reply.code(201);
    return { account: publicAccount(a), note: "Simulation: points have no cash value. A verification email was sent; you can keep using the app meanwhile." };
  });

  app.post("/v1/auth/login", authRoute, async (req, reply) => {
    const b = parse(z.object({ email: Email, password: z.string().min(1).max(200), reactivate: z.boolean().optional() }).strict(), req.body, reply);
    if (!b) return;
    const wait = limiter.hit(`login:${b.email}`, 10, 15 * 60_000);
    if (wait) return fail(reply, 429, "TOO_MANY_ATTEMPTS", `too many attempts; try again in ${Math.ceil(wait / 60)} min`);
    const a = await accountByEmail(b.email);
    const ok = await verifyPassword(b.password, a?.password_hash ?? null);
    if (!a || !ok) return fail(reply, 401, "INVALID_CREDENTIALS", "email or password is wrong");
    let acct = (await accountById(a.id))!;
    if (acct.deactivated_at) {
      if (!b.reactivate) return fail(reply, 403, "ACCOUNT_DEACTIVATED", "this account is deactivated; you can reactivate it");
      await q("UPDATE accounts SET deactivated_at = NULL WHERE id = $1", [a.id]);
      await activity(a.id, "reactivate", "Account reactivated");
      acct = (await accountById(a.id))!;
    }
    limiter.clear(`login:${b.email}`);
    // Two-factor applies only once the user has turned it on in Security; it is never part of signup.
    if (acct.totp_enabled) {
      const challenge = newToken();
      await q("INSERT INTO account_tokens (account_id, kind, token_hash, expires_at) VALUES ($1,'challenge',$2,$3)", [a.id, sha256(challenge), new Date(wall() + 10 * 60_000)]);
      return { twoFactor: true, challenge, methods: ["totp", "recovery", ...(acct.verified_at ? ["email"] : [])] };
    }
    await startSession(req, reply, a.id);
    await activity(a.id, "login", "Signed in");
    return { account: publicAccount(acct) };
  });

  async function challengeFor(token: string): Promise<{ id: string; account_id: string; attempts: number } | null> {
    const r = await q<{ id: string; account_id: string; attempts: number }>(
      "SELECT id::text, account_id, attempts FROM account_tokens WHERE kind = 'challenge' AND token_hash = $1 AND used_at IS NULL AND expires_at > now()",
      [sha256(token)],
    );
    return r.rows[0] ?? null;
  }

  app.post("/v1/auth/2fa/email", authRoute, async (req, reply) => {
    const b = parse(z.object({ challenge: z.string().min(10).max(100) }).strict(), req.body, reply);
    if (!b) return;
    const c = await challengeFor(b.challenge);
    if (!c) return fail(reply, 401, "INVALID_CHALLENGE", "start again from the login page");
    const a = await accountById(c.account_id);
    if (!a) return fail(reply, 401, "INVALID_CHALLENGE");
    if (!a.verified_at) return fail(reply, 403, "EMAIL_NOT_VERIFIED", "verify your email to receive codes");
    if (limiter.hit(`emailcode:${a.id}`, 5, 15 * 60_000)) return fail(reply, 429, "TOO_MANY_ATTEMPTS", "too many codes requested");
    const code = sixDigits();
    await q("DELETE FROM account_tokens WHERE account_id = $1 AND kind = 'email_code'", [a.id]);
    await q("INSERT INTO account_tokens (account_id, kind, token_hash, expires_at) VALUES ($1,'email_code',$2,$3)", [a.id, sha256(`${a.id}:${code}`), new Date(wall() + 10 * 60_000)]);
    await sendMail(mailOpts, otpMail(a.email, code));
    return { sent: true };
  });

  app.post("/v1/auth/2fa/verify", authRoute, async (req, reply) => {
    const b = parse(z.object({ challenge: z.string().min(10).max(100), method: z.enum(["totp", "email", "recovery"]), code: z.string().trim().min(1).max(40) }).strict(), req.body, reply);
    if (!b) return;
    const c = await challengeFor(b.challenge);
    if (!c) return fail(reply, 401, "INVALID_CHALLENGE", "start again from the login page");
    if (c.attempts >= 5) return fail(reply, 429, "TOO_MANY_ATTEMPTS", "start again from the login page");
    await q("UPDATE account_tokens SET attempts = attempts + 1 WHERE id = $1", [c.id]);
    const a = await accountById(c.account_id);
    if (!a || a.deactivated_at) return fail(reply, 401, "INVALID_CHALLENGE");
    let good = false;
    if (b.method === "totp" && a.totp_secret) {
      const step = verifyTotp(a.totp_secret, b.code);
      if (step !== null && (a.totp_last_step === null || step > Number(a.totp_last_step))) {
        good = true;
        await q("UPDATE accounts SET totp_last_step = $2 WHERE id = $1", [a.id, step]);
      }
    } else if (b.method === "email" && a.verified_at) {
      const r = await q<{ id: string }>("UPDATE account_tokens SET used_at = now() WHERE account_id = $1 AND kind = 'email_code' AND token_hash = $2 AND used_at IS NULL AND expires_at > now() RETURNING id::text", [
        a.id,
        sha256(`${a.id}:${b.code.replace(/\s/g, "")}`),
      ]);
      good = r.rows.length > 0;
    } else if (b.method === "recovery") {
      const r = await q("UPDATE recovery_codes SET used_at = now() WHERE id = (SELECT id FROM recovery_codes WHERE account_id = $1 AND code_hash = $2 AND used_at IS NULL LIMIT 1) RETURNING id", [a.id, sha256(normalizeRecovery(b.code))]);
      good = r.rows.length > 0;
      if (good) await activity(a.id, "recovery", "A recovery code was used");
    }
    if (!good) return fail(reply, 401, "INVALID_CODE", "that code is not valid");
    await q("UPDATE account_tokens SET used_at = now() WHERE id = $1", [c.id]);
    await startSession(req, reply, a.id);
    await activity(a.id, "login", `Signed in with two-factor (${b.method})`);
    return { account: publicAccount(a) };
  });

  app.post("/v1/auth/logout", async (req, reply) => {
    const t = cookieOf(req, COOKIE);
    if (t) await q("DELETE FROM account_sessions WHERE token_hash = $1", [sha256(t)]);
    clearCookie(req, reply, COOKIE);
    return { ok: true };
  });

  app.get("/v1/auth/session", async (req) => {
    const s = await sessionAccount(req);
    return { account: s ? publicAccount(s.a) : null, oauth: Object.keys(oauthConfigured()) };
  });

  // ------------------------------------------------------------------ email verification and password recovery

  app.post("/v1/auth/verify-email", authRoute, async (req, reply) => {
    const b = parse(z.object({ token: z.string().min(10).max(100) }).strict(), req.body, reply);
    if (!b) return;
    const r = await q<{ account_id: string }>("UPDATE account_tokens SET used_at = now() WHERE kind = 'verify' AND token_hash = $1 AND used_at IS NULL AND expires_at > now() RETURNING account_id", [sha256(b.token)]);
    const row = r.rows[0];
    if (!row) return fail(reply, 400, "INVALID_TOKEN", "this link is invalid, used or expired");
    await q("UPDATE accounts SET verified_at = COALESCE(verified_at, now()) WHERE id = $1", [row.account_id]);
    await activity(row.account_id, "verify", "Email verified");
    await notify(row.account_id, "verified", "Email verified", "You can now create API keys and receive emailed codes.", "/app#/security");
    return { verified: true };
  });

  app.post("/v1/auth/resend-verification", authRoute, async (req, reply) => {
    const s = await requireAccount(req, reply);
    if (!s) return;
    if (s.a.verified_at) return { sent: false, verified: true };
    if (limiter.hit(`resend:${s.a.id}`, 5, 3600_000)) return fail(reply, 429, "TOO_MANY_ATTEMPTS", "try again later");
    await sendVerification(s.a.id, s.a.email);
    return { sent: true };
  });

  app.post("/v1/auth/forgot", authRoute, async (req, reply) => {
    const b = parse(z.object({ email: Email }).strict(), req.body, reply);
    if (!b) return;
    const same = { ok: true, note: "If an account exists for that address, a reset link is on its way." };
    if (limiter.hit(`forgot:${b.email}`, 3, 3600_000)) return same; // silent: do not reveal anything
    const a = await accountByEmail(b.email);
    if (a) {
      await q("DELETE FROM account_tokens WHERE account_id = $1 AND kind = 'reset'", [a.id]);
      const token = newToken();
      await q("INSERT INTO account_tokens (account_id, kind, token_hash, expires_at) VALUES ($1,'reset',$2,$3)", [a.id, sha256(token), new Date(wall() + 3600_000)]);
      await sendMail(mailOpts, resetPasswordMail(appUrl, a.email, token));
    }
    return same;
  });

  app.post("/v1/auth/reset", authRoute, async (req, reply) => {
    const b = parse(z.object({ token: z.string().min(10).max(100), password: Password }).strict(), req.body, reply);
    if (!b) return;
    const r = await q<{ account_id: string }>("UPDATE account_tokens SET used_at = now() WHERE kind = 'reset' AND token_hash = $1 AND used_at IS NULL AND expires_at > now() RETURNING account_id", [sha256(b.token)]);
    const row = r.rows[0];
    if (!row) return fail(reply, 400, "INVALID_TOKEN", "this link is invalid, used or expired");
    await q("UPDATE accounts SET password_hash = $2 WHERE id = $1", [row.account_id, await hashPassword(b.password)]);
    await q("DELETE FROM account_sessions WHERE account_id = $1", [row.account_id]);
    await activity(row.account_id, "password", "Password reset; signed out everywhere");
    clearCookie(req, reply, COOKIE);
    return { ok: true, note: "Password changed. You were signed out everywhere; log in again." };
  });

  // ------------------------------------------------------------------ OAuth (only providers that are configured)

  function oauthConfigured(): Record<string, OAuthProviderConfig> {
    const g = o.oauth?.google ?? (process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET ? { clientId: process.env.GOOGLE_CLIENT_ID, clientSecret: process.env.GOOGLE_CLIENT_SECRET } : undefined);
    const h = o.oauth?.github ?? (process.env.GITHUB_CLIENT_ID && process.env.GITHUB_CLIENT_SECRET ? { clientId: process.env.GITHUB_CLIENT_ID, clientSecret: process.env.GITHUB_CLIENT_SECRET } : undefined);
    return { ...(g ? { google: g } : {}), ...(h ? { github: h } : {}) };
  }

  app.get("/v1/auth/oauth/:provider/start", async (req, reply) => {
    const prov = (req.params as { provider: string }).provider;
    const cfg = oauthConfigured()[prov];
    if (!cfg) return fail(reply, 404, "OAUTH_NOT_CONFIGURED", `${prov} sign-in is not configured`);
    const state = newToken();
    setCookie(req, reply, "ft_oauth", state, 600);
    const redirect = `${appUrl}/v1/auth/oauth/${prov}/callback`;
    const url =
      prov === "github"
        ? `https://github.com/login/oauth/authorize?client_id=${encodeURIComponent(cfg.clientId)}&redirect_uri=${encodeURIComponent(redirect)}&scope=${encodeURIComponent("read:user user:email")}&state=${state}`
        : `https://accounts.google.com/o/oauth2/v2/auth?client_id=${encodeURIComponent(cfg.clientId)}&redirect_uri=${encodeURIComponent(redirect)}&response_type=code&scope=${encodeURIComponent("openid email profile")}&state=${state}`;
    return reply.redirect(url);
  });

  app.get("/v1/auth/oauth/:provider/callback", async (req, reply) => {
    const prov = (req.params as { provider: string }).provider;
    const cfg = oauthConfigured()[prov];
    const { code, state } = req.query as { code?: string; state?: string };
    const back = (err: string) => reply.redirect(`/app#/login?error=${encodeURIComponent(err)}`);
    if (!cfg) return fail(reply, 404, "OAUTH_NOT_CONFIGURED");
    const saved = cookieOf(req, "ft_oauth");
    clearCookie(req, reply, "ft_oauth");
    if (!code || !state || !saved || saved !== state) return back("oauth_state");
    try {
      const redirect = `${appUrl}/v1/auth/oauth/${prov}/callback`;
      let subject = "";
      let email = "";
      let name = "";
      let verified = false;
      if (prov === "github") {
        const t = (await (await fetchImpl("https://github.com/login/oauth/access_token", { method: "POST", headers: { accept: "application/json", "content-type": "application/json" }, body: JSON.stringify({ client_id: cfg.clientId, client_secret: cfg.clientSecret, code, redirect_uri: redirect }) })).json()) as { access_token?: string };
        if (!t.access_token) return back("oauth_exchange");
        const h = { authorization: `Bearer ${t.access_token}`, accept: "application/json", "user-agent": "foretell" };
        const u = (await (await fetchImpl("https://api.github.com/user", { headers: h })).json()) as { id?: number; name?: string; login?: string };
        const emails = (await (await fetchImpl("https://api.github.com/user/emails", { headers: h })).json()) as Array<{ email: string; primary: boolean; verified: boolean }>;
        const e = emails.find((x) => x.primary && x.verified);
        if (!u.id || !e) return back("oauth_no_verified_email");
        subject = String(u.id);
        email = e.email.toLowerCase();
        name = u.name || u.login || "";
        verified = true;
      } else {
        const t = (await (await fetchImpl("https://oauth2.googleapis.com/token", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ code, client_id: cfg.clientId, client_secret: cfg.clientSecret, redirect_uri: redirect, grant_type: "authorization_code" }).toString() })).json()) as { access_token?: string };
        if (!t.access_token) return back("oauth_exchange");
        const u = (await (await fetchImpl("https://openidconnect.googleapis.com/v1/userinfo", { headers: { authorization: `Bearer ${t.access_token}` } })).json()) as { sub?: string; email?: string; email_verified?: boolean; name?: string };
        if (!u.sub || !u.email || !u.email_verified) return back("oauth_no_verified_email");
        subject = u.sub;
        email = u.email.toLowerCase();
        name = u.name ?? "";
        verified = true;
      }
      let accountId: string | null = (await q<{ account_id: string }>("SELECT account_id FROM account_oauth WHERE provider = $1 AND subject = $2", [prov, subject])).rows[0]?.account_id ?? null;
      if (!accountId) {
        let a = await accountByEmail(email);
        if (!a) {
          const created = await createAccount({ email, name, passwordHash: null, verified });
          if (typeof created === "string") return back("oauth_create");
          a = created;
        } else if (verified && !a.verified_at) {
          await q("UPDATE accounts SET verified_at = now() WHERE id = $1", [a.id]);
        }
        await q("INSERT INTO account_oauth (provider, subject, account_id) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING", [prov, subject, a.id]);
        accountId = a.id;
      }
      const acct = await accountById(accountId);
      if (!acct || acct.deactivated_at) return back("account_deactivated");
      await startSession(req, reply, acct.id);
      await activity(acct.id, "login", `Signed in with ${prov}`);
      return reply.redirect("/app#/dashboard");
    } catch {
      return back("oauth_failed");
    }
  });

  // ------------------------------------------------------------------ account, profile, onboarding

  const checklist = async (a: AccountRow) => {
    const trades = await q<{ n: string }>("SELECT count(*)::text AS n FROM trades WHERE buyer = $1 OR seller = $1", [a.user_id]);
    const keysN = await q<{ n: string }>("SELECT count(*)::text AS n FROM account_api_keys WHERE account_id = $1 AND revoked_at IS NULL", [a.id]);
    const forecasts = ctx.m().forecasts().filter((f) => f.userId === a.user_id).length;
    return [
      { id: "verify", label: "Verify your email", done: !!a.verified_at, href: "/app#/security" },
      { id: "points", label: "Starting points ready (simulated, no cash value)", done: true, href: "/app#/portfolio" },
      { id: "trade", label: "Place your first trade", done: Number(trades.rows[0]!.n) > 0, href: "/app#/markets" },
      { id: "forecast", label: "File your first forecast", done: forecasts > 0, href: "/app#/markets" },
      { id: "apikey", label: "Create an API key", done: Number(keysN.rows[0]!.n) > 0, href: "/app#/security" },
    ];
  };

  app.get("/v1/account", async (req, reply) => {
    const s = await requireAccount(req, reply);
    if (!s) return;
    return { account: publicAccount(s.a), checklist: await checklist(s.a) };
  });

  app.patch("/v1/account", async (req, reply) => {
    const s = await requireAccount(req, reply);
    if (!s) return;
    const b = parse(
      z
        .object({
          name: z.string().trim().min(1).max(40).optional(),
          language: z.enum(["en", "es", "fr", "de"]).optional(),
          timezone: z.string().trim().max(60).optional(),
          theme: z.enum(["system", "light", "dark"]).optional(),
          notifyEmail: z.object({ resolution: z.boolean(), disputes: z.boolean(), product: z.boolean() }).partial().optional(),
          organization: z.string().trim().max(80).optional(),
          role: z.string().trim().max(60).optional(),
        })
        .strict(),
      req.body,
      reply,
    );
    if (!b) return;
    if (b.name) {
      await q("UPDATE accounts SET name = $2 WHERE id = $1", [s.a.id, b.name]);
      await q("UPDATE users SET name = $2 WHERE id = $1 AND deleted_at IS NULL", [s.a.user_id, b.name]); // personal data, outside the log
      keys.names.set(s.a.user_id, b.name);
    }
    const prefs = { ...s.a.prefs } as Record<string, unknown>;
    for (const k of ["language", "timezone", "theme"] as const) if (b[k] !== undefined) prefs[k] = b[k];
    if (b.notifyEmail) prefs.notifyEmail = { ...((prefs.notifyEmail as object) ?? {}), ...b.notifyEmail };
    const profile = { ...s.a.profile } as Record<string, unknown>;
    if (b.organization !== undefined) profile.organization = b.organization;
    if (b.role !== undefined) profile.role = b.role;
    await q("UPDATE accounts SET prefs = $2, profile = $3 WHERE id = $1", [s.a.id, JSON.stringify(prefs), JSON.stringify(profile)]);
    await activity(s.a.id, "settings", "Settings updated");
    return { account: publicAccount((await accountById(s.a.id))!) };
  });

  const Step1 = z.object({ name: z.string().trim().min(1).max(40), organization: z.string().trim().max(80).default(""), role: z.enum(["forecaster", "trader", "researcher", "student", "other"]) }).strict();
  const Step2 = z.object({ interests: z.array(z.enum(["earthquakes", "weather", "hydrology"])).max(3), theme: z.enum(["system", "light", "dark"]), notifyEmail: z.object({ resolution: z.boolean(), disputes: z.boolean(), product: z.boolean() }) }).strict();
  const Step3 = z.object({ portfolioName: z.string().trim().min(1).max(40), timezone: z.string().trim().min(1).max(60), focus: z.enum(["trading", "forecasting", "both"]) }).strict();

  app.post("/v1/account/onboarding/:step", async (req, reply) => {
    const s = await requireAccount(req, reply);
    if (!s) return;
    const step = Number((req.params as { step: string }).step);
    if (![1, 2, 3].includes(step)) return fail(reply, 404, "NOT_FOUND");
    const schema = step === 1 ? Step1 : step === 2 ? Step2 : Step3;
    const b = parse(schema as z.ZodType<any>, req.body, reply);
    if (!b) return;
    const profile = { ...s.a.profile } as Record<string, unknown>;
    const prefs = { ...s.a.prefs } as Record<string, unknown>;
    if (step === 1) {
      profile.organization = b.organization;
      profile.role = b.role;
      await q("UPDATE accounts SET name = $2 WHERE id = $1", [s.a.id, b.name]);
      await q("UPDATE users SET name = $2 WHERE id = $1 AND deleted_at IS NULL", [s.a.user_id, b.name]);
      keys.names.set(s.a.user_id, b.name);
    } else if (step === 2) {
      profile.interests = b.interests;
      prefs.theme = b.theme;
      prefs.notifyEmail = b.notifyEmail;
    } else {
      profile.portfolioName = b.portfolioName;
      profile.focus = b.focus;
      prefs.timezone = b.timezone;
    }
    const next = Math.max(s.a.onboarding_step, step + 1);
    await q("UPDATE accounts SET profile = $2, prefs = $3, onboarding_step = $4 WHERE id = $1", [s.a.id, JSON.stringify(profile), JSON.stringify(prefs), next]);
    return { account: publicAccount((await accountById(s.a.id))!) };
  });

  app.post("/v1/account/onboarding", async (req, reply) => {
    const s = await requireAccount(req, reply);
    if (!s) return;
    if (s.a.onboarding_step < 4) return fail(reply, 409, "ONBOARDING_INCOMPLETE", "finish steps 1 to 3 first");
    await q("UPDATE accounts SET onboarded_at = COALESCE(onboarded_at, now()) WHERE id = $1", [s.a.id]);
    await activity(s.a.id, "onboarding", "Onboarding finished");
    return { account: publicAccount((await accountById(s.a.id))!) };
  });

  // ------------------------------------------------------------------ dashboard, forecasts, notifications

  /** Add notifications for contracts the user holds or forecast that have since resolved, voided or been disputed. */
  async function syncMarketNotifications(a: AccountRow) {
    const mine = new Set<string>();
    for (const f of ctx.m().forecasts()) if (f.userId === a.user_id) mine.add(f.contractId);
    for (const x of portfolio(ctx.m(), a.user_id, wall()).positions) mine.add(x.contractId);
    for (const id of mine) {
      const c = ctx.m().contract(id);
      if (!c) continue;
      if (c.settlement?.kind === "settle") await notify(a.id, "settled", `${c.id} settled ${c.settlement.outcome}`, c.spec.question, `/app#/c/${c.id}`, `settled:${c.id}`);
      else if (c.settlement?.kind === "void" || c.status === "VOID") await notify(a.id, "void", `${c.id} is void`, `${c.spec.question} Shares were refunded.`, `/app#/c/${c.id}`, `void:${c.id}`);
      else if (c.status === "DISPUTED") await notify(a.id, "dispute", `${c.id} is disputed`, "Payout is on hold while a curator reviews it.", `/app#/c/${c.id}`, `disputed:${c.id}`);
      else if (c.status === "RESOLVED") await notify(a.id, "resolved", `${c.id} resolved ${c.resolution?.outcome}`, "The dispute window is open.", `/app#/c/${c.id}`, `resolved:${c.id}`);
    }
  }

  app.get("/v1/dashboard", async (req, reply) => {
    const s = await requireAccount(req, reply);
    if (!s) return;
    const a = s.a;
    await syncMarketNotifications(a);
    const pf = portfolio(ctx.m(), a.user_id, wall());
    const unread = await q<{ n: string }>("SELECT count(*)::text AS n FROM account_notifications WHERE account_id = $1 AND read_at IS NULL", [a.id]);
    const threads = await q<{ n: string }>("SELECT count(*)::text AS n FROM support_threads WHERE account_id = $1 AND status = 'open'", [a.id]);
    const recent = await q("SELECT kind, detail, created_at FROM account_activity WHERE account_id = $1 ORDER BY id DESC LIMIT 8", [a.id]);
    const myForecasts = ctx.m().forecasts().filter((f) => f.userId === a.user_id).length;
    return ctx.plain({
      account: publicAccount(a),
      stats: {
        availablePoints: pf.points.available,
        reservedPoints: pf.points.reserved,
        positions: pf.positions.length,
        openOrders: ctx.m().openOrders(a.user_id).length,
        forecasts: myForecasts,
        notifications: Number(unread.rows[0]!.n),
        openThreads: Number(threads.rows[0]!.n),
      },
      checklist: await checklist(a),
      plan: { key: a.plan, name: PLANS[a.plan].name, usage: await usageSummary(a), chosenPlan: a.profile.chosenPlan ?? null },
      recent: recent.rows,
    });
  });

  /** My forecasts with the contract state. Works for demo-key callers too. */
  app.get("/v1/me/forecasts", async (req, reply) => {
    const p = await principalOf(req, reply);
    if (!p) return;
    const mm = ctx.m();
    return ctx.plain({
      forecasts: mm
        .forecasts()
        .filter((f) => f.userId === p.userId)
        .map((f) => {
          const c = mm.contract(f.contractId);
          return { id: f.id, contractId: f.contractId, question: c?.spec.question ?? "", probability: f.probability, ts: f.ts, status: c?.status ?? "", outcome: c?.resolution?.outcome ?? null };
        })
        .reverse(),
    });
  });

  let principalOf: (req: FastifyRequest, reply: FastifyReply) => Promise<Principal | null> = async () => null;
  const bindPrincipal = (fn: typeof principalOf) => {
    principalOf = fn;
  };

  app.get("/v1/notifications", async (req, reply) => {
    const s = await requireAccount(req, reply);
    if (!s) return;
    await syncMarketNotifications(s.a);
    const r = await q("SELECT id::int, kind, title, body, link, read_at, created_at FROM account_notifications WHERE account_id = $1 ORDER BY id DESC LIMIT 100", [s.a.id]);
    return { notifications: r.rows, unread: r.rows.filter((n) => !n.read_at).length };
  });
  app.post("/v1/notifications/read-all", async (req, reply) => {
    const s = await requireAccount(req, reply);
    if (!s) return;
    await q("UPDATE account_notifications SET read_at = now() WHERE account_id = $1 AND read_at IS NULL", [s.a.id]);
    return { ok: true };
  });
  app.post("/v1/notifications/:id/read", async (req, reply) => {
    const s = await requireAccount(req, reply);
    if (!s) return;
    await q("UPDATE account_notifications SET read_at = now() WHERE account_id = $1 AND id = $2 AND read_at IS NULL", [s.a.id, Number((req.params as { id: string }).id) || 0]);
    return { ok: true };
  });

  app.get("/v1/account/activity", async (req, reply) => {
    const s = await requireAccount(req, reply);
    if (!s) return;
    const r = await q("SELECT kind, detail, created_at FROM account_activity WHERE account_id = $1 ORDER BY id DESC LIMIT 50", [s.a.id]);
    const oauth = await q("SELECT provider FROM account_oauth WHERE account_id = $1", [s.a.id]);
    return { activity: r.rows, connected: oauth.rows.map((x) => x.provider) };
  });

  // ------------------------------------------------------------------ security: password, sessions, 2FA, API keys

  app.post("/v1/account/password", authRoute, async (req, reply) => {
    const s = await requireAccount(req, reply);
    if (!s) return;
    const b = parse(z.object({ current: z.string().max(200), password: Password }).strict(), req.body, reply);
    if (!b) return;
    if (!(await confirmPassword(s.a, b.current, reply))) return;
    await q("UPDATE accounts SET password_hash = $2 WHERE id = $1", [s.a.id, await hashPassword(b.password)]);
    await q("DELETE FROM account_sessions WHERE account_id = $1 AND id <> $2", [s.a.id, s.sessionId]);
    await activity(s.a.id, "password", "Password changed; other sessions signed out");
    await notify(s.a.id, "security", "Your password was changed", "Other devices were signed out.");
    return { ok: true };
  });

  app.get("/v1/account/sessions", async (req, reply) => {
    const s = await requireAccount(req, reply);
    if (!s) return;
    const r = await q("SELECT id, user_agent, ip, created_at, last_seen FROM account_sessions WHERE account_id = $1 AND expires_at > now() ORDER BY last_seen DESC", [s.a.id]);
    return { sessions: r.rows.map((x) => ({ id: x.id, userAgent: x.user_agent, ip: x.ip, createdAt: x.created_at, lastSeen: x.last_seen, current: x.id === s.sessionId })) };
  });
  app.delete("/v1/account/sessions/:id", async (req, reply) => {
    const s = await requireAccount(req, reply);
    if (!s) return;
    const r = await q("DELETE FROM account_sessions WHERE account_id = $1 AND id = $2 RETURNING id", [s.a.id, (req.params as { id: string }).id]);
    if (!r.rows.length) return fail(reply, 404, "NOT_FOUND");
    await activity(s.a.id, "session", "A session was revoked");
    return { ok: true };
  });

  app.post("/v1/account/2fa/setup", authRoute, async (req, reply) => {
    const s = await requireAccount(req, reply);
    if (!s) return;
    if (s.a.totp_enabled) return fail(reply, 409, "ALREADY_ENABLED", "two-factor is already on");
    const secret = generateTotpSecret();
    await q("UPDATE accounts SET totp_secret = $2 WHERE id = $1", [s.a.id, secret]);
    return { secret, uri: totpUri(secret, s.a.email) };
  });

  const issueRecovery = async (accountId: string) => {
    const codes = newRecoveryCodes();
    await q("DELETE FROM recovery_codes WHERE account_id = $1", [accountId]);
    for (const c of codes) await q("INSERT INTO recovery_codes (account_id, code_hash) VALUES ($1,$2)", [accountId, sha256(normalizeRecovery(c))]);
    return codes;
  };

  app.post("/v1/account/2fa/enable", authRoute, async (req, reply) => {
    const s = await requireAccount(req, reply);
    if (!s) return;
    const b = parse(z.object({ code: z.string().trim().min(6).max(10) }).strict(), req.body, reply);
    if (!b) return;
    if (!s.a.totp_secret || s.a.totp_enabled) return fail(reply, 409, "NO_SETUP", "start setup first");
    const step = verifyTotp(s.a.totp_secret, b.code);
    if (step === null) return fail(reply, 400, "INVALID_CODE", "that code is not valid; check the clock on your device");
    await q("UPDATE accounts SET totp_enabled = true, totp_last_step = $2 WHERE id = $1", [s.a.id, step]);
    const codes = await issueRecovery(s.a.id);
    await activity(s.a.id, "2fa", "Two-factor turned on");
    await notify(s.a.id, "security", "Two-factor sign-in is on", "Keep your recovery codes somewhere safe.");
    return { enabled: true, recoveryCodes: codes };
  });

  app.post("/v1/account/2fa/disable", authRoute, async (req, reply) => {
    const s = await requireAccount(req, reply);
    if (!s) return;
    const b = parse(z.object({ password: z.string().max(200) }).strict(), req.body, reply);
    if (!b || !(await confirmPassword(s.a, b.password, reply))) return;
    await q("UPDATE accounts SET totp_enabled = false, totp_secret = NULL, totp_last_step = NULL WHERE id = $1", [s.a.id]);
    await q("DELETE FROM recovery_codes WHERE account_id = $1", [s.a.id]);
    await activity(s.a.id, "2fa", "Two-factor turned off");
    return { enabled: false };
  });

  app.post("/v1/account/2fa/recovery-codes", authRoute, async (req, reply) => {
    const s = await requireAccount(req, reply);
    if (!s) return;
    const b = parse(z.object({ password: z.string().max(200) }).strict(), req.body, reply);
    if (!b || !(await confirmPassword(s.a, b.password, reply))) return;
    if (!s.a.totp_enabled) return fail(reply, 409, "NOT_ENABLED", "turn on two-factor first");
    return { recoveryCodes: await issueRecovery(s.a.id) };
  });

  app.get("/v1/account/2fa", async (req, reply) => {
    const s = await requireAccount(req, reply);
    if (!s) return;
    const n = await q<{ n: string }>("SELECT count(*)::text AS n FROM recovery_codes WHERE account_id = $1 AND used_at IS NULL", [s.a.id]);
    return { enabled: s.a.totp_enabled, recoveryCodesLeft: Number(n.rows[0]!.n), emailCodes: !!s.a.verified_at };
  });

  app.get("/v1/account/api-keys", async (req, reply) => {
    const s = await requireAccount(req, reply);
    if (!s) return;
    const r = await q("SELECT id, label, prefix, created_at, last_used, revoked_at FROM account_api_keys WHERE account_id = $1 ORDER BY created_at DESC", [s.a.id]);
    return { keys: r.rows.map((k) => ({ id: k.id, label: k.label, prefix: k.prefix, createdAt: k.created_at, lastUsed: k.last_used, revokedAt: k.revoked_at })), verified: !!s.a.verified_at };
  });
  app.post("/v1/account/api-keys", async (req, reply) => {
    const s = await requireAccount(req, reply);
    if (!s) return;
    const b = parse(z.object({ label: z.string().trim().min(1).max(40) }).strict(), req.body, reply);
    if (!b) return;
    if (!s.a.verified_at) return fail(reply, 403, "EMAIL_NOT_VERIFIED", "verify your email before creating API keys");
    if (!withinLimit(s.a.plan, "apiKeys", await usageOf(s.a.id, "apiKeys"))) return fail(reply, 429, "USAGE_LIMIT", `the ${PLANS[s.a.plan].name} plan allows ${PLANS[s.a.plan].limits.apiKeys} API keys`);
    const key = newApiKey();
    const id = newId("key");
    await q("INSERT INTO account_api_keys (id, account_id, label, prefix, key_hash) VALUES ($1,$2,$3,$4,$5)", [id, s.a.id, b.label, key.slice(0, 12), hashKey(key)]);
    await activity(s.a.id, "apikey", `API key "${b.label}" created`);
    reply.code(201);
    return { id, label: b.label, apiKey: key, note: "Shown once. Send it as Authorization: Bearer <key>. It trades with your simulated points only." };
  });
  app.delete("/v1/account/api-keys/:id", async (req, reply) => {
    const s = await requireAccount(req, reply);
    if (!s) return;
    const r = await q("UPDATE account_api_keys SET revoked_at = now() WHERE id = $1 AND account_id = $2 AND revoked_at IS NULL RETURNING id", [(req.params as { id: string }).id, s.a.id]);
    if (!r.rows.length) return fail(reply, 404, "NOT_FOUND");
    await activity(s.a.id, "apikey", "An API key was revoked");
    return { ok: true };
  });

  // ------------------------------------------------------------------ simulated billing (never touches points)

  const TEST_CARDS: Record<string, string> = { "4242424242424242": "Visa", "5555555555554444": "Mastercard", "378282246310005": "Amex" };

  async function billingView(a: AccountRow) {
    const cards = await q("SELECT id, brand, last4, exp_month, exp_year, is_default FROM sim_cards WHERE account_id = $1 ORDER BY id", [a.id]);
    const invoices = await q("SELECT id, plan, amount_cents, description, created_at FROM sim_invoices WHERE account_id = $1 ORDER BY created_at DESC LIMIT 50", [a.id]);
    return {
      simulated: true,
      notice: "Billing is simulated. No money moves, no real card is accepted, and plans never change your points.",
      plan: a.plan,
      plans: PLAN_ORDER.map((k) => PLANS[k]),
      periodStart: a.period_start,
      periodEnd: a.period_end,
      cancelAtPeriodEnd: a.cancel_at_period_end,
      chosenPlan: a.profile.chosenPlan ?? null,
      usage: await usageSummary(a),
      cards: cards.rows.map((c) => ({ id: c.id, brand: c.brand, last4: c.last4, expMonth: c.exp_month, expYear: c.exp_year, default: c.is_default })),
      invoices: invoices.rows.map((i) => ({ id: i.id, plan: i.plan, amountCents: i.amount_cents, description: i.description, createdAt: i.created_at })),
    };
  }

  app.get("/v1/billing", async (req, reply) => {
    const s = await requireAccount(req, reply);
    if (!s) return;
    return billingView(s.a);
  });

  app.post("/v1/billing/plan", async (req, reply) => {
    const s = await requireAccount(req, reply);
    if (!s) return;
    const b = parse(z.object({ plan: z.string() }).strict(), req.body, reply);
    if (!b) return;
    if (!isPlanKey(b.plan)) return fail(reply, 400, "INVALID_REQUEST", "unknown plan");
    if (b.plan === s.a.plan) return billingView(s.a);
    const target = PLANS[b.plan];
    if (target.priceCents > 0) {
      const card = await q("SELECT 1 FROM sim_cards WHERE account_id = $1 AND is_default", [s.a.id]);
      if (!card.rows.length) return fail(reply, 409, "CARD_REQUIRED", "add a simulated card first");
    }
    const keysN = await usageOf(s.a.id, "apiKeys");
    if (keysN > target.limits.apiKeys) return fail(reply, 409, "OVER_LIMIT", `you have ${keysN} active API keys; the ${target.name} plan allows ${target.limits.apiKeys}. Revoke some first.`);
    const upgrade = PLANS[s.a.plan].priceCents < target.priceCents;
    const profile = { ...s.a.profile } as Record<string, unknown>;
    delete profile.chosenPlan;
    await q("UPDATE accounts SET plan = $2, cancel_at_period_end = false, period_start = now(), period_end = now() + interval '30 days', profile = $3 WHERE id = $1", [s.a.id, b.plan, JSON.stringify(profile)]);
    if (target.priceCents > 0) await invoice(s.a.id, b.plan, `${target.name} plan, first period (simulated)`);
    await activity(s.a.id, "billing", `${upgrade ? "Upgraded" : "Changed"} to ${target.name} (simulated)`);
    await notify(s.a.id, "billing", `You are on the ${target.name} plan`, "This is simulated: no money moved and your points are unchanged.", "/app#/billing");
    return billingView((await accountById(s.a.id))!);
  });

  app.post("/v1/billing/cancel", async (req, reply) => {
    const s = await requireAccount(req, reply);
    if (!s) return;
    if (s.a.plan === "free") return fail(reply, 409, "NOTHING_TO_CANCEL", "the Free plan has no subscription");
    await q("UPDATE accounts SET cancel_at_period_end = true WHERE id = $1", [s.a.id]);
    await activity(s.a.id, "billing", "Subscription set to cancel at period end");
    return billingView((await accountById(s.a.id))!);
  });
  app.post("/v1/billing/resume", async (req, reply) => {
    const s = await requireAccount(req, reply);
    if (!s) return;
    await q("UPDATE accounts SET cancel_at_period_end = false WHERE id = $1", [s.a.id]);
    await activity(s.a.id, "billing", "Subscription resumed");
    return billingView((await accountById(s.a.id))!);
  });

  app.post("/v1/billing/cards", async (req, reply) => {
    const s = await requireAccount(req, reply);
    if (!s) return;
    const b = parse(z.object({ number: z.string().max(30), expMonth: z.number().int().min(1).max(12), expYear: z.number().int().min(2025).max(2100) }).strict(), req.body, reply);
    if (!b) return;
    const digits = b.number.replace(/[\s-]/g, "");
    const brand = TEST_CARDS[digits];
    if (!brand) return fail(reply, 400, "SIMULATED_ONLY", "only the simulated test cards are accepted (for example 4242 4242 4242 4242); real cards are never taken");
    const first = (await q("SELECT 1 FROM sim_cards WHERE account_id = $1", [s.a.id])).rows.length === 0;
    await q("INSERT INTO sim_cards (id, account_id, brand, last4, exp_month, exp_year, is_default) VALUES ($1,$2,$3,$4,$5,$6,$7)", [newId("card"), s.a.id, brand, digits.slice(-4), b.expMonth, b.expYear, first]);
    reply.code(201);
    return billingView(s.a);
  });
  app.delete("/v1/billing/cards/:id", async (req, reply) => {
    const s = await requireAccount(req, reply);
    if (!s) return;
    const id = (req.params as { id: string }).id;
    if (s.a.plan !== "free") {
      const left = await q("SELECT id FROM sim_cards WHERE account_id = $1 AND id <> $2", [s.a.id, id]);
      if (!left.rows.length) return fail(reply, 409, "CARD_NEEDED", "a paid plan needs a card; switch to Free first");
    }
    await q("DELETE FROM sim_cards WHERE account_id = $1 AND id = $2", [s.a.id, id]);
    await q("UPDATE sim_cards SET is_default = true WHERE id = (SELECT id FROM sim_cards WHERE account_id = $1 ORDER BY id LIMIT 1) AND NOT EXISTS (SELECT 1 FROM sim_cards WHERE account_id = $1 AND is_default)", [s.a.id]);
    return billingView(s.a);
  });

  // ------------------------------------------------------------------ help and support

  app.get("/v1/plans", async () => ({ simulated: true, plans: PLAN_ORDER.map((k) => PLANS[k]), notice: "Simulated plans. No money moves. Limits are usage limits only; every plan has every feature." }));

  app.get("/v1/help", async (req) => {
    const term = String((req.query as { q?: string }).q ?? "").trim().toLowerCase().slice(0, 80);
    const list = term ? HELP_ARTICLES.filter((a) => `${a.title} ${a.body}`.toLowerCase().includes(term)) : HELP_ARTICLES;
    return { articles: list };
  });

  const ThreadBody = z.object({ subject: z.string().trim().min(3).max(120), body: z.string().trim().min(3).max(4000) }).strict();
  const threadOf = async (a: AccountRow, id: unknown) => (await q("SELECT * FROM support_threads WHERE account_id = $1 AND id = $2", [a.id, Number(id) || 0])).rows[0] ?? null;

  app.get("/v1/threads", async (req, reply) => {
    const s = await requireAccount(req, reply);
    if (!s) return;
    const r = await q("SELECT id::int, subject, status, created_at, updated_at FROM support_threads WHERE account_id = $1 ORDER BY updated_at DESC", [s.a.id]);
    return { threads: r.rows };
  });
  app.post("/v1/threads", async (req, reply) => {
    const s = await requireAccount(req, reply);
    if (!s) return;
    const b = parse(ThreadBody, req.body, reply);
    if (!b) return;
    if (limiter.hit(`thread:${s.a.id}`, 10, 3600_000)) return fail(reply, 429, "TOO_MANY_ATTEMPTS", "too many requests");
    const t = await q<{ id: number }>("INSERT INTO support_threads (account_id, subject) VALUES ($1,$2) RETURNING id::int", [s.a.id, b.subject]);
    await q("INSERT INTO support_messages (thread_id, author, body) VALUES ($1,'user',$2)", [t.rows[0]!.id, b.body]);
    await activity(s.a.id, "support", `Support request: ${b.subject}`);
    reply.code(201);
    return { id: t.rows[0]!.id };
  });
  app.get("/v1/threads/:id", async (req, reply) => {
    const s = await requireAccount(req, reply);
    if (!s) return;
    const t = await threadOf(s.a, (req.params as { id: string }).id);
    if (!t) return fail(reply, 404, "NOT_FOUND");
    const m = await q("SELECT id::int, author, body, created_at FROM support_messages WHERE thread_id = $1 ORDER BY id", [t.id]);
    return { thread: { id: Number(t.id), subject: t.subject, status: t.status }, messages: m.rows };
  });
  app.post("/v1/threads/:id/reply", async (req, reply) => {
    const s = await requireAccount(req, reply);
    if (!s) return;
    const b = parse(z.object({ body: z.string().trim().min(1).max(4000) }).strict(), req.body, reply);
    if (!b) return;
    const t = await threadOf(s.a, (req.params as { id: string }).id);
    if (!t) return fail(reply, 404, "NOT_FOUND");
    if (t.status === "closed") return fail(reply, 409, "THREAD_CLOSED", "reopen the thread to reply");
    await q("INSERT INTO support_messages (thread_id, author, body) VALUES ($1,'user',$2)", [t.id, b.body]);
    await q("UPDATE support_threads SET updated_at = now() WHERE id = $1", [t.id]);
    reply.code(201);
    return { ok: true };
  });
  for (const [verb, status] of [["close", "closed"], ["reopen", "open"]] as const) {
    app.post(`/v1/threads/:id/${verb}`, async (req, reply) => {
      const s = await requireAccount(req, reply);
      if (!s) return;
      const t = await threadOf(s.a, (req.params as { id: string }).id);
      if (!t) return fail(reply, 404, "NOT_FOUND");
      await q("UPDATE support_threads SET status = $2, updated_at = now() WHERE id = $1", [t.id, status]);
      return { ok: true, status };
    });
  }
  /** Support staff reply (curator token). */
  app.post("/v1/admin/threads/:id/reply", async (req, reply) => {
    if (!ctx.admin(req, reply)) return;
    const b = parse(z.object({ body: z.string().trim().min(1).max(4000) }).strict(), req.body, reply);
    const id = Number((req.params as { id: string }).id) || 0;
    if (!b) return;
    const t = (await q("SELECT account_id FROM support_threads WHERE id = $1", [id])).rows[0];
    if (!t) return fail(reply, 404, "NOT_FOUND");
    await q("INSERT INTO support_messages (thread_id, author, body) VALUES ($1,'support',$2)", [id, b.body]);
    await q("UPDATE support_threads SET updated_at = now(), status = 'open' WHERE id = $1", [id]);
    await notify(t.account_id, "support", "Support replied", b.body.slice(0, 120), "/app#/messages");
    return { ok: true };
  });

  // ------------------------------------------------------------------ lifecycle: deactivate and delete (password confirmed)

  app.post("/v1/account/deactivate", authRoute, async (req, reply) => {
    const s = await requireAccount(req, reply);
    if (!s) return;
    const b = parse(z.object({ password: z.string().max(200) }).strict(), req.body, reply);
    if (!b || !(await confirmPassword(s.a, b.password, reply))) return;
    await q("UPDATE accounts SET deactivated_at = now() WHERE id = $1", [s.a.id]);
    await q("DELETE FROM account_sessions WHERE account_id = $1", [s.a.id]);
    await activity(s.a.id, "deactivate", "Account deactivated");
    clearCookie(req, reply, COOKIE);
    return { ok: true, note: "Deactivated. Your data is kept and API keys stop working. Log in to reactivate." };
  });

  app.post("/v1/account/delete", authRoute, async (req, reply) => {
    const s = await requireAccount(req, reply);
    if (!s) return;
    const b = parse(z.object({ password: z.string().max(200) }).strict(), req.body, reply);
    if (!b || !(await confirmPassword(s.a, b.password, reply))) return;
    const r = await ctx.submit({ type: "DeleteUser", userId: s.a.user_id }).catch(() => null);
    if (!r || !r.ok) return fail(reply, 503, "UNAVAILABLE", "could not delete the trading account; nothing was removed");
    keys.remove(s.a.user_id);
    await q("DELETE FROM dev_emails WHERE lower(to_email) = lower($1)", [s.a.email]);
    await q("DELETE FROM accounts WHERE id = $1", [s.a.id]); // cascades sessions, keys, tokens, cards, invoices, notifications, threads
    clearCookie(req, reply, COOKIE);
    return { deleted: true, note: "Account, sign-in, keys and messages removed. Past trades stay in the ledger under an anonymous id so market totals do not change." };
  });

  // ------------------------------------------------------------------ dev outbox

  if (devOutbox) {
    app.get("/v1/dev/outbox", async (req) => {
      const to = String((req.query as { to?: string }).to ?? "");
      const r = to
        ? await q("SELECT id::int, to_email, subject, body, link, created_at FROM dev_emails WHERE lower(to_email) = lower($1) ORDER BY id DESC LIMIT 20", [to])
        : await q("SELECT id::int, to_email, subject, body, link, created_at FROM dev_emails ORDER BY id DESC LIMIT 20");
      return { emails: r.rows };
    });
  }

  return { resolve, guard, record, bindPrincipal, resetLimits: () => limiter };
}
