/**
 * End-to-end over HTTP + Postgres: publish -> quote -> trade -> close -> finality -> resolve with
 * evidence -> dispute window -> settle (once). Fake clock; offline fixture source.
 */
import type { InjectOptions } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { HOUR, MINUTE, STARTER_GRANT } from "@foretell/core";
import type { Pool } from "../src/db/pool.js";
import type { App } from "../src/http/app.js";
import { ADMIN, Clock, coid, createContract, freshPool, newAccount, spec, startApp, T0 } from "./helpers.js";

let pool: Pool;
let app: App;
const clock = new Clock();
const inject = (o: InjectOptions) => app.fastify.inject(o);

beforeAll(async () => {
  pool = await freshPool();
  app = await startApp(pool, clock);
});
afterAll(async () => {
  await app.close();
  await pool.end();
});

describe("full lifecycle over the API", () => {
  let id: string;
  let ann: Awaited<ReturnType<typeof newAccount>>;
  let ben: Awaited<ReturnType<typeof newAccount>>;

  it("FR-1: the curator publishes a validated contract; bad ones are refused with reasons", async () => {
    const bad = await inject({ method: "POST", url: "/v1/contracts", headers: ADMIN, payload: { spec: spec({ question: "Will the election be decided by a landslide?" }) } });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().detail).toMatch(/political term/);
    const anon = await inject({ method: "POST", url: "/v1/contracts", payload: { spec: spec() } });
    expect(anon.statusCode).toBe(403);
    id = await createContract(app);
    const c = (await inject({ url: `/v1/contracts/${id}` })).json();
    expect(c).toMatchObject({ status: "OPEN", source: "fixture.quakes", frozenAt: null });
    expect(c.ruleText).toMatch(/^Resolves YES if/);
  });

  it("accounts get a points grant (no cash value) and the bot quotes both books", async () => {
    ann = await newAccount(app, "Ann");
    ben = await newAccount(app, "Ben");
    const me = (await inject({ url: "/v1/me", headers: ann.auth })).json();
    expect(me.portfolio.points.available).toBe(STARTER_GRANT);
    const tick = (await inject({ method: "POST", url: "/v1/admin/tick", headers: ADMIN })).json();
    expect(tick.quoted).toContain(id);
    const c = (await inject({ url: `/v1/contracts/${id}` })).json();
    expect(c.market).toMatchObject({ bestBid: 48, bestAsk: 52, spread: 4, probability: 0.5, thin: false });
    expect(c.frozenAt).not.toBeNull(); // the bot's first quote froze the terms
  });

  it("FR-2: trade YES and NO on the P2 book, mint and merge complete sets, idempotent retries", async () => {
    const order = { outcome: "YES", side: "buy", type: "limit", price: 55, quantity: 10, tif: "IOC", clientOrderId: coid() };
    const r = await inject({ method: "POST", url: `/v1/contracts/${id}/trade`, headers: ann.auth, payload: order });
    expect(r.statusCode).toBe(201);
    expect(r.json().order).toMatchObject({ state: "FILLED", filled: 10 });
    const again = await inject({ method: "POST", url: `/v1/contracts/${id}/trade`, headers: ann.auth, payload: order });
    expect(again.statusCode).toBe(200);
    expect(again.json().duplicate).toBe(true);
    const no = await inject({ method: "POST", url: `/v1/contracts/${id}/trade`, headers: ben.auth, payload: { outcome: "NO", side: "buy", type: "market", quantity: 5, clientOrderId: coid() } });
    expect(no.json().order.state).toBe("FILLED");
    expect((await inject({ method: "POST", url: `/v1/contracts/${id}/mint`, headers: ben.auth, payload: { pairs: 4 } })).statusCode).toBe(200);
    expect((await inject({ method: "POST", url: `/v1/contracts/${id}/merge`, headers: ben.auth, payload: { pairs: 2 } })).statusCode).toBe(200);
    const bad = await inject({ method: "POST", url: `/v1/contracts/${id}/trade`, headers: ben.auth, payload: { ...order, price: 100, clientOrderId: coid() } });
    expect(bad.statusCode).toBe(400);
    const pos = (await inject({ url: "/v1/me", headers: ann.auth })).json().portfolio.positions[0];
    expect(pos).toMatchObject({ contractId: id, yes: 10, no: 0, spent: 520, payoffIfYes: 1000 });
  });

  it("INV-5: editing the rule after the first trade is refused (API and database)", async () => {
    const r = await inject({ method: "PATCH", url: `/v1/contracts/${id}`, headers: ADMIN, payload: { spec: spec({}, { threshold: 5 }) } });
    expect(r.statusCode).toBe(409);
    expect(r.json().error).toBe("CONTRACT_FROZEN");
    await expect(pool.query(`UPDATE contracts SET rule_json = '{"threshold":5}' WHERE id = $1`, [id])).rejects.toThrow(/frozen \(INV-5\)/);
  });

  it("FR-6 forecasts are stamped by the server and hash-chained", async () => {
    const f = await inject({ method: "POST", url: `/v1/contracts/${id}/forecasts`, headers: ann.auth, payload: { probability: 80 } });
    expect(f.statusCode).toBe(201);
    expect(f.json().forecast.ts).toBe(clock.t);
    await inject({ method: "POST", url: `/v1/contracts/${id}/forecasts`, headers: ben.auth, payload: { probability: 20 } });
    const v = (await inject({ url: "/v1/forecasts/verify" })).json();
    expect(v.stored).toMatchObject({ ok: true, length: 2 });
    expect(v.headsMatch).toBe(true);
  });

  it("INV-4: no trading after close; closing cancels the book", async () => {
    clock.set(T0 + HOUR);
    const late = await inject({ method: "POST", url: `/v1/contracts/${id}/trade`, headers: ann.auth, payload: { outcome: "YES", side: "buy", type: "limit", price: 60, quantity: 1, clientOrderId: coid() } });
    expect(late.statusCode).toBe(409);
    expect(late.json().error).toBe("TRADING_CLOSED");
    const lateForecast = await inject({ method: "POST", url: `/v1/contracts/${id}/forecasts`, headers: ann.auth, payload: { probability: 99 } });
    expect(lateForecast.statusCode).toBe(409);
    const t = (await inject({ method: "POST", url: "/v1/admin/tick", headers: ADMIN })).json();
    expect(t.closed).toContain(id);
    expect((await inject({ url: `/v1/contracts/${id}/book` })).json().combined).toEqual({ bids: [], asks: [] });
  });

  it("INV-4: no resolution before finality; FR-3 automatic resolution after it, with evidence (INV-6, NFR-1)", async () => {
    clock.set(T0 + HOUR + 10 * MINUTE - 1);
    const early = (await inject({ method: "POST", url: "/v1/admin/tick", headers: ADMIN })).json();
    expect(early.started).toEqual([]);
    expect((await inject({ url: `/v1/contracts/${id}` })).json().status).toBe("CLOSED");
    clock.set(T0 + HOUR + 10 * MINUTE);
    const t = (await inject({ method: "POST", url: "/v1/admin/tick", headers: ADMIN })).json();
    expect(t.started).toContain(id);
    expect(t.resolved).toContain(id);
    const res = (await inject({ url: `/v1/contracts/${id}/resolution` })).json();
    expect(res.resolution).toMatchObject({ source: "fixture.quakes", retrievedAt: T0 + HOUR + 10 * MINUTE });
    expect(res.resolution.payloadHash).toMatch(/^[0-9a-f]{64}$/);
    expect(res.resolution.url).toMatch(/^fixture:\/\/quakes\/query\?/);
    expect(res.verification).toMatchObject({ hashMatches: true, matchesRecorded: true });
    expect(res.attempts).toHaveLength(1);
    const payload = await inject({ url: `/v1/contracts/${id}/evidence/${res.attempts[0].id}/payload` });
    expect(payload.json().type).toBe("FeatureCollection");
    const row = await pool.query("SELECT count(*)::int AS n FROM resolutions WHERE contract_id = $1", [id]);
    expect(row.rows[0].n).toBe(1);
  });

  it("FR-4: a dispute in the window blocks settlement until the curator decides", async () => {
    const c = (await inject({ url: `/v1/contracts/${id}` })).json();
    const d = await inject({ method: "POST", url: `/v1/contracts/${id}/disputes`, headers: ben.auth, payload: { reason: "I think the read missed a late catalogue entry." } });
    expect(d.statusCode).toBe(201);
    clock.set(c.disputeUntil + 1);
    const t = (await inject({ method: "POST", url: "/v1/admin/tick", headers: ADMIN })).json();
    expect(t.settled).toEqual([]);
    expect((await inject({ url: `/v1/contracts/${id}` })).json().status).toBe("DISPUTED");
    const did = d.json().dispute.id;
    const notAdmin = await inject({ method: "POST", url: `/v1/disputes/${did}/decision`, headers: ben.auth, payload: { decision: "void" } });
    expect(notAdmin.statusCode).toBe(403);
    const dec = await inject({ method: "POST", url: `/v1/disputes/${did}/decision`, headers: ADMIN, payload: { decision: "uphold", note: "payload re-checked" } });
    expect(dec.json().status).toBe("RESOLVED");
  });

  it("FR-5 / INV-2 / INV-3: settles once, winners get 1 point per share, duplicate triggers change nothing", async () => {
    const before = (await inject({ url: "/v1/me", headers: ann.auth })).json().portfolio.points.available;
    const [a, b, c] = await Promise.all([
      inject({ method: "POST", url: "/v1/admin/tick", headers: ADMIN }),
      inject({ method: "POST", url: "/v1/admin/tick", headers: ADMIN }),
      app.writer.submit({ type: "Settle", contractId: id }),
    ]);
    void a;
    void b;
    expect(c.ok).toBe(true);
    await app.writer.submit({ type: "Settle", contractId: id });
    await inject({ method: "POST", url: "/v1/admin/tick", headers: ADMIN });
    const k = (await inject({ url: `/v1/contracts/${id}` })).json();
    expect(k.status).toBe("SETTLED");
    expect(k.settlement.paidOut).toBe(k.settlement.collateralLocked);
    const rows = await pool.query("SELECT count(*)::int AS n FROM settlements WHERE contract_id = $1", [id]);
    expect(rows.rows[0].n).toBe(1);
    const settleTx = await pool.query("SELECT count(DISTINCT tx_id)::int AS n FROM ledger_entries WHERE kind = 'settle' AND ref = $1", [`transfer:${id}`]);
    expect(settleTx.rows[0].n).toBe(k.settlement.holders);
    const after = (await inject({ url: "/v1/me", headers: ann.auth })).json().portfolio.points.available;
    const won = k.resolution.outcome === "YES" ? 10 * 100 : 0;
    expect(after - before).toBe(won);
    const inv = (await inject({ url: "/v1/admin/invariants" })).json();
    expect(inv).toMatchObject({ ok: true, violations: [], db: { unbalancedTransactions: 0, escrowMismatches: [], settlementMismatches: 0 } });
  });

  it("FR-6: scoreboard scores pre-close forecasts with Brier", async () => {
    const s = (await inject({ url: "/v1/scoreboard" })).json();
    expect(s.scoredContracts).toBe(1);
    const yes = (await inject({ url: `/v1/contracts/${id}` })).json().resolution.outcome === "YES";
    const annRow = s.board.find((r: { name: string }) => r.name === "Ann");
    expect(annRow.brier).toBeCloseTo(yes ? 0.04 : 0.64, 10);
  });

  it("INV-8: no route converts points to or from anything of value", async () => {
    const routes = app.fastify.printRoutes({ commonPrefix: false });
    expect(routes).not.toMatch(/withdraw|cash|payout|deposit|transfer|redeem|checkout|payment/i);
    const h = await inject({ url: "/v1/health" });
    expect(h.json()).toMatchObject({ simulation: true, currency: "points with no cash value" });
    expect(h.headers["x-simulation"]).toMatch(/no cash value/);
  });

  it("account deletion removes personal data but leaves ledger totals unchanged", async () => {
    const before = (await inject({ url: "/v1/admin/invariants" })).json().stateHash;
    const sumBefore = await pool.query("SELECT asset, sum(amount)::text AS s FROM ledger_entries GROUP BY asset ORDER BY asset");
    const r = await inject({ method: "DELETE", url: "/v1/me", headers: ben.auth });
    expect(r.statusCode).toBe(200);
    expect((await inject({ url: "/v1/me", headers: ben.auth })).statusCode).toBe(401);
    const row = await pool.query("SELECT name, api_key_hash, deleted_at FROM users WHERE id = $1", [ben.userId]);
    expect(row.rows[0]).toMatchObject({ name: null, api_key_hash: null });
    expect(row.rows[0].deleted_at).not.toBeNull();
    const log = await pool.query("SELECT count(*)::int AS n FROM commands WHERE payload::text LIKE '%Ben%'");
    expect(log.rows[0].n).toBe(0); // the name never entered the log
    const sumAfter = await pool.query("SELECT asset, sum(amount)::text AS s FROM ledger_entries GROUP BY asset ORDER BY asset");
    expect(sumAfter.rows).toEqual(sumBefore.rows);
    expect((await inject({ url: "/v1/admin/invariants" })).json().stateHash).toBe(before);
  });
});
