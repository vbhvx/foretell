/**
 * Demo seed. SIMULATION ONLY: invented forecasters, synthetic catalogue data, points with no
 * cash value.
 *
 * It replays about three days of market history on a virtual clock that ends just before the
 * real "now", so the log stays in time order and the live server simply carries on from there.
 * Everything goes through the same writer and scheduler as live traffic: the history is real
 * log entries, not hand-written rows. Then it publishes a few live contracts, including one on
 * the real USGS catalogue.
 *
 *   DATABASE_URL=... npm run seed            (refuses to run on a non-empty log)
 */
import { createSources, DAY, HOUR, MINUTE, outcomeOf, POINT, STARTER_GRANT, type ContractSpec, type FCommand, type QuakeRule } from "@foretell/core";
import { ensureBot, MM_USER } from "./bootstrap.js";
import { migrate } from "./db/migrate.js";
import { createPool } from "./db/pool.js";
import { LogStore } from "./db/store.js";
import { Scheduler } from "./scheduler.js";
import { Writer } from "./writer.js";

const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
const floorTo = (ms: number, step: number) => Math.floor(ms / step) * step;
const JAPAN = { minLatitude: 30, maxLatitude: 46, minLongitude: 130, maxLongitude: 150 };

function fixtureSpec(question: string, dataset: string, start: number, end: number, extra: Partial<QuakeRule> = {}, over: Partial<Omit<ContractSpec, "rule">> = {}): ContractSpec {
  return {
    question,
    rule: { source: "fixture.quakes", dataset, metric: "count", minMagnitude: 4.5, region: JAPAN, windowStart: iso(start), windowEnd: iso(end), op: ">=", threshold: 3, ...extra },
    closeAt: end,
    finalityMs: 20 * MINUTE,
    disputeWindowMs: 2 * HOUR,
    resolveDeadlineMs: 6 * HOUR,
    initialProbability: 50,
    ...over,
  };
}

/** Agora domains: offline weather and river-gauge series (synthetic, simulation only). */
function seriesSpec(question: string, rule: Extract<ContractSpec["rule"], { source: "fixture.weather" | "fixture.hydro" }>, over: Partial<Omit<ContractSpec, "rule">> = {}): ContractSpec {
  return { question, rule, closeAt: Date.parse(rule.windowEnd), finalityMs: 20 * MINUTE, disputeWindowMs: 2 * HOUR, resolveDeadlineMs: 6 * HOUR, initialProbability: 50, ...over };
}

const realNow = Date.now();
let clock = floorTo(realNow - 3 * DAY, HOUR);
const pool = createPool(process.env.DATABASE_URL ?? "", 4);
await migrate(pool);
const store = new LogStore(pool);
if ((await store.maxSeq()) > 0) {
  console.error("the log is not empty; seed only runs on a fresh database");
  process.exit(1);
}
const w = await Writer.open(store, { now: () => clock });
const sources = createSources();
const sched = new Scheduler(w, sources, { retryMs: 10 * MINUTE, mm: { userId: MM_USER, halfSpread: 2, size: 25, refreshMs: 0 } });
const must = async (cmd: FCommand, extra?: Parameters<Writer["submit"]>[1]) => {
  const r = await w.submit(cmd, extra);
  if (!r.ok) throw new Error(`${cmd.type}: ${r.code} ${r.detail ?? ""}`);
  return r;
};
const advance = async (to: number, step = 15 * MINUTE) => {
  while (clock < to) {
    clock = Math.min(to, clock + step);
    await sched.tick();
  }
};

await ensureBot(w);
const people = ["Ada", "Bao", "Chidi", "Dana", "Emre", "Farah"];
const ids = people.map((p) => `demo-${p.toLowerCase()}`);
for (let i = 0; i < people.length; i++) {
  await must({ type: "RegisterUser", userId: ids[i]!, kind: "human", grant: STARTER_GRANT }, { user: { name: `${people[i]} (demo)`, apiKeyHash: null } });
}

