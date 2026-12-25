/**
 * Foretell HTTP API (v1). SIMULATION: points with no cash value. There is deliberately no route
 * that deposits money, withdraws, cashes out or transfers points to another account (INV-8).
 */
import { existsSync } from "node:fs";
import fastifyRateLimit from "@fastify/rate-limit";
import fastifyStatic from "@fastify/static";
import {
  agoraEntries,
  analytics,
  checkForetell,
  createSources,
  describeRule,
  DOMAINS,
  domainSummaries,
  filterDirectory,
  isDomainId,
  outcomeOf,
  parseDirectoryQuery,
  portfolio,
  recompute,
  ruleHash,
  scoreForecasters,
  STARTER_GRANT,
  verifyChain,
  type Contract,
  type FCommand,
  type FixtureFault,
  type FResult,
  type Foretell,
  type SourceSet,
  FIXTURE_FAULTS,
} from "@foretell/core";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import type pg from "pg";
import { z } from "zod";
import { hashKey, KeyRing, newApiKey, newUserId, safeEqual, type Principal } from "../auth.js";
import { registerAccountRoutes, type AccountOptions } from "../account/routes.js";
import { LogStore } from "../db/store.js";
import { Scheduler, type SchedulerOptions } from "../scheduler.js";
import { Writer, type WriterOptions } from "../writer.js";

export interface AppOptions {
  pool: pg.Pool;
  adminToken?: string;
  rateLimitPerMinute?: number;
  accountsPerHourPerIp?: number;
  /** Account-flow options (OAuth providers, app URL, auth rate limit). */
  account?: AccountOptions;
  writer?: WriterOptions;
  sources?: SourceSet;
  scheduler?: SchedulerOptions & { everyMs?: number };
  webRoot?: string;
  logger?: boolean;
}

export interface App {
  fastify: FastifyInstance;
  writer: Writer;
  scheduler: Scheduler;
  sources: SourceSet;
  keys: KeyRing;
  close(): Promise<void>;
}

/** Deep-convert bigints (from engine views) to numbers. All amounts here are far below 2^53. */
export function plain<T>(v: T): unknown {
  return JSON.parse(JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? Number(x) : x)));
}

const STATUS: Record<string, number> = {
  USER_NOT_FOUND: 404,
  CONTRACT_NOT_FOUND: 404,
  DISPUTE_NOT_FOUND: 404,
  ORDER_NOT_FOUND: 404,
  INSUFFICIENT_FUNDS: 422,
  NO_LIQUIDITY: 422,
};
const httpStatus = (code: string | null) => (code === null ? 200 : (STATUS[code] ?? (code.startsWith("INVALID") ? 400 : 409)));

const Id = z.string().regex(/^C[1-9][0-9]{0,8}$/);
const TradeBody = z
  .object({
    outcome: z.enum(["YES", "NO"]),
    side: z.enum(["buy", "sell"]),
    type: z.enum(["limit", "market"]).default("limit"),
    price: z.number().int().min(1).max(99).optional(),
    quantity: z.number().int().min(1).max(100_000),
    tif: z.enum(["GTC", "IOC"]).optional(),
    clientOrderId: z.string().regex(/^[A-Za-z0-9_.:-]{1,64}$/),
  })
  .strict();
const PairsBody = z.object({ pairs: z.number().int().min(1).max(100_000) }).strict();

