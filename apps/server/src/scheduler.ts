/**
 * The timer that moves contracts through their lifecycle (Verdict, module 84) and keeps the
 * Spreadcraft market maker quoting (module 88).
 *
 * Each tick, for every contract:
 *   OPEN      and now >= closeAt          -> CloseTrading
 *   CLOSED    and now >= finalityUntil    -> BeginResolution
 *   RESOLVING and now >= resolveDeadline  -> Void (source unavailable: collateral returned)
 *   RESOLVING otherwise, retry due        -> read the named source once:
 *                                              evidence  -> RecordResolution (payload stored)
 *                                              any error -> ResolutionFailed (attempt stored)
 *   RESOLVED  and now >= disputeUntil     -> Settle
 *   OPEN      and the bot is enabled      -> MarketMake, when quotes are stale or were hit
 *
 * Every step is also enforced by the state machine itself, so a tick that runs early, twice, or
 * concurrently with another can't break INV-2 or INV-4; it just gets rejected.
 */
import { SourceError, type Contract, type SourceSet } from "@foretell/core";
import type { Writer } from "./writer.js";

export interface SchedulerOptions {
  /** Min gap between two source reads for the same contract. */
  retryMs?: number;
  mm?: { userId: string; halfSpread: number; size: number; refreshMs: number } | null;
  log?: (msg: string, data?: Record<string, unknown>) => void;
}

export interface TickReport {
  closed: string[];
  started: string[];
  resolved: string[];
  failed: Array<{ id: string; code: string }>;
  voided: string[];
  settled: string[];
  quoted: string[];
}

export class Scheduler {
  private running: Promise<TickReport> | null = null;
  private timer: NodeJS.Timeout | null = null;
  private readonly retryMs: number;
  private readonly log: NonNullable<SchedulerOptions["log"]>;
  readonly metrics = { ticks: 0, adapterCalls: 0, adapterFailures: 0, resolutionLatencyMs: [] as number[] };

  constructor(
    private readonly w: Writer,
    private readonly sources: SourceSet,
    private readonly opts: SchedulerOptions = {},
  ) {
    this.retryMs = opts.retryMs ?? 60_000;
    this.log = opts.log ?? (() => undefined);
  }

  start(everyMs: number): void {
    this.timer = setInterval(() => void this.tick().catch((e) => this.log("tick failed", { error: (e as Error).message })), everyMs);
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await this.running?.catch(() => undefined);
  }

  /** One pass. Concurrent callers share the pass in flight. */
  tick(): Promise<TickReport> {
    if (!this.running) this.running = this.pass().finally(() => (this.running = null));
    return this.running;
  }

  private async pass(): Promise<TickReport> {
    this.metrics.ticks++;
    const rep: TickReport = { closed: [], started: [], resolved: [], failed: [], voided: [], settled: [], quoted: [] };
    const contracts = await this.w.atCommitted((m) => m.contracts().map((c) => c.id));
    for (const id of contracts) {
      const c = this.w.machine.contract(id);
      if (!c) continue;
      const now = this.w.now();
      if (c.status === "OPEN" && now >= c.spec.closeAt) {
        if ((await this.w.submit({ type: "CloseTrading", contractId: id })).ok) rep.closed.push(id);
        continue;
      }
      if (c.status === "OPEN" && this.opts.mm) {
        if (await this.quoteIfStale(c, now)) rep.quoted.push(id);
        continue;
      }
      if (c.status === "CLOSED" && now >= c.finalityUntil) {
        if ((await this.w.submit({ type: "BeginResolution", contractId: id })).ok) rep.started.push(id);
      }
      const c2 = this.w.machine.contract(id)!;
      if (c2.status === "RESOLVING") {
        if (now >= c2.resolveDeadline) {
          const r = await this.w.submit({ type: "Void", contractId: id, reason: `source unavailable until the deadline (${c2.attempts} failed attempts)`, by: "scheduler" });
          if (r.ok) rep.voided.push(id);
        } else if (c2.lastAttemptAt === null || now - c2.lastAttemptAt >= this.retryMs) {
          const outcome = await this.attempt(c2);
          if (outcome === "resolved") rep.resolved.push(id);
          else rep.failed.push({ id, code: outcome });
        }
        continue;
      }
      if (c2.status === "RESOLVED" && c2.disputeUntil !== null && now >= c2.disputeUntil) {
        const r = await this.w.submit({ type: "Settle", contractId: id });
        if (r.ok && !r.duplicate) rep.settled.push(id);
      }
    }
    return rep;
  }

  private async quoteIfStale(c: Contract, now: number): Promise<boolean> {
    const mm = this.opts.mm!;
    const trades = this.w.machine.trades(c.id);
    const lastId = trades.length ? trades[trades.length - 1]!.id : 0;
    const hit = lastId > c.mm.lastTradeId;
    const stale = c.mm.quotedAt === null || now - c.mm.quotedAt >= mm.refreshMs;
    if (!hit && !stale) return false;
    const r = await this.w.submit({ type: "MarketMake", userId: mm.userId, contractId: c.id, halfSpread: mm.halfSpread, size: mm.size });
    return r.ok;
  }

  /** Read the contract's named source once and log what happened. Never guesses (NFR-2). */
  private async attempt(c: Contract): Promise<"resolved" | string> {
    const adapter = this.sources.get(c.spec.rule.source);
    const now = this.w.now();
    this.metrics.adapterCalls++;
    try {
      const ev = await adapter.fetch(c.spec.rule, { now });
      const r = await this.w.submit(
        { type: "RecordResolution", contractId: c.id, evidence: { source: ev.source, url: ev.url, payloadHash: ev.payloadHash, retrievedAt: ev.retrievedAt, value: ev.value, records: ev.records } },
        { evidence: { ok: true, source: ev.source, url: ev.url, payloadHash: ev.payloadHash, payload: ev.payload, value: ev.value, retrievedAt: ev.retrievedAt, errorCode: null, errorDetail: null } },
      );
      if (r.ok) {
        this.metrics.resolutionLatencyMs.push(Math.max(0, now - c.finalityUntil));
        return "resolved";
      }
      return r.code ?? "REJECTED";
    } catch (e) {
      this.metrics.adapterFailures++;
      const code = e instanceof SourceError ? e.code : "ADAPTER_ERROR";
      const url = e instanceof SourceError && e.url ? e.url : adapter.requestUrl(c.spec.rule);
      const detail = (e as Error).message;
      this.log("source attempt failed", { contract: c.id, code, detail });
      await this.w.submit(
        { type: "ResolutionFailed", contractId: c.id, code, detail, url, retrievedAt: now },
        { evidence: { ok: false, source: c.spec.rule.source, url, payloadHash: null, payload: null, value: null, retrievedAt: now, errorCode: code, errorDetail: detail } },
      );
      return code;
    }
  }
}
