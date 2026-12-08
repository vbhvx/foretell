/**
 * Adapter contract tests (spec section 11): recorded payloads, outage and revision drills.
 * Nothing here touches the network: the USGS adapter gets an injected fetch.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { FixtureQuakes, HOUR, MINUTE, recompute, sha256, SourceError, syntheticEvents, UsgsEarthquakes, type Rule } from "../src/index.js";
import { iso, spec, T0 } from "./helpers.js";

const recorded = readFileSync(new URL("../../../fixtures/usgs-japan-2026-11.geojson", import.meta.url), "utf8");
const usgsRule: Rule = {
  source: "usgs.earthquakes",
  metric: "count",
  minMagnitude: 4.5,
  region: { minLatitude: 30, maxLatitude: 46, minLongitude: 128, maxLongitude: 150 },
  windowStart: "2026-11-01T00:00:00Z",
  windowEnd: "2026-11-08T00:00:00Z",
  op: ">=",
  threshold: 2,
};

function fakeFetch(respond: (url: string) => Response | Promise<Response>) {
  const calls: Array<{ url: string; ua: string | null }> = [];
  const impl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, ua: new Headers(init?.headers).get("user-agent") });
    return respond(url);
  }) as typeof fetch;
  return { impl, calls };
}

async function expectSourceError(p: Promise<unknown>, code: string) {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(SourceError);
    expect((e as SourceError).code).toBe(code);
    return;
  }
  throw new Error(`expected SourceError ${code}`);
}

describe("USGS adapter (recorded payload)", () => {
  it("builds the FDSN query from the rule and computes value, hash and retrieval time", async () => {
    const f = fakeFetch(() => new Response(recorded, { status: 200 }));
    const a = new UsgsEarthquakes({ fetchImpl: f.impl, minGapMs: 0 });
    const ev = await a.fetch(usgsRule, { now: 1_800_000_000_000 });
    expect(f.calls).toHaveLength(1);
    const u = new URL(f.calls[0]!.url);
    expect(u.origin + u.pathname).toBe("https://earthquake.usgs.gov/fdsnws/event/1/query");
    expect(u.searchParams.get("format")).toBe("geojson");
    expect(u.searchParams.get("starttime")).toBe(usgsRule.windowStart);
    expect(u.searchParams.get("minmagnitude")).toBe("4.5");
    expect(u.searchParams.get("minlatitude")).toBe("30");
    expect(f.calls[0]!.ua).toMatch(/foretell-simulation/);
    expect(ev.payloadHash).toBe(sha256(recorded));
    expect(ev.retrievedAt).toBe(1_800_000_000_000);
    expect(ev.url).toBe(f.calls[0]!.url);
    const parsed = JSON.parse(recorded) as { features: Array<{ properties: { mag: number } }> };
    expect(ev.records).toBe(parsed.features.length);
    expect(ev.value).toBe(parsed.features.filter((x) => x.properties.mag >= 4.5).length);
    // NFR-1: anyone can recompute the value from the stored payload and check the hash
    expect(recompute(usgsRule, ev.payload, ev.payloadHash)).toEqual({ hashMatches: true, value: ev.value, error: null });
    expect(recompute(usgsRule, ev.payload.replace("4.8", "6.8"), ev.payloadHash).hashMatches).toBe(false);
  });

  it("outage, rate limit, timeout, garbage and truncation never yield a value (NFR-2)", async () => {
    const mk = (r: () => Response | Promise<Response>, timeoutMs = 5000) => new UsgsEarthquakes({ fetchImpl: fakeFetch(r).impl, minGapMs: 0, timeoutMs });
    await expectSourceError(mk(() => new Response("upstream down", { status: 503 })).fetch(usgsRule, { now: 1 }), "OUTAGE");
    await expectSourceError(mk(() => new Response("slow down", { status: 429 })).fetch(usgsRule, { now: 1 }), "RATE_LIMITED");
    await expectSourceError(mk(() => Promise.reject(new TypeError("fetch failed"))).fetch(usgsRule, { now: 1 }), "OUTAGE");
    await expectSourceError(mk(() => new Response("<html>maintenance</html>", { status: 200 })).fetch(usgsRule, { now: 1 }), "BAD_PAYLOAD");
    await expectSourceError(mk(() => new Response(JSON.stringify({ type: "FeatureCollection", features: [] }), { status: 200 })).fetch(usgsRule, { now: 1 }), "BAD_PAYLOAD");
    const full = JSON.parse(recorded) as { metadata: { limit: number } };
    full.metadata.limit = 13;
    await expectSourceError(mk(() => new Response(JSON.stringify(full), { status: 200 })).fetch(usgsRule, { now: 1 }), "INCOMPLETE");
    const hang = new UsgsEarthquakes({
      minGapMs: 0,
      timeoutMs: 50,
      fetchImpl: ((_: unknown, init?: RequestInit) =>
        new Promise((_res, rej) => init?.signal?.addEventListener("abort", () => rej(new Error("aborted"))))) as typeof fetch,
    });
    await expectSourceError(hang.fetch(usgsRule, { now: 1 }), "TIMEOUT");
  });

  it("spaces requests out (client-side rate limit)", async () => {
    const f = fakeFetch(() => new Response(recorded, { status: 200 }));
    const a = new UsgsEarthquakes({ fetchImpl: f.impl, minGapMs: 120 });
    const t = performance.now();
    await a.fetch(usgsRule, { now: 1 });
    await a.fetch(usgsRule, { now: 2 });
    expect(performance.now() - t).toBeGreaterThanOrEqual(110);
  });
});

describe("fixture adapter (deterministic, offline)", () => {
  const rule = spec().rule;
  const after = T0 + 2 * HOUR;

  it("is deterministic: same query, same events and value", async () => {
    const a = new FixtureQuakes();
    const b = new FixtureQuakes();
    const x = await a.fetch(rule, { now: after });
    const y = await b.fetch(rule, { now: after });
    expect(x.value).toBe(y.value);
    expect(x.payloadHash).toBe(y.payloadHash);
    expect(syntheticEvents("demo", T0, T0 + 24 * HOUR, after + 24 * HOUR)).toEqual(syntheticEvents("demo", T0, T0 + 24 * HOUR, after + 24 * HOUR));
    expect(recompute(rule, x.payload, x.payloadHash).value).toBe(x.value);
  });

  it("only lists events that have already happened", () => {
    const all = syntheticEvents("demo", T0, T0 + 24 * HOUR, T0 + 48 * HOUR);
    const early = syntheticEvents("demo", T0, T0 + 24 * HOUR, T0 + 6 * HOUR);
    expect(all.length).toBeGreaterThan(early.length);
    expect(early.every((e) => e.timeMs <= T0 + 6 * HOUR)).toBe(true);
  });

  it("revision drill: preliminary magnitudes change the answer before the finality window ends", async () => {
    // find a day where the revising dataset has a large event, then read too early and after finality
    const a = new FixtureQuakes({ revisionLagMs: 10 * MINUTE });
    const big = syntheticEvents("revise-demo", T0, T0 + 30 * 24 * HOUR, T0 + 60 * 24 * HOUR).find((e) => (e.mag ?? 0) >= 5);
    expect(big).toBeDefined();
    // window ends one minute after the event: reading at window end sees the preliminary magnitude
    const end = big!.timeMs + MINUTE;
    const r: Rule = { ...rule, dataset: "revise-demo", windowStart: iso(end - HOUR), windowEnd: iso(end), minMagnitude: big!.mag! };
    const tooEarly = await a.fetch(r, { now: end });
    const final = await a.fetch(r, { now: end + 10 * MINUTE });
    expect(tooEarly.value).toBeLessThan(final.value);
  });

  it("injected faults all throw instead of answering", async () => {
    const a = new FixtureQuakes();
    for (const [fault, code] of [
      ["outage", "OUTAGE"],
      ["timeout", "TIMEOUT"],
      ["rate-limited", "RATE_LIMITED"],
      ["bad-json", "BAD_PAYLOAD"],
      ["bad-schema", "BAD_PAYLOAD"],
      ["truncated", "INCOMPLETE"],
    ] as const) {
      a.setFault("demo", fault);
      await expectSourceError(a.fetch(rule, { now: after }), code);
    }
    a.setFault("demo", "none");
    await expect(a.fetch(rule, { now: after })).resolves.toBeTruthy();
    a.setFault("*", "outage");
    await expectSourceError(a.fetch(rule, { now: after }), "OUTAGE");
  });
});
