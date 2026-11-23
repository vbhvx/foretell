/**
 * Durability (the P2 pattern): single writer lock, ack after COMMIT, rebuild from the log when a
 * commit fails, identical state after restart; append-only tables and the forecast chain resist
 * out-of-band edits.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { HOUR, MINUTE } from "@foretell/core";
import { LogStore } from "../src/db/store.js";
import type { Pool } from "../src/db/pool.js";
import type { App } from "../src/http/app.js";
import { recoverMachine, Writer, WriterLockedError } from "../src/writer.js";
import { ADMIN, Clock, coid, createContract, freshPool, newAccount, startApp, T0 } from "./helpers.js";

let pool: Pool;
let app: App;
const clock = new Clock();

beforeAll(async () => {
  pool = await freshPool();
  app = await startApp(pool, clock);
});
afterAll(async () => {
  await app.close().catch(() => undefined);
  await pool.end();
});

describe("durability", () => {
  it("refuses a second writer on the same database", async () => {
    await expect(Writer.open(new LogStore(pool))).rejects.toBeInstanceOf(WriterLockedError);
  });

  it("a failed commit is not acknowledged, and memory is rebuilt from the log", async () => {
    const id = await createContract(app);
    const a = await newAccount(app, "Ann");
    await app.fastify.inject({ method: "POST", url: `/v1/contracts/${id}/mint`, headers: a.auth, payload: { pairs: 3 } });
    const hashBefore = app.writer.machine.ex.stateHash();
    const store = app.writer.store;
    const real = store.commitBatch.bind(store);
    store.commitBatch = async () => {
      throw new Error("disk full (injected)");
    };
    const r = await app.fastify.inject({ method: "POST", url: `/v1/contracts/${id}/mint`, headers: a.auth, payload: { pairs: 2 } });
    expect(r.statusCode).toBe(503);
    store.commitBatch = real;
    expect(app.writer.metrics.recoveries).toBe(1);
    expect(app.writer.machine.ex.stateHash()).toBe(hashBefore); // the unacknowledged mint is gone
    expect(app.writer.machine.escrow(id)).toBe(300);
    const ok = await app.fastify.inject({ method: "POST", url: `/v1/contracts/${id}/mint`, headers: a.auth, payload: { pairs: 2 } });
    expect(ok.statusCode).toBe(200);
    expect(app.writer.machine.escrow(id)).toBe(500);
  });

  it("concurrent duplicate settlement triggers produce exactly one settlement", async () => {
    const id = await createContract(app, (await import("./helpers.js")).spec({}, { dataset: "dup" }));
    const a = await newAccount(app, "Dup");
    await app.fastify.inject({ method: "POST", url: `/v1/contracts/${id}/trade`, headers: a.auth, payload: { outcome: "YES", side: "buy", type: "market", quantity: 7, clientOrderId: coid() } });
    clock.set(T0 + HOUR);
    await app.scheduler.tick();
    clock.set(T0 + HOUR + 10 * MINUTE);
    await app.scheduler.tick();
    clock.set(T0 + HOUR + 10 * MINUTE + 30 * MINUTE);
    const results = await Promise.all([
      ...Array.from({ length: 8 }, () => app.writer.submit({ type: "Settle", contractId: id })),
      app.fastify.inject({ method: "POST", url: "/v1/admin/tick", headers: ADMIN }),
    ]);
    const settles = results.slice(0, 8) as Array<{ ok: boolean; duplicate: boolean }>;
    expect(settles.every((s) => s.ok)).toBe(true);
    expect(settles.filter((s) => !s.duplicate).length).toBeLessThanOrEqual(1);
    expect((await pool.query("SELECT count(*)::int AS n FROM settlements WHERE contract_id = $1", [id])).rows[0].n).toBe(1);
    expect((await pool.query("SELECT count(*)::int AS n FROM commands WHERE type = 'Settle' AND payload->>'contractId' = $1", [id])).rows[0].n).toBe(1);
    // the database refuses a second settlement row outright
    await expect(pool.query("INSERT INTO settlements (contract_id, kind, outcome, collateral_locked, paid_out, holders, settled_at, command_seq) VALUES ($1, 'settle', 'YES', 0, 0, 0, 0, 1)", [id])).rejects.toThrow(/duplicate key/);
  });

  it("restart rebuilds the identical state from the log", async () => {
    const hash = app.writer.machine.ex.stateHash();
    const contracts = JSON.stringify(app.writer.machine.contracts());
    const seq = app.writer.machine.seq;
    await app.close();
    const { m, report } = await recoverMachine(new LogStore(pool));
    expect(report).toMatchObject({ replayed: seq, seq, violations: 0 });
    expect(m.ex.stateHash()).toBe(hash);
    expect(JSON.stringify(m.contracts())).toBe(contracts);
    app = await startApp(pool, clock);
    expect(app.writer.machine.ex.stateHash()).toBe(hash);
  });

  it("append-only tables refuse edits; a forced edit of a forecast is detected by the chain (INV-7)", async () => {
    const id = await createContract(app, (await import("./helpers.js")).spec({ closeAt: T0 + 2 * HOUR }, { dataset: "chain", windowStart: new Date(T0 + HOUR).toISOString().replace(/\.\d{3}Z$/, "Z"), windowEnd: new Date(T0 + 2 * HOUR).toISOString().replace(/\.\d{3}Z$/, "Z") }));
    const a = await newAccount(app, "Chain");
    await app.fastify.inject({ method: "POST", url: `/v1/contracts/${id}/forecasts`, headers: a.auth, payload: { probability: 30 } });
    await app.fastify.inject({ method: "POST", url: `/v1/contracts/${id}/forecasts`, headers: a.auth, payload: { probability: 35 } });
    await expect(pool.query("UPDATE forecasts SET probability = 99")).rejects.toThrow(/append-only/);
    await expect(pool.query("DELETE FROM commands")).rejects.toThrow(/append-only/);
    expect((await app.fastify.inject({ url: "/v1/forecasts/verify" })).json().stored.ok).toBe(true);
    // an attacker with superuser rights disables the trigger and backdates a forecast
    await pool.query("ALTER TABLE forecasts DISABLE TRIGGER forecasts_append_only");
    await pool.query("UPDATE forecasts SET probability = 95 WHERE id = 1");
    await pool.query("ALTER TABLE forecasts ENABLE TRIGGER forecasts_append_only");
    const v = (await app.fastify.inject({ url: "/v1/forecasts/verify" })).json();
    expect(v.stored).toMatchObject({ ok: false, brokenAt: 1 });
    expect(v.headsMatch).toBe(false);
  });
});
