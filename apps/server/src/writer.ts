/**
 * The single writer, following the P2 (Counterpoint) server's durability pattern:
 *
 *   - one writer per database, holding a Postgres session advisory lock;
 *   - commands queue in memory; one loop drains them in batches, assigns contiguous seqs and the
 *     log's timestamps, applies them to the in-memory Foretell machine, then writes the whole
 *     batch (commands + events + projections) in ONE transaction;
 *   - callers are answered only after COMMIT, so an acknowledged command is durable;
 *   - if the commit (or an apply) fails, the in-memory state is thrown away and rebuilt by
 *     replaying the log from Postgres before the next batch. The log is always the truth.
 *
 * Time: `ts` for every command comes from the writer's clock (injectable for tests), never from
 * clients. Lifecycle gates (close, finality, dispute window) and forecast timestamps use it.
 */
import { EventEmitter } from "node:events";
import { checkForetell, Foretell, type FCommand, type FEnvelope, type FResult } from "@foretell/core";
import type { PoolClient } from "pg";
import type { CommitItem, Extra, LogStore } from "./db/store.js";

export const WRITER_LOCK_KEY = 8686_0001;

export class WriterLockedError extends Error {
  constructor() {
    super("another writer holds the log lock; refusing to start a second writer");
    this.name = "WriterLockedError";
  }
}

export class BackpressureError extends Error {
  constructor() {
    super("writer queue is full");
    this.name = "BackpressureError";
  }
}

export interface RecoveryReport {
  replayed: number;
  seq: number;
  stateHash: string;
  violations: number;
  ms: number;
}

interface Pending {
  cmd: FCommand;
  extra?: Extra;
  resolve: (r: FResult) => void;
  reject: (e: Error) => void;
}

export interface WriterOptions {
  now?: () => number;
  maxBatch?: number;
  maxQueue?: number;
  log?: (msg: string, data?: Record<string, unknown>) => void;
}

export async function recoverMachine(store: LogStore): Promise<{ m: Foretell; report: RecoveryReport }> {
  const t0 = performance.now();
  const m = new Foretell();
  let replayed = 0;
  for await (const env of store.commands(0)) {
    m.apply(env);
    replayed++;
  }
  const max = await store.maxSeq();
  if (m.seq !== max) throw new Error(`recovery stopped at seq ${m.seq} but the log ends at ${max}`);
  return { m, report: { replayed, seq: m.seq, stateHash: m.ex.stateHash(), violations: checkForetell(m).length, ms: Math.round(performance.now() - t0) } };
}

export class Writer extends EventEmitter {
  private m: Foretell;
  private queue: Pending[] = [];
  private draining = false;
  private closed = false;
  private lastTs = 0;
  private lockClient: PoolClient | null = null;
  private idle: Array<() => void> = [];
  readonly now: () => number;
  private readonly maxBatch: number;
  private readonly maxQueue: number;
  private readonly log: NonNullable<WriterOptions["log"]>;
  readonly metrics = { batches: 0, commands: 0, commitFailures: 0, recoveries: 0 };
  lastRecovery: RecoveryReport;

  private constructor(
    readonly store: LogStore,
    m: Foretell,
    report: RecoveryReport,
    opts: WriterOptions,
  ) {
    super();
    this.m = m;
    this.lastRecovery = report;
    this.now = opts.now ?? Date.now;
    this.maxBatch = opts.maxBatch ?? 200;
    this.maxQueue = opts.maxQueue ?? 10_000;
    this.log = opts.log ?? (() => undefined);
  }

  static async open(store: LogStore, opts: WriterOptions = {}): Promise<Writer> {
    const lockClient = await store.pool.connect();
    const got = await lockClient.query<{ ok: boolean }>("SELECT pg_try_advisory_lock($1) AS ok", [WRITER_LOCK_KEY]);
    if (!got.rows[0]?.ok) {
      lockClient.release();
      throw new WriterLockedError();
    }
    try {
      const { m, report } = await recoverMachine(store);
      const w = new Writer(store, m, report, opts);
      w.lockClient = lockClient;
      w.log("recovered", { ...report });
      return w;
    } catch (e) {
      await lockClient.query("SELECT pg_advisory_unlock($1)", [WRITER_LOCK_KEY]).catch(() => undefined);
      lockClient.release();
      throw e;
    }
  }

