/**
 * Foretell: the deterministic state machine for a points-only prediction market.
 *
 * It wraps one P2 `Exchange` (matching and the double-entry ledger are NOT reimplemented here)
 * and adds the prediction-market layer on top:
 *   - Charter (83): contract registry, lifecycle, rule freeze at first trade (INV-5)
 *   - Foretell (86): complete-set minting backed by escrow (INV-1), YES/NO books on the engine
 *   - Verdict (84): resolution only after close + finality (INV-4), evidence (INV-6), disputes
 *   - settlement: once (INV-2), paying out exactly the escrow (INV-3)
 *   - Spreadcraft (88): the MarketMake command
 *   - forecasts: one hash chain (INV-7)
 *
 * Like the engine, it has exactly one mutator, `apply({ seq, ts, cmd })`. Time comes only from the
 * envelope's `ts` (assigned by the log), never from the clock, so replaying the same log rebuilds
 * the same state. Business rejections return `{ ok: false, code }` and change nothing in Foretell's
 * own state; anything thrown is a bug and the caller must rebuild from the log.
 *
 * Per contract C<n> on the engine:
 *   assets  C<n>-YES, C<n>-NO          (minted from sys:issuance, one of each per pair)
 *   markets C<n>-YES / PTS, C<n>-NO / PTS  (baseScale 1, tick 1, lot 1: price 1..99 centipoints)
 *   escrow  sys:esc-c<n>  holding PTS   (exactly 100 per outstanding pair)
 */
import {
  Exchange,
  ISSUANCE,
  systemKey,
  type ApplyResult,
  type Command as EngineCommand,
  type EngineEvent,
  type OrderView,
  type TransferLeg,
} from "@counterpoint/engine";
import { appendForecast, type ForecastRecord } from "./forecasts.js";
import { MAX_PRICE, MIN_PRICE, POINT, PTS } from "./points.js";
import { finalityUntil, outcomeOf, ruleHash, SpecSchema, validateSpec, type BinaryOutcome, type ContractSpec, type SourceId } from "./rules.js";
import { planQuotes } from "./spreadcraft.js";

// ----------------------------------------------------------------------------- types

export type ContractStatus = "DRAFT" | "OPEN" | "CLOSED" | "RESOLVING" | "RESOLVED" | "DISPUTED" | "SETTLED" | "VOID";
export type Outcome = BinaryOutcome;
export type Side = "buy" | "sell";

/** Allowed lifecycle transitions (DRAFT → OPEN → CLOSED → RESOLVING → RESOLVED → SETTLED, + DISPUTED, VOID). */
export const TRANSITIONS: Record<ContractStatus, readonly ContractStatus[]> = {
  DRAFT: ["OPEN", "VOID"],
  OPEN: ["CLOSED", "VOID"],
  CLOSED: ["RESOLVING", "VOID"],
  RESOLVING: ["RESOLVED", "VOID"],
  RESOLVED: ["DISPUTED", "SETTLED"],
  DISPUTED: ["RESOLVED", "VOID"],
  SETTLED: [],
  VOID: [],
};
export const canTransition = (from: ContractStatus, to: ContractStatus): boolean => TRANSITIONS[from].includes(to);

export interface ResolutionRecord {
  outcome: Outcome;
  value: number;
  source: SourceId;
  url: string;
  payloadHash: string;
  retrievedAt: number;
  records: number;
  resolvedAt: number;
  seq: number;
}

export interface SettlementRecord {
  kind: "settle" | "void";
  outcome: Outcome | null;
  /** Escrow balance just before paying out (minor units). */
  collateralLocked: number;
  /** Sum of all payouts (minor units). INV-3: equals collateralLocked. */
  paidOut: number;
  holders: number;
  at: number;
  seq: number;
  reason: string | null;
}

export interface Contract {
  id: string;
  spec: ContractSpec;
  status: ContractStatus;
  createdBy: string;
  createdAt: number;
  publishedAt: number | null;
  /** Set at the first accepted order or mint. After this the terms can't change (INV-5). */
  frozenAt: number | null;
  frozenRuleHash: string | null;
  finalityUntil: number;
  resolveDeadline: number;
  attempts: number;
  lastAttemptAt: number | null;
  lastAttemptError: string | null;
  resolution: ResolutionRecord | null;
  disputeUntil: number | null;
  settlement: SettlementRecord | null;
  closedAt: number | null;
  mm: { fair: number; lastTradeId: number; quotedAt: number | null };
  stats: { trades: number; volumeShares: number; volumeNotional: number; lastYesPrice: number | null; lastTradeAt: number | null };
}

export interface TradePoint {
  id: number;
  ts: number;
  outcome: Outcome;
  price: number;
  /** YES-equivalent price (a NO trade at p is YES at 100 - p). */
  yesPrice: number;
  qty: number;
  buyer: string;
  seller: string;
}

export interface Dispute {
  id: number;
  contractId: string;
  openedBy: string;
  reason: string;
  status: "OPEN" | "UPHELD" | "VOIDED";
  openedAt: number;
  decidedAt: number | null;
  reviewer: string | null;
  note: string | null;
}

export interface User {
  id: string;
  kind: "human" | "bot";
  createdAt: number;
  deleted: boolean;
}

export interface Flow {
  /** Points spent on this contract (buys + mints), minor units. */
  spent: number;
  /** Points received from this contract (sells + merges + payouts), minor units. */
  received: number;
}

export interface EvidenceInput {
  source: SourceId;
  url: string;
  payloadHash: string;
  retrievedAt: number;
  value: number;
  records: number;
}

