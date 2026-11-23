/**
 * Agora over HTTP + Postgres: the unified directory, the per-domain page, and trading, resolution
 * and settlement in every domain through the same engine (INV-A1: payout = collateral).
 */
import type { InjectOptions } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { HOUR, MINUTE, type ContractSpec } from "@foretell/core";
import type { Pool } from "../src/db/pool.js";
import type { App } from "../src/http/app.js";
import { ADMIN, Clock, coid, createContract, freshPool, iso, newAccount, spec, startApp, T0 } from "./helpers.js";

let pool: Pool;
let app: App;
const clock = new Clock();
const inject = (o: InjectOptions) => app.fastify.inject(o);

const base = (question: string, rule: ContractSpec["rule"]): ContractSpec => ({
  question,
  rule,
  closeAt: T0 + HOUR,
  finalityMs: 10 * MINUTE,
  disputeWindowMs: 30 * MINUTE,
  resolveDeadlineMs: HOUR,
  initialProbability: 50,
});
const win = { windowStart: iso(T0), windowEnd: iso(T0 + HOUR) };

const ids: Record<"quake" | "weather" | "rain" | "hydro", string> = { quake: "", weather: "", rain: "", hydro: "" };
let ann: Awaited<ReturnType<typeof newAccount>>;

beforeAll(async () => {
  pool = await freshPool();
  app = await startApp(pool, clock);
  ids.quake = await createContract(app, spec());
  ids.weather = await createContract(app, base("Will the demo Kyoto station reach 5 C in the first hour of 2030?", { source: "fixture.weather", dataset: "kyoto", metric: "max_temp_c", op: ">=", threshold: 5, ...win }));
  ids.rain = await createContract(app, base("Will the demo Kyoto station log 1 mm of rain in the first hour of 2030?", { source: "fixture.weather", dataset: "kyoto", metric: "total_rain_mm", op: ">=", threshold: 1, ...win }));
  ids.hydro = await createContract(app, base("Will the demo Tama gauge pass 2 m in the first hour of 2030?", { source: "fixture.hydro", dataset: "tama-gauge", metric: "max_level_m", op: ">", threshold: 2, ...win }));
  ann = await newAccount(app, "Ann");
  await inject({ method: "POST", url: "/v1/admin/tick", headers: ADMIN }); // the bot quotes every book
});
afterAll(async () => {
  await app.close();
  await pool.end();
});

describe("directory", () => {
  it("lists every domain with a source badge, and the domains endpoint counts them", async () => {
    const d = (await inject({ url: "/v1/agora" })).json();
    expect(d.count).toBe(4);
    const byId = Object.fromEntries(d.entries.map((e: { id: string }) => [e.id, e]));
    expect(byId[ids.quake]).toMatchObject({ domain: "earthquakes", source: "fixture.quakes", badge: { mode: "offline" } });
    expect(byId[ids.weather]).toMatchObject({ domain: "weather", badge: { label: "Demo weather" }, subject: "kyoto" });
    expect(byId[ids.hydro]).toMatchObject({ domain: "hydrology", source: "fixture.hydro" });
    const doms = (await inject({ url: "/v1/agora/domains" })).json().domains;
    expect(doms.map((x: { id: string; contracts: number }) => [x.id, x.contracts])).toEqual([["earthquakes", 1], ["weather", 2], ["hydrology", 1]]);
  });

  it("filters, searches and sorts; bad parameters are a 400, not a silent default", async () => {
    const w = (await inject({ url: "/v1/agora?domain=weather&sort=closing" })).json();
    expect(w.entries.map((e: { id: string }) => e.id).sort()).toEqual([ids.weather, ids.rain].sort());
    expect((await inject({ url: "/v1/agora?q=tama" })).json().entries.map((e: { id: string }) => e.id)).toEqual([ids.hydro]);
    expect((await inject({ url: "/v1/agora?q=nothing-matches" })).json().count).toBe(0);
    for (const bad of ["domain=politics", "sort=hot", "dir=up", "status=maybe"]) {
      const r = await inject({ url: `/v1/agora?${bad}` });
      expect(r.statusCode).toBe(400);
      expect(r.json().error).toBe("INVALID_REQUEST");
    }
  });

  it("serves a per-domain page and 404s an unknown domain", async () => {
    const p = (await inject({ url: "/v1/agora/domains/hydrology" })).json();
    expect(p.domain).toMatchObject({ id: "hydrology", contracts: 1, open: 1 });
    expect(p.entries.map((e: { id: string }) => e.id)).toEqual([ids.hydro]);
    expect((await inject({ url: "/v1/agora/domains/politics" })).statusCode).toBe(404);
    expect((await inject({ url: "/v1/agora/domains/weather?sort=nope" })).statusCode).toBe(400);
  });

  it("an unauthenticated reader can browse; no write route exists under /v1/agora", async () => {
    expect((await inject({ url: "/v1/agora" })).statusCode).toBe(200);
    expect((await inject({ method: "POST", url: "/v1/agora", payload: {} })).statusCode).toBe(404);
  });
});

