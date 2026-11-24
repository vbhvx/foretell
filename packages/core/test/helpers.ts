import { Foretell, HOUR, MINUTE, type ContractSpec, type QuakeRule, type FCommand, type FResult } from "../src/index.js";

export const T0 = Date.parse("2030-01-01T00:00:00Z");
export const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");

export type QuakeSpec = Omit<ContractSpec, "rule"> & { rule: QuakeRule };

export function spec(over: Partial<Omit<ContractSpec, "rule">> = {}, rule: Partial<QuakeRule> = {}): QuakeSpec {
  return {
    question: "Will the demo catalogue list an M5.0+ event in the first hour of 2030?",
    rule: {
      source: "fixture.quakes",
      dataset: "demo",
      metric: "count",
      minMagnitude: 5,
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

/** A Foretell machine with an auto-incrementing log and a settable clock. */
export class Harness {
  readonly f = new Foretell();
  readonly log: Array<{ seq: number; ts: number; cmd: FCommand }> = [];
  now = T0 - HOUR;

  run(cmd: FCommand, ts = this.now): FResult {
    const env = { seq: this.f.seq + 1, ts, cmd };
    this.log.push(env);
    return this.f.apply(env);
  }

  ok(cmd: FCommand, ts = this.now): FResult {
    const r = this.run(cmd, ts);
    if (!r.ok) throw new Error(`${cmd.type} rejected: ${r.code} ${r.detail ?? ""}`);
    return r;
  }

  user(id: string, grant = 100_000, kind: "human" | "bot" = "human"): string {
    this.ok({ type: "RegisterUser", userId: id, kind, grant });
    return id;
  }

  /** Create and publish a contract; returns its id. */
  contract(s: ContractSpec = spec()): string {
    const r = this.ok({ type: "CreateContract", createdBy: "curator", spec: s });
    const id = r.data.contractId as string;
    this.ok({ type: "PublishContract", contractId: id });
    return id;
  }

  evidence(id: string, value: number, retrievedAt: number) {
    const c = this.f.contract(id)!;
    return { source: c.spec.rule.source, url: "fixture://quakes/query", payloadHash: "a".repeat(64), retrievedAt, value, records: value };
  }

  /** Drive a contract from OPEN to RESOLVED with the given rule value. */
  resolve(id: string, value: number): void {
    const c = this.f.contract(id)!;
    this.ok({ type: "CloseTrading", contractId: id }, c.spec.closeAt);
    this.ok({ type: "BeginResolution", contractId: id }, c.finalityUntil);
    this.ok({ type: "RecordResolution", contractId: id, evidence: this.evidence(id, value, c.finalityUntil) }, c.finalityUntil);
  }
}