export type FCommand =
  | { type: "RegisterUser"; userId: string; kind: "human" | "bot"; grant: number }
  | { type: "DeleteUser"; userId: string }
  | { type: "CreateContract"; createdBy: string; spec: unknown }
  | { type: "EditContract"; contractId: string; spec: unknown }
  | { type: "PublishContract"; contractId: string }
  | { type: "Mint"; userId: string; contractId: string; pairs: number }
  | { type: "Merge"; userId: string; contractId: string; pairs: number }
  | {
      type: "PlaceOrder";
      userId: string;
      contractId: string;
      outcome: Outcome;
      side: Side;
      orderType: "limit" | "market";
      tif: "GTC" | "IOC";
      price?: number | null;
      qty: number;
      clientOrderId: string;
    }
  | { type: "CancelOrder"; userId: string; orderId: number }
  | { type: "MarketMake"; userId: string; contractId: string; halfSpread: number; size: number }
  | { type: "CloseTrading"; contractId: string }
  | { type: "BeginResolution"; contractId: string }
  | { type: "ResolutionFailed"; contractId: string; code: string; detail: string; url: string; retrievedAt: number }
  | { type: "RecordResolution"; contractId: string; evidence: EvidenceInput }
  | { type: "OpenDispute"; contractId: string; userId: string; reason: string }
  | { type: "DecideDispute"; disputeId: number; decision: "uphold" | "void"; reviewer: string; note: string }
  | { type: "Settle"; contractId: string }
  | { type: "Void"; contractId: string; reason: string; by: "scheduler" | "admin" }
  | { type: "Forecast"; userId: string; contractId: string; probability: number };

export interface FEnvelope {
  seq: number;
  ts: number;
  cmd: FCommand;
}

export type FEventType =
  | "UserRegistered"
  | "UserDeleted"
  | "ContractCreated"
  | "ContractEdited"
  | "ContractPublished"
  | "ContractFrozen"
  | "TradingClosed"
  | "ResolutionStarted"
  | "ResolutionAttemptFailed"
  | "Resolved"
  | "DisputeOpened"
  | "DisputeDecided"
  | "Settled"
  | "Voided"
  | "ForecastRecorded"
  | "Minted"
  | "Merged"
  | "Quoted";

export interface FEvent {
  eventSeq: number;
  seq: number;
  ts: number;
  type: FEventType;
  contractId: string | null;
  data: Record<string, unknown>;
}

export interface FResult {
  seq: number;
  ok: boolean;
  code: string | null;
  detail: string | null;
  /** Command-specific answer (the order, the contract id, the forecast...). */
  data: Record<string, unknown>;
  events: FEvent[];
  engine: ApplyResult[];
  /** True when the command was a retry answered from state (nothing changed). */
  duplicate: boolean;
}

/** A bug: an invariant was about to break. Callers must discard this state and rebuild from the log. */
export class ForetellBug extends Error {
  constructor(
    readonly invariant: string,
    message: string,
  ) {
    super(`${invariant}: ${message}`);
    this.name = "ForetellBug";
  }
}

class Reject extends Error {
  constructor(
    readonly code: string,
    readonly detail: string | null = null,
  ) {
    super(code);
  }
}

// ----------------------------------------------------------------------------- naming

export const yesAsset = (id: string): string => `${id}-YES`;
export const noAsset = (id: string): string => `${id}-NO`;
export const assetOf = (id: string, o: Outcome): string => (o === "YES" ? yesAsset(id) : noAsset(id));
export const escrowName = (id: string): string => `esc-${id.toLowerCase()}`;
export const escrowAccount = (id: string): string => `sys:${escrowName(id)}`;
export const escrowKey = (id: string): string => systemKey(escrowName(id), PTS);
export const issuanceKey = (asset: string): string => systemKey(ISSUANCE, asset);

const CONTRACT_ID = /^C[1-9][0-9]{0,8}$/;
const USER_ID = /^[A-Za-z0-9_-]{1,64}$/;
const CLIENT_ID = /^[A-Za-z0-9_.:-]{1,64}$/;
const isInt = (n: unknown, lo: number, hi: number): n is number => typeof n === "number" && Number.isInteger(n) && n >= lo && n <= hi;
const MAX_GRANT = 10_000_000 * POINT;
const MAX_QTY = 100_000;

interface Ctx {
  seq: number;
  ts: number;
  events: FEvent[];
  engine: ApplyResult[];
}

// ----------------------------------------------------------------------------- machine

export class Foretell {
  readonly ex = new Exchange();
  private _seq = 0;
  private eventSeq = 0;
  private nextContract = 1;
  private nextDispute = 1;
  private readonly _users = new Map<string, User>();
  private readonly _contracts = new Map<string, Contract>();
  private readonly symbolIndex = new Map<string, { contractId: string; outcome: Outcome }>();
  private readonly _disputes = new Map<number, Dispute>();
  private readonly _forecasts: ForecastRecord[] = [];
  private readonly _trades = new Map<string, TradePoint[]>();
  private readonly _flows = new Map<string, Flow>();
  private _granted = 0;

  get seq(): number {
    return this._seq;
  }
  /** Total points ever granted (the only way PTS enters the system, INV-8). */
  get granted(): number {
    return this._granted;
  }

  // ------------------------------------------------------------------ reads

  user(id: string): User | undefined {
    return this._users.get(id);
  }
  users(): User[] {
    return [...this._users.values()];
  }
  contract(id: string): Contract | undefined {
    return this._contracts.get(id);
  }
  contracts(): Contract[] {
    return [...this._contracts.values()];
  }
  dispute(id: number): Dispute | undefined {
    return this._disputes.get(id);
  }
  disputes(contractId?: string): Dispute[] {
    const all = [...this._disputes.values()];
    return contractId ? all.filter((d) => d.contractId === contractId) : all;
  }
  forecasts(): readonly ForecastRecord[] {
    return this._forecasts;
  }
  trades(contractId: string): readonly TradePoint[] {
    return this._trades.get(contractId) ?? [];
  }
  flow(userId: string, contractId: string): Flow {
    return this._flows.get(`${userId}\u0000${contractId}`) ?? { spent: 0, received: 0 };
  }
  symbolOf(contractId: string, o: Outcome): string {
    return assetOf(contractId, o);
  }
  marketOfSymbol(symbol: string): { contractId: string; outcome: Outcome } | undefined {
    return this.symbolIndex.get(symbol);
  }
  /** Total (available + reserved) holding of an asset. */
  holding(userId: string, asset: string): number {
    return Number(this.ex.ledger.available(userId, asset) + this.ex.ledger.reserved(userId, asset));
  }
  /** Outstanding complete sets for a contract = YES supply (= NO supply, INV-1). */
  supply(contractId: string, o: Outcome): number {
    return Number(-this.ex.ledger.balance(issuanceKey(assetOf(contractId, o))));
  }
  escrow(contractId: string): number {
    return Number(this.ex.ledger.balance(escrowKey(contractId)));
  }
  openOrders(userId?: string, contractId?: string): OrderView[] {
    const all = this.ex.openOrders(userId ? { accountId: userId } : {});
    return contractId ? all.filter((o) => this.symbolIndex.get(o.symbol)?.contractId === contractId) : all;
  }

