import { createSources, HOUR, MINUTE, type ContractSpec, type QuakeRule } from "@foretell/core";
import { ensureBot, MM_USER } from "../src/bootstrap.js";
import { resetDatabase } from "../src/db/migrate.js";
import { createPool, type Pool } from "../src/db/pool.js";
import type { AccountOptions } from "../src/account/routes.js";
import { buildApp, type App } from "../src/http/app.js";

export const DATABASE_URL = process.env.TEST_DATABASE_URL ?? ""; // never DATABASE_URL: tests wipe the database
if (!DATABASE_URL) throw new Error("set TEST_DATABASE_URL to a throwaway Postgres database (it is wiped)");

export const T0 = Date.parse("2030-01-01T00:00:00Z");
export const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
export const ADMIN = { "x-admin-token": "test-admin" };

export class Clock {
  constructor(public t = T0 - HOUR) {}
  now = () => this.t;
  set(t: number) {
    this.t = Math.max(this.t, t);
  }
}

export async function freshPool(): Promise<Pool> {
  const pool = createPool(DATABASE_URL, 10);
  await resetDatabase(pool);
  return pool;
}

export async function startApp(pool: Pool, clock: Clock, mm = true, account: AccountOptions = {}): Promise<App> {
  const app = await buildApp({
    pool,
    adminToken: "test-admin",
    rateLimitPerMinute: 100_000,
    accountsPerHourPerIp: 10_000,
    account: { authPerMinute: 100_000, appUrl: "http://localhost:8686", ...account },
    writer: { now: clock.now },
    sources: createSources({ usgs: { fetchImpl: (() => Promise.reject(new Error("network disabled in tests"))) as typeof fetch, minGapMs: 0 } }),
    scheduler: { retryMs: 5 * MINUTE, mm: mm ? { userId: MM_USER, halfSpread: 2, size: 25, refreshMs: 10 * MINUTE } : null },
  });
  await ensureBot(app.writer);
  return app;
}

export type QuakeSpec = Omit<ContractSpec, "rule"> & { rule: QuakeRule };

export function spec(over: Partial<Omit<ContractSpec, "rule">> = {}, rule: Partial<QuakeRule> = {}): QuakeSpec {
  return {
    question: "Will the demo catalogue list an M4.5+ event off Japan in the first hour of 2030?",
    rule: {
      source: "fixture.quakes",
      dataset: "demo",
      metric: "count",
      minMagnitude: 4.5,
      region: { minLatitude: 30, maxLatitude: 46, minLongitude: 130, maxLongitude: 150 },
      windowStart: iso(T0),
      windowEnd: iso(T0 + HOUR),
      op: ">=",
      threshold: 1,
      ...rule,
    },
    closeAt: T0 + HOUR,
    finalityMs: 10 * MINUTE,
    disputeWindowMs: 30 * MINUTE,
    resolveDeadlineMs: HOUR,
    initialProbability: 50,
    ...over,
  };
}

export async function newAccount(app: App, name = "tester") {
  const r = await app.fastify.inject({ method: "POST", url: "/v1/accounts", payload: { name } });
  if (r.statusCode !== 201) throw new Error(`account: ${r.statusCode} ${r.body}`);
  const body = r.json() as { userId: string; apiKey: string };
  return { ...body, auth: { authorization: `Bearer ${body.apiKey}` } };
}

export async function createContract(app: App, s: ContractSpec = spec()): Promise<string> {
  const r = await app.fastify.inject({ method: "POST", url: "/v1/contracts", headers: ADMIN, payload: { spec: s } });
  if (r.statusCode !== 201) throw new Error(`contract: ${r.statusCode} ${r.body}`);
  return (r.json() as { id: string }).id;
}

let cid = 0;
export const coid = () => `t-${process.pid}-${++cid}`;