// ---- history: six contracts across the past three days, resolved from the offline catalogue
const t0 = clock + HOUR;
const past: string[] = [];
const hist = [
  fixtureSpec("Will the demo catalogue list 3 or more M4.5+ events off Japan on day one?", "demo", t0, t0 + 12 * HOUR),
  fixtureSpec("Will the largest event off Japan in the demo catalogue on day one reach M6.0?", "demo", t0, t0 + 12 * HOUR, { metric: "max_magnitude", minMagnitude: 2, threshold: 6 }, { initialProbability: 35 }),
  fixtureSpec("Will the demo catalogue list 5 or more M4.0+ events off Japan on day two?", "demo-b", t0 + DAY, t0 + DAY + 12 * HOUR, { minMagnitude: 4, threshold: 5 }, { initialProbability: 60 }),
  fixtureSpec("Will the revising demo catalogue list an M5.5+ event in its day-two window?", "revise-demo", t0 + DAY, t0 + DAY + 12 * HOUR, { minMagnitude: 5.5, threshold: 1 }, { initialProbability: 40, disputeWindowMs: 22 * HOUR }),
  fixtureSpec("Will the flaky demo catalogue list 2 or more M4.5+ events on day two?", "flaky", t0 + DAY, t0 + DAY + 6 * HOUR, { threshold: 2 }, { resolveDeadlineMs: 2 * HOUR }),
  fixtureSpec("Will the demo catalogue list 4 or more M4.0+ events off Japan early on day three?", "demo-c", t0 + 2 * DAY, t0 + 2 * DAY + 8 * HOUR, { minMagnitude: 4, threshold: 4 }, { initialProbability: 55 }),
  seriesSpec("Will the demo Kyoto station reach 15 degrees C at some hour of day one?", { source: "fixture.weather", dataset: "kyoto", metric: "max_temp_c", windowStart: iso(t0), windowEnd: iso(t0 + 12 * HOUR), op: ">=", threshold: 15 }),
  seriesSpec("Will the demo Tama gauge pass 3 metres at some hour of day two?", { source: "fixture.hydro", dataset: "tama-gauge", metric: "max_level_m", windowStart: iso(t0 + DAY), windowEnd: iso(t0 + DAY + 12 * HOUR), op: ">", threshold: 3 }, { initialProbability: 45 }),
];
for (const s of hist) {
  const r = await must({ type: "CreateContract", createdBy: "curator", spec: s });
  const id = r.data.contractId as string;
  await must({ type: "PublishContract", contractId: id });
  past.push(id);
}
sources.fixture.setFault("flaky", "outage"); // the flaky source never answers: that contract must end VOID, not guess

// forecasters trade and forecast with different skill: some lean on the eventual answer, some don't
const truth = new Map<string, number>();
for (const id of past) {
  const c = w.machine.contract(id)!;
  try {
    const ev = await sources.get(c.spec.rule.source).fetch(c.spec.rule, { now: c.finalityUntil + 60 * MINUTE });
    truth.set(id, ev.value);
  } catch {
    truth.set(id, -1);
  }
}
let n = 0;
const rnd = (k: number) => ((Math.sin(k * 12.9898) * 43758.5453) % 1 + 1) % 1; // deterministic demo noise
await sched.tick(); // first quotes
for (let round = 0; round < 6; round++) {
  for (const id of past) {
    const c = w.machine.contract(id)!;
    if (c.status !== "OPEN" || clock >= c.spec.closeAt) continue;
    const yes = outcomeOf(c.spec.rule, Math.max(0, truth.get(id)!)) === "YES";
    for (let i = 0; i < ids.length; i++) {
      const skill = [0.85, 0.7, 0.6, 0.5, 0.4, 0.3][i]!;
      const leanRight = rnd(++n) < skill;
      const p = Math.round(Math.max(3, Math.min(97, (leanRight === yes ? 70 : 30) + (rnd(++n) - 0.5) * 30)));
      await w.submit({ type: "Forecast", userId: ids[i]!, contractId: id, probability: p });
      const outcome = p >= 50 ? "YES" : "NO";
      await w.submit({ type: "PlaceOrder", userId: ids[i]!, contractId: id, outcome, side: "buy", orderType: "market", tif: "IOC", qty: 3 + Math.floor(rnd(++n) * 8), clientOrderId: `seed-${round}-${id}-${i}` });
    }
  }
  await advance(clock + 4 * HOUR, HOUR);
}
await advance(t0 + 2 * DAY + 8 * HOUR + 30 * MINUTE, 10 * MINUTE);

// a dispute on the revising catalogue's contract, upheld after review
const revId = past[3]!;
const rev = w.machine.contract(revId)!;
if (rev.status === "RESOLVED") {
  const d = await must({ type: "OpenDispute", contractId: revId, userId: ids[3]!, reason: "The catalogue revised a magnitude after the event; please confirm the read used the final value." });
  clock += 20 * MINUTE;
  await must({ type: "DecideDispute", disputeId: (d.data.dispute as { id: number }).id, decision: "uphold", reviewer: "curator", note: "The read happened after the finality window; the stored payload shows the revised magnitude. Outcome stands." });
}
await advance(Math.min(realNow - 5 * MINUTE, clock + 12 * HOUR), 20 * MINUTE);
sources.fixture.setFault("flaky", "none");