  /**
   * Idempotency pre-check (like the P2 writer's): a retried order with a known clientOrderId, or a
   * Settle for an already-settled contract, is answered from state and need not be logged.
   */
  precheck(cmd: FCommand): FResult | null {
    if (cmd.type === "PlaceOrder") {
      const engineCmd = this.orderCommand(cmd);
      if (!engineCmd) return null;
      const known = this.ex.lookupClientOrder(engineCmd);
      if (!known) return null;
      return known.sameParams
        ? this.answer(true, null, null, { order: known.order }, true)
        : this.answer(false, "DUPLICATE_ORDER", "clientOrderId reused with different parameters", {}, true);
    }
    if (cmd.type === "Settle") {
      const c = this._contracts.get(cmd.contractId);
      if (c?.settlement) return this.answer(c.settlement.kind === "settle", c.settlement.kind === "settle" ? null : "ALREADY_VOID", null, { settlement: c.settlement }, true);
    }
    return null;
  }

  private answer(ok: boolean, code: string | null, detail: string | null, data: Record<string, unknown>, duplicate: boolean): FResult {
    return { seq: this._seq, ok, code, detail, data, events: [], engine: [], duplicate };
  }

  // ------------------------------------------------------------------ the mutator

  apply(env: FEnvelope): FResult {
    if (env.seq !== this._seq + 1) throw new ForetellBug("LOG", `expected seq ${this._seq + 1}, got ${env.seq}`);
    this._seq = env.seq;
    const ctx: Ctx = { seq: env.seq, ts: env.ts, events: [], engine: [] };
    try {
      const data = this.dispatch(env.cmd, ctx);
      return { seq: env.seq, ok: true, code: null, detail: null, data, events: ctx.events, engine: ctx.engine, duplicate: false };
    } catch (e) {
      if (e instanceof Reject) {
        return { seq: env.seq, ok: false, code: e.code, detail: e.detail, data: {}, events: ctx.events, engine: ctx.engine, duplicate: false };
      }
      throw e;
    }
  }

  private dispatch(cmd: FCommand, ctx: Ctx): Record<string, unknown> {
    switch (cmd.type) {
      case "RegisterUser":
        return this.registerUser(cmd, ctx);
      case "DeleteUser":
        return this.deleteUser(cmd.userId, ctx);
      case "CreateContract":
        return this.createContract(cmd.createdBy, cmd.spec, ctx);
      case "EditContract":
        return this.editContract(cmd.contractId, cmd.spec, ctx);
      case "PublishContract":
        return this.publish(cmd.contractId, ctx);
      case "Mint":
        return this.mint(cmd.userId, cmd.contractId, cmd.pairs, ctx);
      case "Merge":
        return this.merge(cmd.userId, cmd.contractId, cmd.pairs, ctx);
      case "PlaceOrder":
        return this.placeOrder(cmd, ctx);
      case "CancelOrder":
        return this.cancelOrder(cmd.userId, cmd.orderId, ctx);
      case "MarketMake":
        return this.marketMake(cmd, ctx);
      case "CloseTrading":
        return this.closeTrading(cmd.contractId, ctx);
      case "BeginResolution":
        return this.beginResolution(cmd.contractId, ctx);
      case "ResolutionFailed":
        return this.resolutionFailed(cmd, ctx);
      case "RecordResolution":
        return this.recordResolution(cmd.contractId, cmd.evidence, ctx);
      case "OpenDispute":
        return this.openDispute(cmd, ctx);
      case "DecideDispute":
        return this.decideDispute(cmd, ctx);
      case "Settle":
        return this.settle(cmd.contractId, ctx);
      case "Void":
        return this.voidContract(cmd.contractId, cmd.reason, cmd.by, ctx);
      case "Forecast":
        return this.forecast(cmd, ctx);
      default: {
        const never: never = cmd;
        throw new Reject("UNKNOWN_COMMAND", (never as { type: string }).type);
      }
    }
  }

  // ------------------------------------------------------------------ helpers

  private emit(ctx: Ctx, type: FEventType, contractId: string | null, data: Record<string, unknown> = {}): void {
    ctx.events.push({ eventSeq: ++this.eventSeq, seq: ctx.seq, ts: ctx.ts, type, contractId, data });
  }

  private engine(ctx: Ctx, cmd: EngineCommand): ApplyResult {
    const r = this.ex.apply({ seq: this.ex.seq + 1, ts: ctx.ts, cmd });
    ctx.engine.push(r);
    for (const e of r.events) this.observe(e);
    return r;
  }

  /** An engine command that must succeed (its preconditions were checked). Failure is a bug. */
  private must(ctx: Ctx, cmd: EngineCommand, what: string): ApplyResult {
    const r = this.engine(ctx, cmd);
    if (r.outcome.kind === "rejected") throw new ForetellBug("ENGINE", `${what} rejected: ${r.outcome.reason} ${r.outcome.detail ?? ""}`);
    return r;
  }