describe("trading and settlement in every domain", () => {
  it("trades through the existing contract route in each domain, and volume sorting reflects it", async () => {
    for (const [id, qty] of [[ids.weather, 12], [ids.hydro, 5], [ids.quake, 2]] as const) {
      const r = await inject({ method: "POST", url: `/v1/contracts/${id}/trade`, headers: ann.auth, payload: { outcome: "YES", side: "buy", type: "market", quantity: qty, clientOrderId: coid() } });
      expect(r.statusCode).toBe(201);
    }
    const v = (await inject({ url: "/v1/agora?sort=volume" })).json().entries.map((e: { id: string }) => e.id);
    expect(v.slice(0, 3)).toEqual([ids.weather, ids.hydro, ids.quake]);
    expect(v[3]).toBe(ids.rain);
  });

  it("INV-A1: after resolution from each domain's source, payout equals collateral and escrow is empty", async () => {
    const locked: Record<string, number> = {};
    for (const id of Object.values(ids)) locked[id] = (await inject({ url: `/v1/contracts/${id}` })).json().market.collateral;
    clock.set(T0 + HOUR);
    await inject({ method: "POST", url: "/v1/admin/tick", headers: ADMIN }); // trading closes
    clock.set(T0 + HOUR + 10 * MINUTE);
    const t = (await inject({ method: "POST", url: "/v1/admin/tick", headers: ADMIN })).json();
    for (const id of Object.values(ids)) expect(t.resolved).toContain(id);
    for (const [name, id] of Object.entries(ids)) {
      const res = (await inject({ url: `/v1/contracts/${id}/resolution` })).json();
      expect(res.resolution.source).toBe(name === "quake" ? "fixture.quakes" : name === "hydro" ? "fixture.hydro" : "fixture.weather");
      expect(res.verification).toMatchObject({ hashMatches: true, matchesRecorded: true });
    }
    const until = (await inject({ url: `/v1/contracts/${ids.weather}` })).json().disputeUntil;
    clock.set(until + 1);
    await inject({ method: "POST", url: "/v1/admin/tick", headers: ADMIN });
    for (const id of Object.values(ids)) {
      const c = (await inject({ url: `/v1/contracts/${id}` })).json();
      expect(c.status).toBe("SETTLED");
      expect(c.settlement.collateralLocked).toBe(c.settlement.paidOut);
      expect(c.settlement.collateralLocked).toBeGreaterThanOrEqual(locked[id]!);
      expect(c.market.collateral).toBe(0);
    }
    const inv = (await inject({ url: "/v1/admin/invariants", headers: ADMIN })).json();
    expect(inv.ok).toBe(true);
  });

  it("settled markets move to the finished filter in the directory", async () => {
    expect((await inject({ url: "/v1/agora?status=live" })).json().count).toBe(0);
    expect((await inject({ url: "/v1/agora?status=done&domain=hydrology" })).json().count).toBe(1);
  });
});