export async function buildApp(opts: AppOptions): Promise<App> {
  const store = new LogStore(opts.pool);
  const writer = await Writer.open(store, opts.writer);
  const sources = opts.sources ?? createSources();
  const scheduler = new Scheduler(writer, sources, opts.scheduler);
  const keys = new KeyRing(opts.pool);
  await keys.load();
  const now = () => writer.now();
  const m = (): Foretell => writer.machine;

  const app = Fastify({ logger: opts.logger ?? false, bodyLimit: 64 * 1024 });
  await app.register(fastifyRateLimit, { max: opts.rateLimitPerMinute ?? 600, timeWindow: "1 minute" });

  app.addHook("onSend", async (_req, reply, payload) => {
    reply.header("x-simulation", "points-only; no cash value");
    reply.header("x-content-type-options", "nosniff");
    return payload;
  });

  const fail = (reply: FastifyReply, status: number, code: string, detail?: string) => reply.code(status).send({ error: code, detail: detail ?? null });

  function parse<T>(schema: z.ZodType<T>, v: unknown, reply: FastifyReply): T | null {
    const r = schema.safeParse(v);
    if (r.success) return r.data;
    void fail(reply, 400, "INVALID_REQUEST", r.error.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`).join("; "));
    return null;
  }

  /** Placeholder until the account module is registered below (it needs `fail`, `parse` and `run` first). */
  let accountResolve: (req: FastifyRequest) => Promise<{ p: Principal } | { gate: { status: number; code: string; detail: string } } | null> = async () => null;

  /** Demo key (Bearer ftsim_ from POST /v1/accounts), account API key (Bearer), or session cookie. */
  async function principal(req: FastifyRequest, reply: FastifyReply): Promise<Principal | null> {
    const h = req.headers.authorization;
    const demo = keys.resolve(h?.startsWith("Bearer ") ? h.slice(7) : undefined);
    if (demo) return { ...demo, via: "demo" };
    const r = await accountResolve(req);
    if (r && "p" in r) return r.p;
    if (r && "gate" in r) {
      void fail(reply, r.gate.status, r.gate.code, r.gate.detail);
      return null;
    }
    void fail(reply, 401, "UNAUTHORIZED", "send Authorization: Bearer <api key>, or sign in (demo accounts: POST /v1/accounts)");
    return null;
  }

  function admin(req: FastifyRequest, reply: FastifyReply): boolean {
    const t = req.headers["x-admin-token"];
    const ok = !!opts.adminToken && typeof t === "string" && safeEqual(t, opts.adminToken);
    if (!ok) void fail(reply, 403, "FORBIDDEN", "curator token required");
    return ok;
  }

  async function run(reply: FastifyReply, cmd: FCommand, ok = 200, extra?: Parameters<Writer["submit"]>[1]): Promise<FResult | null> {
    let r: FResult;
    try {
      r = await writer.submit(cmd, extra);
    } catch (e) {
      void fail(reply, 503, "UNAVAILABLE", (e as Error).message);
      return null;
    }
    if (!r.ok) {
      void fail(reply, httpStatus(r.code), r.code ?? "REJECTED", r.detail ?? undefined);
      return null;
    }
    reply.code(ok);
    return r;
  }

  function contractView(c: Contract, detail = false) {
    const t = now();
    const a = c.publishedAt !== null ? analytics(m(), c.id, t, detail ? 500 : 0) : null;
    const base = {
      id: c.id,
      question: c.spec.question,
      status: c.status,
      rule: c.spec.rule,
      ruleText: describeRule(c.spec.rule),
      ruleHash: ruleHash(c.spec.rule),
      source: c.spec.rule.source,
      sourceTerms: sources.get(c.spec.rule.source).terms,
      sourceUrl: sources.get(c.spec.rule.source).requestUrl(c.spec.rule),
      initialProbability: c.spec.initialProbability,
      createdAt: c.createdAt,
      publishedAt: c.publishedAt,
      closeAt: c.spec.closeAt,
      finalityUntil: c.finalityUntil,
      resolveDeadline: c.resolveDeadline,
      disputeUntil: c.disputeUntil,
      frozenAt: c.frozenAt,
      frozenRuleHash: c.frozenRuleHash,
      attempts: c.attempts,
      lastAttemptError: c.lastAttemptError,
      resolution: c.resolution,
      settlement: c.settlement,
      market: a && {
        probability: a.probability,
        thin: a.thin,
        bestBid: a.bestBid,
        bestAsk: a.bestAsk,
        spread: a.spread,
        mid: a.mid,
        lastYesPrice: a.lastYesPrice,
        volume: a.volume,
        depth: a.depth,
        collateral: m().escrow(c.id),
        pairs: m().supply(c.id, "YES"),
      },
    };
    if (!detail) return base;
    return {
      ...base,
      books: a && { yes: a.yesBook, no: a.noBook, combined: a.combined },
      history: a?.history ?? [],
      disputes: m()
        .disputes(c.id)
        .map((d) => ({ ...d, openedByName: keys.name(d.openedBy) })),
    };
  }

  // ------------------------------------------------------------------ health and meta

  app.get("/v1/health", async () => ({
    ok: true,
    simulation: true,
    currency: "points with no cash value",
    seq: m().seq,
    queue: writer.queueDepth,
    recovery: writer.lastRecovery,
  }));

  app.get("/v1/stats", async () => {
    const cs = m().contracts();
    const by = (s: string) => cs.filter((c) => c.status === s).length;
    const finished = cs.filter((c) => c.settlement);
    const resolvedOnce = cs.filter((c) => c.resolution);
    const lat = scheduler.metrics.resolutionLatencyMs;
    return {
      contracts: Object.fromEntries(["DRAFT", "OPEN", "CLOSED", "RESOLVING", "RESOLVED", "DISPUTED", "SETTLED", "VOID"].map((s) => [s, by(s)])),
      voidRate: finished.length ? finished.filter((c) => c.settlement!.kind === "void").length / finished.length : null,
      disputeRate: resolvedOnce.length ? new Set(m().disputes().map((d) => d.contractId)).size / resolvedOnce.length : null,
      adapter: { calls: scheduler.metrics.adapterCalls, failures: scheduler.metrics.adapterFailures, failureRate: scheduler.metrics.adapterCalls ? scheduler.metrics.adapterFailures / scheduler.metrics.adapterCalls : null },
      resolutionLatencyMs: { count: lat.length, mean: lat.length ? Math.round(lat.reduce((a, b) => a + b, 0) / lat.length) : null },
      writer: writer.metrics,
    };
  });

  // ------------------------------------------------------------------ accounts (demo, points only)

  app.post(
    "/v1/accounts",
    { config: { rateLimit: { max: opts.accountsPerHourPerIp ?? 30, timeWindow: "1 hour" } } },
    async (req, reply) => {
      const body = parse(z.object({ name: z.string().trim().min(1).max(40) }).strict(), req.body ?? {}, reply);
      if (!body) return;
      const userId = newUserId();
      const apiKey = newApiKey();
      const h = hashKey(apiKey);
      const r = await run(reply, { type: "RegisterUser", userId, kind: "human", grant: STARTER_GRANT }, 201, { user: { name: body.name, apiKeyHash: h } });
      if (!r) return;
      keys.add(h, { userId, name: body.name, kind: "human" });
      return { userId, name: body.name, apiKey, grant: STARTER_GRANT, note: "Demo account. Points are simulated and have no cash value. The key is shown once." };
    },
  );

  app.get("/v1/me", async (req, reply) => {
    const p = await principal(req, reply);
    if (!p) return;
    return plain({ user: { id: p.userId, name: p.name }, portfolio: portfolio(m(), p.userId, now()), orders: m().openOrders(p.userId) });
  });

  /** Account deletion: removes the display name and key; ledger totals are untouched. */
  app.delete("/v1/me", async (req, reply) => {
    const p = await principal(req, reply);
    if (!p) return;
    if (p.accountId) return fail(reply, 403, "PASSWORD_REQUIRED", "email accounts are deleted with POST /v1/account/delete, which asks for your password");
    const r = await run(reply, { type: "DeleteUser", userId: p.userId });
    if (!r) return;
    keys.remove(p.userId);
    return { deleted: true, note: "Display name and API key removed. Ledger entries stay, under a pseudonymous id, so totals are unchanged." };
  });

  // ------------------------------------------------------------------ email accounts (identity outside the event log)

  const accounts = registerAccountRoutes({
    app,
    pool: opts.pool,
    keys,
    m,
    submit: (cmd, extra) => writer.submit(cmd, extra),
    fail,
    parse,
    admin,
    plain,
    accountsPerHourPerIp: opts.accountsPerHourPerIp ?? 30,
    opts: opts.account ?? {},
  });
  accountResolve = accounts.resolve;
  accounts.bindPrincipal(principal);

  // ------------------------------------------------------------------ Charter: contracts

  app.get("/v1/contracts", async (req) => {
    const q = req.query as { status?: string };
    const list = m()
      .contracts()
      .filter((c) => (q.status ? c.status === q.status : c.status !== "DRAFT"))
      .sort((a, b) => a.spec.closeAt - b.spec.closeAt || a.id.localeCompare(b.id));
    return plain({ contracts: list.map((c) => contractView(c)) });
  });

  // ------------------------------------------------------------------ Agora: every domain in one directory
  // Read-only. Trading, minting and disputes use the contract routes below for every domain.

  app.get("/v1/agora/domains", async () => plain({ domains: domainSummaries(agoraEntries(m(), now())) }));

  app.get("/v1/agora", async (req, reply) => {
    const parsed = parseDirectoryQuery(req.query as Record<string, unknown>);
    if (!parsed.ok) return fail(reply, 400, "INVALID_REQUEST", parsed.error);
    const entries = filterDirectory(agoraEntries(m(), now()), parsed.query);
    return plain({ query: parsed.query, count: entries.length, entries });
  });

  app.get("/v1/agora/domains/:domain", async (req, reply) => {
    const domain = (req.params as { domain: string }).domain;
    if (!isDomainId(domain)) return fail(reply, 404, "DOMAIN_NOT_FOUND", `no domain "${domain}"`);
    const parsed = parseDirectoryQuery({ ...(req.query as Record<string, unknown>), domain });
    if (!parsed.ok) return fail(reply, 400, "INVALID_REQUEST", parsed.error);
    const all = agoraEntries(m(), now());
    const summary = domainSummaries(all).find((d) => d.id === domain)!;
    const entries = filterDirectory(all, parsed.query);
    return plain({ domain: summary, info: DOMAINS[domain], query: parsed.query, count: entries.length, entries });
  });

  app.post("/v1/contracts", async (req, reply) => {
    if (!admin(req, reply)) return;
    const body = parse(z.object({ spec: z.unknown(), publish: z.boolean().default(true) }).strict(), req.body, reply);
    if (!body) return;
    const r = await run(reply, { type: "CreateContract", createdBy: "curator", spec: body.spec }, 201);
    if (!r) return;
    const id = r.data.contractId as string;
    if (body.publish) {
      const p = await run(reply, { type: "PublishContract", contractId: id }, 201);
      if (!p) return;
    }
    return plain(contractView(m().contract(id)!, true));
  });

  app.patch("/v1/contracts/:id", async (req, reply) => {
    if (!admin(req, reply)) return;
    const id = parse(Id, (req.params as { id: string }).id, reply);
    const body = id && parse(z.object({ spec: z.unknown() }).strict(), req.body, reply);
    if (!id || !body) return;
    const r = await run(reply, { type: "EditContract", contractId: id, spec: body.spec });
    if (!r) return;
    return plain(contractView(m().contract(id)!, true));
  });

  app.post("/v1/contracts/:id/publish", async (req, reply) => {
    if (!admin(req, reply)) return;
    const id = parse(Id, (req.params as { id: string }).id, reply);
    if (!id || !(await run(reply, { type: "PublishContract", contractId: id }))) return;
    return plain(contractView(m().contract(id)!, true));
  });

  app.post("/v1/contracts/:id/void", async (req, reply) => {
    if (!admin(req, reply)) return;
    const id = parse(Id, (req.params as { id: string }).id, reply);
    const body = id && parse(z.object({ reason: z.string().min(3).max(300) }).strict(), req.body, reply);
    if (!id || !body) return;
    if (!(await run(reply, { type: "Void", contractId: id, reason: body.reason, by: "admin" }))) return;
    return plain(contractView(m().contract(id)!, true));
  });

  app.get("/v1/contracts/:id", async (req, reply) => {
    const id = parse(Id, (req.params as { id: string }).id, reply);
    if (!id) return;
    const c = m().contract(id);
    if (!c) return fail(reply, 404, "CONTRACT_NOT_FOUND");
    return plain(contractView(c, true));
  });

  app.get("/v1/contracts/:id/book", async (req, reply) => {
    const id = parse(Id, (req.params as { id: string }).id, reply);
    if (!id) return;
    const c = m().contract(id);
    if (!c || c.publishedAt === null) return fail(reply, 404, "CONTRACT_NOT_FOUND");
    return plain(analytics(m(), id, now()));
  });

  app.get("/v1/contracts/:id/trades", async (req, reply) => {
    const id = parse(Id, (req.params as { id: string }).id, reply);
    if (!id) return;
    if (!m().contract(id)) return fail(reply, 404, "CONTRACT_NOT_FOUND");
    const t = m().trades(id);
    return { trades: t.slice(-200).reverse() };
  });

  // ------------------------------------------------------------------ trading

  app.post("/v1/contracts/:id/trade", async (req, reply) => {
    const p = await principal(req, reply);
    const id = p && parse(Id, (req.params as { id: string }).id, reply);
    const b = id && parse(TradeBody, req.body, reply);
    if (!p || !id || !b) return;
    const gate = await accounts.guard(p, "orders");
    if (gate) return fail(reply, gate.status, gate.code, gate.detail);
    const r = await run(reply, {
      type: "PlaceOrder",
      userId: p.userId,
      contractId: id,
      outcome: b.outcome,
      side: b.side,
      orderType: b.type,
      tif: b.tif ?? (b.type === "market" ? "IOC" : "GTC"),
      price: b.type === "limit" ? (b.price ?? null) : null,
      qty: b.quantity,
      clientOrderId: b.clientOrderId,
    }, 201);
    if (!r) return;
    if (r.duplicate) reply.code(200);
    else await accounts.record(p, "orders");
    return plain({ order: r.data.order, duplicate: r.duplicate });
  });

  for (const kind of ["mint", "merge"] as const) {
    app.post(`/v1/contracts/:id/${kind}`, async (req, reply) => {
      const p = await principal(req, reply);
      const id = p && parse(Id, (req.params as { id: string }).id, reply);
      const b = id && parse(PairsBody, req.body, reply);
      if (!p || !id || !b) return;
      const r = await run(reply, { type: kind === "mint" ? "Mint" : "Merge", userId: p.userId, contractId: id, pairs: b.pairs });
      if (!r) return;
      return r.data;
    });
  }

  app.get("/v1/orders", async (req, reply) => {
    const p = await principal(req, reply);
    if (!p) return;
    return plain({ orders: m().openOrders(p.userId) });
  });

  app.delete("/v1/orders/:orderId", async (req, reply) => {
    const p = await principal(req, reply);
    const orderId = p && parse(z.coerce.number().int().positive(), (req.params as { orderId: string }).orderId, reply);
    if (!p || !orderId) return;
    const r = await run(reply, { type: "CancelOrder", userId: p.userId, orderId });
    if (!r) return;
    return plain(r.data);
  });

  // ------------------------------------------------------------------ Verdict: resolution, evidence, disputes

  app.get("/v1/contracts/:id/resolution", async (req, reply) => {
    const id = parse(Id, (req.params as { id: string }).id, reply);
    if (!id) return;
    const c = m().contract(id);
    if (!c) return fail(reply, 404, "CONTRACT_NOT_FOUND");
    const rows = await opts.pool.query<{
      id: string;
      ok: boolean;
      url: string;
      payload_hash: string | null;
      payload: string | null;
      value: number | null;
      retrieved_at: string;
      error_code: string | null;
      error_detail: string | null;
    }>("SELECT id, ok, url, payload_hash, payload, value, retrieved_at, error_code, error_detail FROM evidence WHERE contract_id = $1 ORDER BY id", [id]);
    const attempts = rows.rows.map((r) => ({
      id: Number(r.id),
      ok: r.ok,
      url: r.url,
      payloadHash: r.payload_hash,
      payloadBytes: r.payload ? Buffer.byteLength(r.payload) : null,
      value: r.value,
      retrievedAt: Number(r.retrieved_at),
      error: r.error_code ? `${r.error_code}: ${r.error_detail ?? ""}` : null,
    }));
    // NFR-1: re-derive the outcome from the stored payload with the frozen rule.
    let verification = null;
    const res = c.resolution;
    const used = res ? rows.rows.find((r) => r.ok && r.payload_hash === res.payloadHash) : undefined;
    if (res && used?.payload) {
      const v = recompute(c.spec.rule, used.payload, res.payloadHash);
      verification = {
        hashMatches: v.hashMatches,
        recomputedValue: v.value,
        recomputedOutcome: v.value === null ? null : outcomeOf(c.spec.rule, v.value),
        matchesRecorded: v.hashMatches && v.value === res.value && v.value !== null && outcomeOf(c.spec.rule, v.value) === res.outcome,
      };
    }
    return plain({ contractId: id, status: c.status, finalityUntil: c.finalityUntil, resolution: res, disputeUntil: c.disputeUntil, settlement: c.settlement, verification, attempts });
  });

  app.get("/v1/contracts/:id/evidence/:eid/payload", async (req, reply) => {
    const { id, eid } = req.params as { id: string; eid: string };
    const r = await opts.pool.query<{ payload: string | null }>("SELECT payload FROM evidence WHERE contract_id = $1 AND id = $2", [id, Number(eid) || 0]);
    const payload = r.rows[0]?.payload;
    if (!payload) return fail(reply, 404, "EVIDENCE_NOT_FOUND");
    reply.type("application/json");
    return payload;
  });

  app.post("/v1/contracts/:id/disputes", async (req, reply) => {
    const p = await principal(req, reply);
    const id = p && parse(Id, (req.params as { id: string }).id, reply);
    const b = id && parse(z.object({ reason: z.string().trim().min(10).max(1000) }).strict(), req.body, reply);
    if (!p || !id || !b) return;
    const r = await run(reply, { type: "OpenDispute", contractId: id, userId: p.userId, reason: b.reason }, 201);
    if (!r) return;
    return plain(r.data);
  });

  app.get("/v1/disputes", async () => plain({ disputes: m().disputes().map((d) => ({ ...d, openedByName: keys.name(d.openedBy) })) }));

  app.post("/v1/disputes/:did/decision", async (req, reply) => {
    if (!admin(req, reply)) return;
    const did = parse(z.coerce.number().int().positive(), (req.params as { did: string }).did, reply);
    const b = did && parse(z.object({ decision: z.enum(["uphold", "void"]), note: z.string().max(1000).default("") }).strict(), req.body, reply);
    if (!did || !b) return;
    const r = await run(reply, { type: "DecideDispute", disputeId: did, decision: b.decision, reviewer: "curator", note: b.note });
    if (!r) return;
    return plain(r.data);
  });

  // ------------------------------------------------------------------ forecasts and scoring (INV-7)

  app.post("/v1/contracts/:id/forecasts", async (req, reply) => {
    const p = await principal(req, reply);
    const id = p && parse(Id, (req.params as { id: string }).id, reply);
    const b = id && parse(z.object({ probability: z.number().int().min(0).max(100) }).strict(), req.body, reply);
    if (!p || !id || !b) return;
    const gate = await accounts.guard(p, "forecasts");
    if (gate) return fail(reply, gate.status, gate.code, gate.detail);
    const r = await run(reply, { type: "Forecast", userId: p.userId, contractId: id, probability: b.probability }, 201);
    if (!r) return;
    await accounts.record(p, "forecasts");
    return plain(r.data);
  });

  /** Verifies the chain as STORED in Postgres, so out-of-band edits to the table are caught. */
  app.get("/v1/forecasts/verify", async () => {
    const rows = await opts.pool.query<{ id: string; user_id: string; contract_id: string; probability: number; created_at: string; prev_hash: string; signature_hash: string }>(
      "SELECT id, user_id, contract_id, probability, created_at, prev_hash, signature_hash FROM forecasts ORDER BY id",
    );
    const chain = rows.rows.map((r) => ({ id: Number(r.id), userId: r.user_id, contractId: r.contract_id, probability: r.probability, ts: Number(r.created_at), prevHash: r.prev_hash, hash: r.signature_hash }));
    const stored = verifyChain(chain);
    const live = verifyChain(m().forecasts());
    return { stored, live: { ok: live.ok, head: live.head, length: live.length }, headsMatch: stored.head === live.head };
  });

  app.get("/v1/scoreboard", async () => {
    const scored = m()
      .contracts()
      .filter((c) => c.settlement?.kind === "settle" && c.resolution)
      .map((c) => ({ id: c.id, closeAt: c.spec.closeAt, outcome: c.resolution!.outcome }));
    const board = scoreForecasters(m().forecasts(), scored).map((s) => ({ ...s, name: keys.name(s.userId) }));
    return { scoredContracts: scored.length, forecasts: m().forecasts().length, board };
  });

  app.get("/v1/events", async (req) => {
    const q = req.query as { after?: string; contractId?: string; limit?: string };
    const after = Number(q.after ?? 0) || 0;
    const limit = Math.min(500, Number(q.limit ?? 100) || 100);
    const r = await opts.pool.query(
      q.contractId
        ? "SELECT event_seq, command_seq, contract_id, type, payload, ts_ms FROM events WHERE event_seq > $1 AND contract_id = $3 ORDER BY event_seq LIMIT $2"
        : "SELECT event_seq, command_seq, contract_id, type, payload, ts_ms FROM events WHERE event_seq > $1 ORDER BY event_seq LIMIT $2",
      q.contractId ? [after, limit, q.contractId] : [after, limit],
    );
    return { events: r.rows.map((e) => ({ eventSeq: Number(e.event_seq), seq: Number(e.command_seq), contractId: e.contract_id, type: e.type, data: e.payload, ts: Number(e.ts_ms) })) };
  });

  // ------------------------------------------------------------------ operations

  app.post("/v1/admin/tick", async (req, reply) => {
    if (!admin(req, reply)) return;
    return scheduler.tick();
  });

  app.post("/v1/admin/fixture-fault", async (req, reply) => {
    if (!admin(req, reply)) return;
    const b = parse(z.object({ dataset: z.string().min(1).max(32), fault: z.enum(FIXTURE_FAULTS as [FixtureFault, ...FixtureFault[]]) }).strict(), req.body, reply);
    if (!b) return;
    sources.fixture.setFault(b.dataset, b.fault);
    sources.weather.setFault(b.dataset, b.fault);
    sources.hydro.setFault(b.dataset, b.fault);
    return { dataset: b.dataset, fault: b.fault };
  });

  app.get("/v1/admin/invariants", async () => {
    const violations = await writer.atCommitted((mm) => checkForetell(mm));
    const db = await store.dbChecks();
    const ok = violations.length === 0 && db.unbalancedTransactions === 0 && db.escrowMismatches.length === 0 && db.settlementMismatches === 0;
    return { ok, violations, db, seq: m().seq, stateHash: m().ex.stateHash() };
  });

  // ------------------------------------------------------------------ web (landing at /, app at /app)

  if (opts.webRoot && existsSync(opts.webRoot)) {
    await app.register(fastifyStatic, { root: opts.webRoot, index: ["index.html"], wildcard: true });
    app.get("/app", (_req, reply) => reply.sendFile("app.html"));
  }

  if (opts.scheduler?.everyMs) scheduler.start(opts.scheduler.everyMs);

  return {
    fastify: app,
    writer,
    scheduler,
    sources,
    keys,
    async close() {
      await scheduler.stop();
      await app.close();
      await writer.close();
    },
  };
}