  private observe(e: EngineEvent): void {
    if (e.type !== "Trade") return;
    const t = e.trade;
    const m = this.symbolIndex.get(t.symbol);
    if (!m) return;
    const c = this._contracts.get(m.contractId)!;
    const price = Number(t.price);
    const qty = Number(t.qty);
    const yesPrice = m.outcome === "YES" ? price : POINT - price;
    c.stats.trades++;
    c.stats.volumeShares += qty;
    c.stats.volumeNotional += price * qty;
    c.stats.lastYesPrice = yesPrice;
    c.stats.lastTradeAt = t.ts;
    const list = this._trades.get(c.id) ?? [];
    list.push({ id: t.id, ts: t.ts, outcome: m.outcome, price, yesPrice, qty, buyer: t.buyAccountId, seller: t.sellAccountId });
    this._trades.set(c.id, list);
    this.addFlow(t.buyAccountId, c.id, price * qty, 0);
    this.addFlow(t.sellAccountId, c.id, 0, price * qty);
  }

  private addFlow(userId: string, contractId: string, spent: number, received: number): void {
    const k = `${userId}\u0000${contractId}`;
    const f = this._flows.get(k) ?? { spent: 0, received: 0 };
    f.spent += spent;
    f.received += received;
    this._flows.set(k, f);
  }

  private needUser(id: string): User {
    const u = typeof id === "string" ? this._users.get(id) : undefined;
    if (!u) throw new Reject("USER_NOT_FOUND");
    if (u.deleted) throw new Reject("USER_DELETED");
    return u;
  }

  private needContract(id: string): Contract {
    const c = typeof id === "string" && CONTRACT_ID.test(id) ? this._contracts.get(id) : undefined;
    if (!c) throw new Reject("CONTRACT_NOT_FOUND");
    return c;
  }

  private setStatus(c: Contract, to: ContractStatus): void {
    if (!canTransition(c.status, to)) throw new ForetellBug("LIFECYCLE", `${c.id}: ${c.status} -> ${to}`);
    c.status = to;
  }

  /** INV-4: trading (orders, mints, merges, forecasts) only while OPEN and before close. */
  private needTradable(c: Contract, ts: number): void {
    if (c.status !== "OPEN") throw new Reject("TRADING_CLOSED", `contract is ${c.status}`);
    if (ts >= c.spec.closeAt) throw new Reject("TRADING_CLOSED", "the contract's close time has passed");
  }

  /** INV-5: the first accepted order or mint freezes the terms. */
  private freeze(c: Contract, ctx: Ctx): void {
    if (c.frozenAt !== null) return;
    c.frozenAt = ctx.ts;
    c.frozenRuleHash = ruleHash(c.spec.rule);
    this.emit(ctx, "ContractFrozen", c.id, { ruleHash: c.frozenRuleHash });
  }

  // ------------------------------------------------------------------ users

  private registerUser(cmd: Extract<FCommand, { type: "RegisterUser" }>, ctx: Ctx) {
    if (typeof cmd.userId !== "string" || !USER_ID.test(cmd.userId) || cmd.userId.startsWith("sys")) throw new Reject("INVALID_USER_ID");
    if (cmd.kind !== "human" && cmd.kind !== "bot") throw new Reject("INVALID_USER_KIND");
    if (!isInt(cmd.grant, 0, MAX_GRANT)) throw new Reject("INVALID_GRANT");
    if (this._users.has(cmd.userId)) throw new Reject("USER_EXISTS");
    this.must(ctx, { type: "CreateAccount", accountId: cmd.userId }, "create account");
    // Points grant: simulated issuance with no cash value (INV-8). There is no inverse operation.
    if (cmd.grant > 0) this.must(ctx, { type: "Deposit", accountId: cmd.userId, asset: PTS, amount: BigInt(cmd.grant) }, "points grant");
    this._granted += cmd.grant;
    this._users.set(cmd.userId, { id: cmd.userId, kind: cmd.kind, createdAt: ctx.ts, deleted: false });
    this.emit(ctx, "UserRegistered", null, { userId: cmd.userId, kind: cmd.kind, grant: cmd.grant });
    return { userId: cmd.userId };
  }

  /** Personal data lives outside the log; here we only stop the account. The ledger is untouched. */
  private deleteUser(userId: string, ctx: Ctx) {
    const u = this.needUser(userId);
    const symbols = new Set(this.ex.openOrders({ accountId: userId }).map((o) => o.symbol));
    for (const symbol of [...symbols].sort()) this.must(ctx, { type: "CancelAll", symbol, accountId: userId, reason: "USER" }, "cancel on delete");
    u.deleted = true;
    this.emit(ctx, "UserDeleted", null, { userId });
    return { userId };
  }

  // ------------------------------------------------------------------ Charter: registry

  private parseSpec(spec: unknown, ts: number): ContractSpec {
    const v = validateSpec(spec, ts);
    if (!v.ok) throw new Reject("INVALID_CONTRACT", v.problems.map((p) => `${p.path}: ${p.message}`).join("; "));
    return v.spec;
  }

  private createContract(createdBy: string, specIn: unknown, ctx: Ctx) {
    if (typeof createdBy !== "string" || createdBy.length === 0 || createdBy.length > 64) throw new Reject("INVALID_AUTHOR");
    const spec = this.parseSpec(specIn, ctx.ts);
    const id = `C${this.nextContract++}`;
    const c: Contract = {
      id,
      spec,
      status: "DRAFT",
      createdBy,
      createdAt: ctx.ts,
      publishedAt: null,
      frozenAt: null,
      frozenRuleHash: null,
      finalityUntil: finalityUntil(spec),
      resolveDeadline: finalityUntil(spec) + spec.resolveDeadlineMs,
      attempts: 0,
      lastAttemptAt: null,
      lastAttemptError: null,
      resolution: null,
      disputeUntil: null,
      settlement: null,
      closedAt: null,
      mm: { fair: spec.initialProbability, lastTradeId: 0, quotedAt: null },
      stats: { trades: 0, volumeShares: 0, volumeNotional: 0, lastYesPrice: null, lastTradeAt: null },
    };
    this._contracts.set(id, c);
    this.emit(ctx, "ContractCreated", id, { createdBy, ruleHash: ruleHash(spec.rule) });
    return { contractId: id };
  }