  /** Read-only view of the committed state. Only the writer mutates it. */
  get machine(): Foretell {
    return this.m;
  }

  get queueDepth(): number {
    return this.queue.length;
  }

  /** Run `fn` against committed state (after any in-flight batch). */
  atCommitted<T>(fn: (m: Foretell) => T): Promise<T> {
    if (!this.draining) return Promise.resolve(fn(this.m));
    return new Promise((resolve, reject) => {
      this.idle.push(() => {
        try {
          resolve(fn(this.m));
        } catch (e) {
          reject(e as Error);
        }
      });
    });
  }

  submit(cmd: FCommand, extra?: Extra): Promise<FResult> {
    if (this.closed) return Promise.reject(new Error("writer closed"));
    if (this.queue.length >= this.maxQueue) return Promise.reject(new BackpressureError());
    return new Promise((resolve, reject) => {
      this.queue.push({ cmd, extra, resolve, reject });
      if (!this.draining) {
        this.draining = true;
        setImmediate(() => void this.drain());
      }
    });
  }

  async close(): Promise<void> {
    this.closed = true;
    while (this.draining) await new Promise((r) => setTimeout(r, 5));
    if (this.lockClient) {
      await this.lockClient.query("SELECT pg_advisory_unlock($1)", [WRITER_LOCK_KEY]).catch(() => undefined);
      this.lockClient.release();
      this.lockClient = null;
    }
  }

  private async drain(): Promise<void> {
    try {
      while (this.queue.length) await this.runBatch(this.queue.splice(0, this.maxBatch));
    } finally {
      this.draining = false;
      for (const f of this.idle.splice(0)) f();
      if (this.queue.length && !this.draining) {
        this.draining = true;
        setImmediate(() => void this.drain());
      }
    }
  }

  private async runBatch(batch: Pending[]): Promise<void> {
    const items: CommitItem[] = [];
    const answers: Array<{ p: Pending; r: FResult }> = [];
    let failure: Error | null = null;

    for (const p of batch) {
      // Idempotent retries (known clientOrderId, already-settled contract) are answered from
      // state and never logged.
      const known = this.m.precheck(p.cmd);
      if (known) {
        answers.push({ p, r: known });
        continue;
      }
      this.lastTs = Math.max(this.lastTs, this.now());
      const env: FEnvelope = { seq: this.m.seq + 1, ts: this.lastTs, cmd: p.cmd };
      try {
        const result = this.m.apply(env);
        items.push({ env, result, extra: p.extra });
        answers.push({ p, r: result });
      } catch (e) {
        failure = e instanceof Error ? e : new Error(String(e));
        this.log("apply failed; rebuilding from log", { error: failure.message });
        break;
      }
    }

    if (!failure) {
      try {
        await this.store.commitBatch(items, this.m);
      } catch (e) {
        failure = e instanceof Error ? e : new Error(String(e));
        this.metrics.commitFailures++;
        this.log("commit failed; rebuilding from log", { error: failure.message });
      }
    }

    if (failure) {
      // Rebuild first, then answer, so nobody who saw the error can read the unlogged state.
      const err = new Error(`command not applied: ${failure.message}`);
      try {
        const { m, report } = await recoverMachine(this.store);
        this.m = m;
        this.lastRecovery = report;
        this.metrics.recoveries++;
        for (const p of batch) p.reject(err);
      } catch (e) {
        for (const p of batch) p.reject(err);
        this.closed = true;
        for (const p of this.queue.splice(0)) p.reject(new Error("writer stopped: log unavailable"));
        this.emit("fatal", e);
      }
      return;
    }

    this.metrics.batches++;
    this.metrics.commands += items.length;
    for (const { p, r } of answers) p.resolve(r);
    if (items.length) this.emit("committed", items, this.m);
  }
}