// ---- live contracts, starting now
clock = Math.max(clock, realNow - MINUTE);
const live: ContractSpec[] = [
  fixtureSpec("Will the demo catalogue list 3 or more M4.5+ events off Japan in the next 12 hours?", "demo", floorTo(realNow, MINUTE), floorTo(realNow, MINUTE) + 12 * HOUR),
  fixtureSpec("Will the largest event in the demo catalogue over the next 24 hours reach M6.0?", "demo-d", floorTo(realNow, MINUTE), floorTo(realNow, MINUTE) + DAY, { metric: "max_magnitude", minMagnitude: 2, threshold: 6 }, { initialProbability: 30 }),
  fixtureSpec("Will the demo catalogue list an M5.0+ event off Japan in the next 15 minutes?", "demo-quick", floorTo(realNow, MINUTE), floorTo(realNow, MINUTE) + 15 * MINUTE, { minMagnitude: 5, threshold: 1 }, { finalityMs: 2 * MINUTE, disputeWindowMs: 5 * MINUTE, initialProbability: 25 }),
  seriesSpec("Will the demo Kyoto station log 4 mm of rain or more in the next 24 hours?", { source: "fixture.weather", dataset: "kyoto", metric: "total_rain_mm", windowStart: iso(floorTo(realNow, HOUR)), windowEnd: iso(floorTo(realNow, HOUR) + DAY), op: ">=", threshold: 4 }, { initialProbability: 40 }),
  seriesSpec("Will the demo Osaka station reach 20 degrees C in the next 12 hours?", { source: "fixture.weather", dataset: "osaka", metric: "max_temp_c", windowStart: iso(floorTo(realNow, HOUR)), windowEnd: iso(floorTo(realNow, HOUR) + 12 * HOUR), op: ">=", threshold: 20 }, { initialProbability: 35 }),
  seriesSpec("Will the demo Tama gauge pass 3.5 metres in the next 24 hours?", { source: "fixture.hydro", dataset: "tama-gauge", metric: "max_level_m", windowStart: iso(floorTo(realNow, HOUR)), windowEnd: iso(floorTo(realNow, HOUR) + DAY), op: ">", threshold: 3.5 }, { initialProbability: 30 }),
  {
    question: "Will USGS list 10 or more M5.0+ earthquakes worldwide in the next 7 days?",
    rule: { source: "usgs.earthquakes", metric: "count", minMagnitude: 5, region: { minLatitude: -90, maxLatitude: 90, minLongitude: -180, maxLongitude: 180 }, windowStart: iso(floorTo(realNow, HOUR)), windowEnd: iso(floorTo(realNow, HOUR) + 7 * DAY), op: ">=", threshold: 10 },
    closeAt: floorTo(realNow, HOUR) + 7 * DAY,
    finalityMs: 6 * HOUR,
    disputeWindowMs: DAY,
    resolveDeadlineMs: 3 * DAY,
    initialProbability: 70,
  },
  {
    question: "Will USGS list an M6.5+ earthquake in the box around Japan in the next 7 days?",
    rule: { source: "usgs.earthquakes", metric: "max_magnitude", minMagnitude: 4, region: { minLatitude: 24, maxLatitude: 46, minLongitude: 122, maxLongitude: 150 }, windowStart: iso(floorTo(realNow, HOUR)), windowEnd: iso(floorTo(realNow, HOUR) + 7 * DAY), op: ">=", threshold: 6.5 },
    closeAt: floorTo(realNow, HOUR) + 7 * DAY,
    finalityMs: 6 * HOUR,
    disputeWindowMs: DAY,
    resolveDeadlineMs: 3 * DAY,
    initialProbability: 12,
  },
];
for (const s of live) {
  const r = await must({ type: "CreateContract", createdBy: "curator", spec: s });
  await must({ type: "PublishContract", contractId: r.data.contractId as string });
}
await sched.tick();
const summary = w.machine.contracts().map((c) => `${c.id} ${c.status.padEnd(9)} ${c.settlement ? `${c.settlement.kind} ${c.settlement.outcome ?? ""} paid ${c.settlement.paidOut / POINT} pts` : ""}`);
console.log(summary.join("\n"));
console.log(`seeded ${w.machine.seq} commands; forecasts ${w.machine.forecasts().length}`);
await w.close();
await pool.end();