  private editContract(contractId: string, specIn: unknown, ctx: Ctx) {
    const c = this.needContract(contractId);
    if (c.frozenAt !== null) throw new Reject("CONTRACT_FROZEN", `terms frozen at the first trade (${new Date(c.frozenAt).toISOString()})`);
    if (c.status !== "DRAFT" && c.status !== "OPEN") throw new Reject("CONTRACT_NOT_EDITABLE", c.status);
    const spec = this.parseSpec(specIn, ctx.ts);
    c.spec = spec;
    c.finalityUntil = finalityUntil(spec);
    c.resolveDeadline = c.finalityUntil + spec.resolveDeadlineMs;
    if (c.mm.quotedAt === null) c.mm.fair = spec.initialProbability;
    this.emit(ctx, "ContractEdited", c.id, { ruleHash: ruleHash(spec.rule) });
    return { contractId: c.id };
  }

  private publish(contractId: string, ctx: Ctx) {
    const c = this.needContract(contractId);
    if (c.status !== "DRAFT") throw new Reject("NOT_DRAFT", c.status);
    this.parseSpec(c.spec, ctx.ts); // timing re-checked at publication
    for (const o of ["YES", "NO"] as const) {
      const symbol = assetOf(c.id, o);
      this.must(
        ctx,
        { type: "CreateMarket", market: { symbol, base: symbol, quote: PTS, baseScale: 1n, tickSize: 1n, lotSize: 1n, minNotional: 0n } },
        "create market",
      );
      this.symbolIndex.set(symbol, { contractId: c.id, outcome: o });
    }
    this.setStatus(c, "OPEN");
    c.publishedAt = ctx.ts;
    this.emit(ctx, "ContractPublished", c.id, { closeAt: c.spec.closeAt, finalityUntil: c.finalityUntil, ruleHash: ruleHash(c.spec.rule) });
    return { contractId: c.id };
  }

  // ------------------------------------------------------------------ complete sets (INV-1)

  private mintLegs(userId: string, contractId: string, pairs: number): TransferLeg[] {
    const p = BigInt(pairs);
    return [
      { account: userId, asset: PTS, amount: -p * BigInt(POINT) },
      { account: escrowAccount(contractId), asset: PTS, amount: p * BigInt(POINT) },
      { account: `sys:${ISSUANCE}`, asset: yesAsset(contractId), amount: -p },
      { account: userId, asset: yesAsset(contractId), amount: p },
      { account: `sys:${ISSUANCE}`, asset: noAsset(contractId), amount: -p },
      { account: userId, asset: noAsset(contractId), amount: p },
    ];
  }

  private mint(userId: string, contractId: string, pairs: number, ctx: Ctx) {
    this.needUser(userId);
    const c = this.needContract(contractId);
    this.needTradable(c, ctx.ts);
    if (!isInt(pairs, 1, MAX_QTY)) throw new Reject("INVALID_QUANTITY", `pairs must be 1..${MAX_QTY}`);
    const r = this.engine(ctx, { type: "Transfer", kind: "mint", memo: c.id, legs: this.mintLegs(userId, c.id, pairs) });
    if (r.outcome.kind === "rejected") throw new Reject(r.outcome.reason, r.outcome.detail ?? null);
    this.addFlow(userId, c.id, pairs * POINT, 0);
    this.freeze(c, ctx);
    this.emit(ctx, "Minted", c.id, { userId, pairs });
    return { pairs, cost: pairs * POINT };
  }

  private merge(userId: string, contractId: string, pairs: number, ctx: Ctx) {
    this.needUser(userId);
    const c = this.needContract(contractId);
    this.needTradable(c, ctx.ts);
    if (!isInt(pairs, 1, MAX_QTY)) throw new Reject("INVALID_QUANTITY", `pairs must be 1..${MAX_QTY}`);
    const legs = this.mintLegs(userId, c.id, pairs).map((l) => ({ ...l, amount: -l.amount }));
    const r = this.engine(ctx, { type: "Transfer", kind: "merge", memo: c.id, legs });
    if (r.outcome.kind === "rejected") throw new Reject(r.outcome.reason, r.outcome.detail ?? null);
    this.addFlow(userId, c.id, 0, pairs * POINT);
    this.emit(ctx, "Merged", c.id, { userId, pairs });
    return { pairs, proceeds: pairs * POINT };
  }

  // ------------------------------------------------------------------ trading on the P2 book

  private orderCommand(cmd: Extract<FCommand, { type: "PlaceOrder" }>): Extract<EngineCommand, { type: "PlaceOrder" }> | null {
    if (cmd.outcome !== "YES" && cmd.outcome !== "NO") return null;
    if (!isInt(cmd.qty, 1, MAX_QTY)) return null;
    if (cmd.price !== undefined && cmd.price !== null && !isInt(cmd.price, MIN_PRICE, MAX_PRICE)) return null;
    if (typeof cmd.clientOrderId !== "string" || !CLIENT_ID.test(cmd.clientOrderId)) return null;
    return {
      type: "PlaceOrder",
      accountId: cmd.userId,
      symbol: assetOf(cmd.contractId, cmd.outcome),
      clientOrderId: cmd.clientOrderId,
      side: cmd.side,
      orderType: cmd.orderType,
      tif: cmd.tif,
      price: cmd.price === undefined || cmd.price === null ? null : BigInt(cmd.price),
      qty: BigInt(cmd.qty),
    };
  }

