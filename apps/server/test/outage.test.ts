/**
 * NFR-2 drills: a source that is down, slow, rate-limited or sends garbage never produces a
 * settlement. The contract keeps retrying, records every failed read as evidence, and at the
 * deadline goes VOID with collateral returned.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { HOUR, MINUTE, type FixtureFault } from "@foretell/core";
import type { Pool } from "../src/db/pool.js";
import type { App } from "../src/http/app.js";
import { ADMIN, Clock, coid, createContract, freshPool, newAccount, spec, startApp, T0 } from "./helpers.js";

let pool: Pool;
let app: App;
let clock: Clock;
const tick = async () => (await app.fastify.inject({ method: "POST", url: "/v1/admin/tick", headers: ADMIN })).json();

beforeEach(async () => {
  clock = new Clock();
  pool = await freshPool();
  app = await startApp(pool, clock, false);
});
afterEach(async () => {
  await app.close();
  await pool.end();
});

async function tradedContract(dataset: string) {
  const id = await createContract(app, spec({}, { dataset }));
  const a = await newAccount(app, "Ann");
  const b = await newAccount(app, "Bo");
  await app.fastify.inject({ method: "POST", url: `/v1/contracts/${id}/mint`, headers: a.auth, payload: { pairs: 6 } });
  await app.fastify.inject({ method: "POST", url: `/v1/contracts/${id}/trade`, headers: a.auth, payload: { outcome: "YES", side: "sell", price: 40, quantity: 6, clientOrderId: coid() } });
  const r = await app.fastify.inject({ method: "POST", url: `/v1/contracts/${id}/trade`, headers: b.auth, payload: { outcome: "YES", side: "buy", type: "market", quantity: 6, clientOrderId: coid() } });
  expect(r.json().order.state).toBe("FILLED");
  return { id, a, b };
}

const FAULTS: Array<[FixtureFault, string]> = [
  ["outage", "OUTAGE"],
  ["timeout", "TIMEOUT"],
  ["rate-limited", "RATE_LIMITED"],
  ["bad-json", "BAD_PAYLOAD"],
  ["bad-schema", "BAD_PAYLOAD"],
  ["truncated", "INCOMPLETE"],
];

describe("source failures never settle", () => {
  for (const [fault, code] of FAULTS) {
    it(`${fault}: retries, records failed attempts, then VOID with collateral returned`, async () => {
      const { id, a, b } = await tradedContract(`drill-${fault}`);
      await app.fastify.inject({ method: "POST", url: "/v1/admin/fixture-fault", headers: ADMIN, payload: { dataset: `drill-${fault}`, fault } });
      clock.set(T0 + HOUR);
      await tick(); // close
      clock.set(T0 + HOUR + 10 * MINUTE);
      const t1 = await tick();
      expect(t1.failed).toEqual([{ id, code }]);
      clock.set(clock.t + 2 * MINUTE);
      expect((await tick()).failed).toEqual([]); // retry spacing respected
      clock.set(clock.t + 5 * MINUTE);
      expect((await tick()).failed).toEqual([{ id, code }]);

      const res = (await app.fastify.inject({ url: `/v1/contracts/${id}/resolution` })).json();
      expect(res.resolution).toBeNull();
      expect(res.settlement).toBeNull();
      expect(res.attempts).toHaveLength(2);
      expect(res.attempts.every((x: { ok: boolean; error: string }) => !x.ok && x.error.startsWith(code))).toBe(true);
      expect((await pool.query("SELECT count(*)::int AS n FROM resolutions")).rows[0].n).toBe(0);

      // deadline: VOID, each share refunds half a point; nobody is paid as a winner
      clock.set(T0 + HOUR + 10 * MINUTE + HOUR);
      expect((await tick()).voided).toEqual([id]);
      const c = (await app.fastify.inject({ url: `/v1/contracts/${id}` })).json();
      expect(c.status).toBe("VOID");
      expect(c.settlement).toMatchObject({ kind: "void", outcome: null, collateralLocked: 600, paidOut: 600 });
      const pa = (await app.fastify.inject({ url: "/v1/me", headers: a.auth })).json().portfolio.points.available;
      const pb = (await app.fastify.inject({ url: "/v1/me", headers: b.auth })).json().portfolio.points.available;
      expect(pa).toBe(100_000 - 600 + 6 * 40 + 6 * 50); // minted 6, sold 6 YES at 0.40, 6 NO refund at 0.50
      expect(pb).toBe(100_000 - 6 * 40 + 6 * 50);
      expect((await app.fastify.inject({ url: "/v1/admin/invariants" })).json().ok).toBe(true);
    });
  }

  it("a recovered source resolves normally once it answers again", async () => {
    const { id } = await tradedContract("drill-recover");
    app.sources.fixture.setFault("drill-recover", "outage");
    clock.set(T0 + HOUR);
    await tick();
    clock.set(T0 + HOUR + 10 * MINUTE);
    expect((await tick()).failed).toHaveLength(1);
    app.sources.fixture.setFault("drill-recover", "none");
    clock.set(clock.t + 5 * MINUTE);
    expect((await tick()).resolved).toEqual([id]);
    const res = (await app.fastify.inject({ url: `/v1/contracts/${id}/resolution` })).json();
    expect(res.attempts.map((x: { ok: boolean }) => x.ok)).toEqual([false, true]);
    expect(res.verification.matchesRecorded).toBe(true);
  });

  it("the live USGS adapter failing (network off in tests) is just another failed attempt", async () => {
    const id = await createContract(
      app,
      spec({}, { source: "usgs.earthquakes", dataset: undefined }),
    );
    clock.set(T0 + HOUR);
    await tick();
    clock.set(T0 + HOUR + 10 * MINUTE);
    const t = await tick();
    expect(t.failed).toEqual([{ id, code: "OUTAGE" }]);
    const ev = await pool.query("SELECT ok, url, error_code FROM evidence WHERE contract_id = $1", [id]);
    expect(ev.rows[0]).toMatchObject({ ok: false, error_code: "OUTAGE" });
    expect(ev.rows[0].url).toMatch(/^https:\/\/earthquake\.usgs\.gov\/fdsnws\/event\/1\/query\?format=geojson/);
  });
});