  private placeOrder(cmd: Extract<FCommand, { type: "PlaceOrder" }>, ctx: Ctx) {
    this.needUser(cmd.userId);
    const c = this.needContract(cmd.contractId);
    this.needTradable(c, ctx.ts);
    if (cmd.orderType === "limit" && (cmd.price === undefined || cmd.price === null)) throw new Reject("INVALID_PRICE", "limit orders need a price");
    if (cmd.price !== undefined && cmd.price !== null && !isInt(cmd.price, MIN_PRICE, MAX_PRICE)) {
      throw new Reject("INVALID_PRICE", `price is in hundredths of a point, ${MIN_PRICE}..${MAX_PRICE}`);
    }
    const engineCmd = this.orderCommand(cmd);
    if (!engineCmd) throw new Reject("INVALID_ORDER");
    return this.submitOrder(c, engineCmd, ctx);
  }

  private submitOrder(c: Contract, engineCmd: Extract<EngineCommand, { type: "PlaceOrder" }>, ctx: Ctx) {
    const r = this.engine(ctx, engineCmd);
    if (r.outcome.kind === "rejected") throw new Reject(r.outcome.reason, r.outcome.detail ?? null);
    if (r.outcome.kind !== "order") throw new ForetellBug("ENGINE", "unexpected outcome for PlaceOrder");
    const order = r.outcome.order;
    if (order.state === "REJECTED") throw new Reject(order.rejectReason ?? "REJECTED");
    this.freeze(c, ctx);
    return { order };
  }

  private cancelOrder(userId: string, orderId: number, ctx: Ctx) {
    this.needUser(userId);
    if (!isInt(orderId, 1, Number.MAX_SAFE_INTEGER)) throw new Reject("ORDER_NOT_FOUND");
    const r = this.engine(ctx, { type: "CancelOrder", accountId: userId, orderId });
    if (r.outcome.kind === "rejected") throw new Reject(r.outcome.reason, r.outcome.detail ?? null);
    return { order: r.outcome.kind === "cancel" ? r.outcome.order : null };
  }

  // ------------------------------------------------------------------ Spreadcraft

  private marketMake(cmd: Extract<FCommand, { type: "MarketMake" }>, ctx: Ctx) {
    const u = this.needUser(cmd.userId);
    if (u.kind !== "bot") throw new Reject("NOT_A_BOT");
    const c = this.needContract(cmd.contractId);
    this.needTradable(c, ctx.ts);
    if (!isInt(cmd.halfSpread, 1, 20) || !isInt(cmd.size, 1, 10_000)) throw new Reject("INVALID_PARAMS");
    for (const o of ["YES", "NO"] as const) {
      this.must(ctx, { type: "CancelAll", symbol: assetOf(c.id, o), accountId: u.id, reason: "USER" }, "requote cancel");
    }
    const trades = this.trades(c.id);
    const last = trades.length ? trades[trades.length - 1]! : null;
    const fresh = last && last.id > c.mm.lastTradeId ? last.yesPrice : null;
    const plan = planQuotes({
      fair: c.mm.fair,
      lastYesPrice: fresh,
      yes: this.holding(u.id, yesAsset(c.id)),
      no: this.holding(u.id, noAsset(c.id)),
      points: Number(this.ex.ledger.available(u.id, PTS)),
      halfSpread: cmd.halfSpread,
      size: cmd.size,
    });
    if (plan.mintPairs > 0) this.mint(u.id, c.id, plan.mintPairs, ctx);
    let placed = 0;
    plan.quotes.forEach((q, k) => {
      const r = this.engine(ctx, {
        type: "PlaceOrder",
        accountId: u.id,
        symbol: assetOf(c.id, q.outcome),
        clientOrderId: `mm.${c.id}.${ctx.seq}.${k}`,
        side: q.side,
        orderType: "limit",
        tif: "GTC",
        price: BigInt(q.price),
        qty: BigInt(q.qty),
      });
      if (r.outcome.kind === "order" && r.outcome.order.state !== "REJECTED") placed++;
    });
    if (placed > 0) this.freeze(c, ctx);
    const all = this.trades(c.id);
    c.mm = { fair: plan.fair, lastTradeId: all.length ? all[all.length - 1]!.id : c.mm.lastTradeId, quotedAt: ctx.ts };
    this.emit(ctx, "Quoted", c.id, { fair: plan.fair, centre: plan.centre, minted: plan.mintPairs, placed });
    return { fair: plan.fair, centre: plan.centre, placed, minted: plan.mintPairs };
  }

  // ------------------------------------------------------------------ Verdict: close and resolve

  private closeMarkets(c: Contract, ctx: Ctx): void {
    for (const o of ["YES", "NO"] as const) {
      const symbol = assetOf(c.id, o);
      if (this.ex.market(symbol)?.status !== "closed") this.must(ctx, { type: "SetMarketStatus", symbol, status: "closed" }, "close market");
    }
  }

  private closeTrading(contractId: string, ctx: Ctx) {
    const c = this.needContract(contractId);
    if (c.status !== "OPEN") throw new Reject("NOT_OPEN", c.status);
    if (ctx.ts < c.spec.closeAt) throw new Reject("TOO_EARLY", "close time not reached");
    this.closeMarkets(c, ctx);
    this.setStatus(c, "CLOSED");
    c.closedAt = ctx.ts;
    this.emit(ctx, "TradingClosed", c.id, {});
    return { status: c.status };
  }

  private beginResolution(contractId: string, ctx: Ctx) {
    const c = this.needContract(contractId);
    if (c.status !== "CLOSED") throw new Reject("NOT_CLOSED", c.status);
    if (ctx.ts < c.finalityUntil) throw new Reject("TOO_EARLY", "finality window still running");
    this.setStatus(c, "RESOLVING");
    this.emit(ctx, "ResolutionStarted", c.id, { finalityUntil: c.finalityUntil });
    return { status: c.status };
  }

  private resolutionFailed(cmd: Extract<FCommand, { type: "ResolutionFailed" }>, ctx: Ctx) {
    const c = this.needContract(cmd.contractId);
    if (c.status !== "RESOLVING") throw new Reject("NOT_RESOLVING", c.status);
    c.attempts++;
    c.lastAttemptAt = ctx.ts;
    c.lastAttemptError = `${String(cmd.code).slice(0, 32)}: ${String(cmd.detail).slice(0, 300)}`;
    this.emit(ctx, "ResolutionAttemptFailed", c.id, { code: cmd.code, detail: c.lastAttemptError, url: cmd.url, attempt: c.attempts });
    return { attempts: c.attempts };
  }

  private recordResolution(contractId: string, ev: EvidenceInput, ctx: Ctx) {
    const c = this.needContract(contractId);
    if (c.resolution) throw new Reject("ALREADY_RESOLVED"); // INV-2
    if (c.status !== "RESOLVING") throw new Reject("NOT_RESOLVING", c.status);
    if (ctx.ts < c.finalityUntil) throw new Reject("TOO_EARLY", "finality window still running"); // INV-4
    // INV-6: complete evidence, read from the contract's own frozen source, after finality.
    if (!ev || ev.source !== c.spec.rule.source) throw new Reject("BAD_EVIDENCE", "evidence is not from the contract's named source");
    if (typeof ev.payloadHash !== "string" || !/^[0-9a-f]{64}$/.test(ev.payloadHash)) throw new Reject("BAD_EVIDENCE", "payload hash missing");
    if (typeof ev.url !== "string" || ev.url.length === 0 || ev.url.length > 2048) throw new Reject("BAD_EVIDENCE", "source URL missing");
    if (!isInt(ev.retrievedAt, 0, Number.MAX_SAFE_INTEGER)) throw new Reject("BAD_EVIDENCE", "retrieval time missing");
    if (ev.retrievedAt < c.finalityUntil) throw new Reject("EVIDENCE_TOO_EARLY", "payload was read before the finality window ended");
    if (ev.retrievedAt > ctx.ts) throw new Reject("BAD_EVIDENCE", "retrieval time is in the future");
    if (typeof ev.value !== "number" || !Number.isFinite(ev.value) || ev.value < 0) throw new Reject("BAD_EVIDENCE", "value missing");
    const outcome = outcomeOf(c.spec.rule, ev.value);
    c.resolution = {
      outcome,
      value: ev.value,
      source: ev.source,
      url: ev.url,
      payloadHash: ev.payloadHash,
      retrievedAt: ev.retrievedAt,
      records: isInt(ev.records, 0, 1e9) ? ev.records : 0,
      resolvedAt: ctx.ts,
      seq: ctx.seq,
    };
    c.disputeUntil = ctx.ts + c.spec.disputeWindowMs;
    this.setStatus(c, "RESOLVED");
    this.emit(ctx, "Resolved", c.id, { outcome, value: ev.value, payloadHash: ev.payloadHash, url: ev.url, retrievedAt: ev.retrievedAt, disputeUntil: c.disputeUntil });
    return { outcome, disputeUntil: c.disputeUntil };
  }

  // ------------------------------------------------------------------ disputes

  private openDispute(cmd: Extract<FCommand, { type: "OpenDispute" }>, ctx: Ctx) {
    this.needUser(cmd.userId);
    const c = this.needContract(cmd.contractId);
    if (c.status !== "RESOLVED") throw new Reject("NOT_DISPUTABLE", c.status === "DISPUTED" ? "a dispute is already under review" : c.status);
    if (c.disputeUntil === null || ctx.ts >= c.disputeUntil) throw new Reject("DISPUTE_WINDOW_CLOSED");
    const reason = typeof cmd.reason === "string" ? cmd.reason.trim() : "";
    if (reason.length < 10 || reason.length > 1000) throw new Reject("INVALID_REASON", "10..1000 characters");
    if (this.disputes(c.id).some((d) => d.openedBy === cmd.userId)) throw new Reject("ALREADY_DISPUTED", "one dispute per account per contract");
    const d: Dispute = { id: this.nextDispute++, contractId: c.id, openedBy: cmd.userId, reason, status: "OPEN", openedAt: ctx.ts, decidedAt: null, reviewer: null, note: null };
    this._disputes.set(d.id, d);
    this.setStatus(c, "DISPUTED");
    this.emit(ctx, "DisputeOpened", c.id, { disputeId: d.id, openedBy: d.openedBy });
    return { dispute: d };
  }

  private decideDispute(cmd: Extract<FCommand, { type: "DecideDispute" }>, ctx: Ctx) {
    const d = typeof cmd.disputeId === "number" ? this._disputes.get(cmd.disputeId) : undefined;
    if (!d) throw new Reject("DISPUTE_NOT_FOUND");
    if (d.status !== "OPEN") throw new Reject("DISPUTE_DECIDED", d.status);
    if (cmd.decision !== "uphold" && cmd.decision !== "void") throw new Reject("INVALID_DECISION");
    const c = this.needContract(d.contractId);
    if (c.status !== "DISPUTED") throw new ForetellBug("LIFECYCLE", `${c.id} has an open dispute but is ${c.status}`);
    d.decidedAt = ctx.ts;
    d.reviewer = String(cmd.reviewer).slice(0, 64);
    d.note = String(cmd.note ?? "").slice(0, 1000);
    if (cmd.decision === "uphold") {
      d.status = "UPHELD";
      this.setStatus(c, "RESOLVED");
      this.emit(ctx, "DisputeDecided", c.id, { disputeId: d.id, decision: "uphold" });
      return { dispute: d, status: c.status };
    }
    d.status = "VOIDED";
    this.emit(ctx, "DisputeDecided", c.id, { disputeId: d.id, decision: "void" });
    this.payout(c, "void", `dispute ${d.id} upheld: resolution annulled`, ctx);
    return { dispute: d, status: c.status };
  }

  // ------------------------------------------------------------------ settlement (INV-2, INV-3)

  private settle(contractId: string, ctx: Ctx) {
    const c = this.needContract(contractId);
    if (c.settlement?.kind === "void") throw new Reject("ALREADY_VOID");
    if (c.settlement) return { settlement: c.settlement, duplicate: true }; // INV-2: idempotent, changes nothing
    if (c.status !== "RESOLVED" || !c.resolution) throw new Reject("NOT_RESOLVED", c.status);
    if (c.disputeUntil === null || ctx.ts < c.disputeUntil) throw new Reject("TOO_EARLY", "dispute window still open");
    const s = this.payout(c, "settle", null, ctx);
    return { settlement: s };
  }

  private voidContract(contractId: string, reason: string, by: "scheduler" | "admin", ctx: Ctx) {
    const c = this.needContract(contractId);
    if (c.status === "VOID" || c.status === "SETTLED") throw new Reject("ALREADY_FINAL", c.status);
    if (c.status === "RESOLVED" || c.status === "DISPUTED") throw new Reject("USE_DISPUTE", "a resolved contract is voided only through a dispute decision");
    if (by === "scheduler" && !(c.status === "RESOLVING" && ctx.ts >= c.resolveDeadline)) {
      throw new Reject("TOO_EARLY", "the source deadline has not passed");
    }
    const why = String(reason ?? "").slice(0, 300) || "voided";
    if (c.status === "DRAFT") {
      this.setStatus(c, "VOID");
      c.settlement = { kind: "void", outcome: null, collateralLocked: 0, paidOut: 0, holders: 0, at: ctx.ts, seq: ctx.seq, reason: why };
      this.emit(ctx, "Voided", c.id, { reason: why, paidOut: 0 });
      return { settlement: c.settlement };
    }
    return { settlement: this.payout(c, "void", why, ctx) };
  }

  /**
   * Pay every holder once, from the contract's escrow only.
   *   settle: each winning share pays 1 point (100); losing shares are burned.
   *   void:   every share of either side pays 0.5 point (50), i.e. each complete set's 1 point.
   * Afterwards the escrow and both supplies must be exactly zero and the payouts must equal the
   * collateral that was locked (INV-3); anything else is a bug and aborts the command.
   */
  private payout(c: Contract, kind: "settle" | "void", reason: string | null, ctx: Ctx): SettlementRecord {
    if (c.settlement) throw new ForetellBug("INV-2", `${c.id} already settled`);
    this.closeMarkets(c, ctx); // cancels any open orders and releases reservations
    const outcome = kind === "settle" ? c.resolution!.outcome : null;
    const ya = yesAsset(c.id);
    const na = noAsset(c.id);
    const locked = this.escrow(c.id);
    let paid = 0;
    let holders = 0;
    for (const u of this._users.values()) {
      if (this.ex.ledger.reserved(u.id, ya) !== 0n || this.ex.ledger.reserved(u.id, na) !== 0n) {
        throw new ForetellBug("INV-3", `${u.id} still has reserved shares after close`);
      }
      const y = Number(this.ex.ledger.available(u.id, ya));
      const n = Number(this.ex.ledger.available(u.id, na));
      if (y === 0 && n === 0) continue;
      const pay = kind === "settle" ? (outcome === "YES" ? y : n) * POINT : (y + n) * (POINT / 2);
      const legs: TransferLeg[] = [];
      if (y > 0) legs.push({ account: u.id, asset: ya, amount: BigInt(-y) }, { account: `sys:${ISSUANCE}`, asset: ya, amount: BigInt(y) });
      if (n > 0) legs.push({ account: u.id, asset: na, amount: BigInt(-n) }, { account: `sys:${ISSUANCE}`, asset: na, amount: BigInt(n) });
      if (pay > 0) legs.push({ account: escrowAccount(c.id), asset: PTS, amount: BigInt(-pay) }, { account: u.id, asset: PTS, amount: BigInt(pay) });
      this.must(ctx, { type: "Transfer", kind: kind === "settle" ? "settle" : "void-refund", memo: c.id, legs }, "payout");
      if (pay > 0) this.addFlow(u.id, c.id, 0, pay);
      paid += pay;
      holders++;
    }
    // INV-3: everything locked was paid, nothing more; no shares remain.
    if (paid !== locked) throw new ForetellBug("INV-3", `${c.id}: paid ${paid} != locked ${locked}`);
    if (this.escrow(c.id) !== 0 || this.supply(c.id, "YES") !== 0 || this.supply(c.id, "NO") !== 0) {
      throw new ForetellBug("INV-3", `${c.id}: escrow or supply left after payout`);
    }
    const s: SettlementRecord = { kind, outcome, collateralLocked: locked, paidOut: paid, holders, at: ctx.ts, seq: ctx.seq, reason };
    c.settlement = s;
    this.setStatus(c, kind === "settle" ? "SETTLED" : "VOID");
    this.emit(ctx, kind === "settle" ? "Settled" : "Voided", c.id, { outcome, collateralLocked: locked, paidOut: paid, holders, reason });
    return s;
  }

  // ------------------------------------------------------------------ forecasts (INV-7)

  private forecast(cmd: Extract<FCommand, { type: "Forecast" }>, ctx: Ctx) {
    this.needUser(cmd.userId);
    const c = this.needContract(cmd.contractId);
    if (c.status !== "OPEN" || ctx.ts >= c.spec.closeAt) throw new Reject("FORECASTS_CLOSED", "forecasts are accepted only while the contract is open");
    if (!isInt(cmd.probability, 0, 100)) throw new Reject("INVALID_PROBABILITY", "whole percent 0..100");
    const rec = appendForecast(this._forecasts, cmd.userId, c.id, cmd.probability, ctx.ts);
    this.emit(ctx, "ForecastRecorded", c.id, { forecastId: rec.id, userId: rec.userId, probability: rec.probability, hash: rec.hash });
    return { forecast: rec };
  }
}

export function contractSpecSchema() {
  return SpecSchema;
}
