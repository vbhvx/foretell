/**
 * Postgres-backed command log and projections (the P2 pattern, applied to Foretell commands).
 *
 * `commitBatch` writes, in ONE transaction: the commands (source of truth), their domain events,
 * and every projection touched by the batch. Either all of it is durable or none of it is, and a
 * caller is acknowledged only after COMMIT returns.
 */
import { ruleHash, type FCommand, type FEnvelope, type FEvent, type FResult, type Foretell } from "@foretell/core";
import type pg from "pg";
import { withTx } from "./pool.js";

export interface UserExtra {
  name: string;
  apiKeyHash: string | null;
}

export interface EvidenceExtra {
  ok: boolean;
  source: string;
  url: string;
  payloadHash: string | null;
  payload: string | null;
  value: number | null;
  retrievedAt: number;
  errorCode: string | null;
  errorDetail: string | null;
}

/** Data that belongs with a command but not in the log (personal data, large payloads). */
export interface Extra {
  user?: UserExtra;
  evidence?: EvidenceExtra;
}

export interface CommitItem {
  env: FEnvelope;
  result: FResult;
  extra?: Extra;
}

const contractIdOf = (cmd: FCommand): string | null => ("contractId" in cmd && typeof cmd.contractId === "string" ? cmd.contractId : null);

export class LogStore {
  constructor(readonly pool: pg.Pool) {}

  async maxSeq(): Promise<number> {
    const r = await this.pool.query<{ m: string | null }>("SELECT max(seq)::text AS m FROM commands");
    return Number(r.rows[0]?.m ?? 0);
  }

  async *commands(afterSeq = 0, page = 5000): AsyncGenerator<FEnvelope> {
    let cursor = afterSeq;
    for (;;) {
      const r = await this.pool.query<{ seq: string; ts_ms: string; payload: FCommand }>(
        "SELECT seq, ts_ms, payload FROM commands WHERE seq > $1 ORDER BY seq LIMIT $2",
        [cursor, page],
      );
      for (const row of r.rows) {
        cursor = Number(row.seq);
        yield { seq: cursor, ts: Number(row.ts_ms), cmd: row.payload };
      }
      if (r.rows.length < page) return;
    }
  }

  async commitBatch(items: CommitItem[], m: Foretell): Promise<void> {
    if (items.length === 0) return;
    await withTx(this.pool, async (c) => {
      await c.query(
        `INSERT INTO commands (seq, ts_ms, type, ok, code, payload)
         SELECT * FROM unnest($1::bigint[], $2::bigint[], $3::text[], $4::boolean[], $5::text[], $6::jsonb[])`,
        [
          items.map((i) => i.env.seq),
          items.map((i) => i.env.ts),
          items.map((i) => i.env.cmd.type),
          items.map((i) => i.result.ok),
          items.map((i) => i.result.code),
          items.map((i) => JSON.stringify(i.env.cmd)),
        ],
      );

      const events: FEvent[] = items.flatMap((i) => i.result.events);
      const ofType = (t: FEvent["type"]) => events.filter((e) => e.type === t);

      // users (personal data from the side channel)
      for (const i of items) {
        if (!i.result.ok) continue;
        if (i.env.cmd.type === "RegisterUser") {
          const cmd = i.env.cmd;
          await c.query("INSERT INTO users (id, name, kind, api_key_hash, created_seq) VALUES ($1, $2, $3, $4, $5)", [
            cmd.userId,
            i.extra?.user?.name ?? null,
            cmd.kind,
            i.extra?.user?.apiKeyHash ?? null,
            i.env.seq,
          ]);
        } else if (i.env.cmd.type === "DeleteUser") {
          await c.query("UPDATE users SET name = NULL, api_key_hash = NULL, deleted_at = now() WHERE id = $1", [i.env.cmd.userId]);
        }
      }

      // contracts: final state of every contract the batch touched
      const touched = new Set<string>();
      for (const e of events) if (e.contractId) touched.add(e.contractId);
      for (const i of items) {
        const id = contractIdOf(i.env.cmd);
        if (id && i.result.ok && m.contract(id)) touched.add(id);
      }
      const lastSeq = items[items.length - 1]!.env.seq;
      for (const id of [...touched].sort()) {
        const k = m.contract(id);
        if (!k) continue;
        await c.query(
          `INSERT INTO contracts (id, question, rule_json, rule_hash, source, close_at, finality_until, resolve_deadline, dispute_window_ms,
                                 status, created_by, frozen_at, frozen_rule_hash, updated_seq)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
           ON CONFLICT (id) DO UPDATE SET question = EXCLUDED.question, rule_json = EXCLUDED.rule_json, rule_hash = EXCLUDED.rule_hash,
             source = EXCLUDED.source, close_at = EXCLUDED.close_at, finality_until = EXCLUDED.finality_until,
             resolve_deadline = EXCLUDED.resolve_deadline, dispute_window_ms = EXCLUDED.dispute_window_ms, status = EXCLUDED.status,
             frozen_at = EXCLUDED.frozen_at, frozen_rule_hash = EXCLUDED.frozen_rule_hash, updated_seq = EXCLUDED.updated_seq
           WHERE contracts.status IS DISTINCT FROM EXCLUDED.status OR contracts.frozen_at IS DISTINCT FROM EXCLUDED.frozen_at
              OR contracts.rule_hash IS DISTINCT FROM EXCLUDED.rule_hash OR contracts.question IS DISTINCT FROM EXCLUDED.question
              OR contracts.close_at IS DISTINCT FROM EXCLUDED.close_at`,
          [
            k.id,
            k.spec.question,
            JSON.stringify(k.spec.rule),
            ruleHash(k.spec.rule),
            k.spec.rule.source,
            k.spec.closeAt,
            k.finalityUntil,
            k.resolveDeadline,
            k.spec.disputeWindowMs,
            k.status,
            k.createdBy,
            k.frozenAt,
            k.frozenRuleHash,
            lastSeq,
          ],
        );
      }

      for (const e of [...ofType("Minted"), ...ofType("Merged")]) {
        const pairs = Number(e.data.pairs) * (e.type === "Merged" ? -1 : 1);
        await c.query("INSERT INTO mint_events (command_seq, contract_id, user_id, pairs) VALUES ($1, $2, $3, $4)", [e.seq, e.contractId, e.data.userId, pairs]);
      }

      // evidence: every source read, successful or not, with its payload (kept permanently)
      for (const i of items) {
        const ev = i.extra?.evidence;
        const id = contractIdOf(i.env.cmd);
        if (!ev || !id || !m.contract(id)) continue;
        await c.query(
          `INSERT INTO evidence (contract_id, command_seq, ok, source, url, payload_hash, payload, value, retrieved_at, error_code, error_detail)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
          [id, i.env.seq, ev.ok && i.result.ok, ev.source, ev.url, ev.payloadHash, ev.payload, ev.value, ev.retrievedAt, ev.errorCode ?? (i.result.ok ? null : i.result.code), ev.errorDetail ?? (i.result.ok ? null : i.result.detail)],
        );
      }

      for (const e of ofType("Resolved")) {
        const r = m.contract(e.contractId!)!.resolution!;
        await c.query(
          `INSERT INTO resolutions (contract_id, outcome, value, source, evidence_url, evidence_hash, retrieved_at, resolved_at, command_seq)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
          [e.contractId, r.outcome, r.value, r.source, r.url, r.payloadHash, r.retrievedAt, r.resolvedAt, r.seq],
        );
      }

      const disputeIds = new Set<number>();
      for (const e of [...ofType("DisputeOpened"), ...ofType("DisputeDecided")]) disputeIds.add(Number(e.data.disputeId));
      for (const id of [...disputeIds].sort((a, b) => a - b)) {
        const d = m.dispute(id)!;
        await c.query(
          `INSERT INTO disputes (id, contract_id, opened_by, reason, status, opened_at, decided_at, reviewer, note)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
           ON CONFLICT (id) DO UPDATE SET status = EXCLUDED.status, decided_at = EXCLUDED.decided_at, reviewer = EXCLUDED.reviewer, note = EXCLUDED.note`,
          [d.id, d.contractId, d.openedBy, d.reason, d.status, d.openedAt, d.decidedAt, d.reviewer, d.note],
        );
      }

      for (const e of [...ofType("Settled"), ...ofType("Voided")]) {
        const s = m.contract(e.contractId!)!.settlement!;
        await c.query(
          `INSERT INTO settlements (contract_id, kind, outcome, collateral_locked, paid_out, holders, settled_at, reason, command_seq)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
          [e.contractId, s.kind, s.outcome, s.collateralLocked, s.paidOut, s.holders, s.at, s.reason, s.seq],
        );
      }

      const fevents = ofType("ForecastRecorded");
      if (fevents.length) {
        const all = m.forecasts();
        const recs = fevents.map((e) => ({ ...all[Number(e.data.forecastId) - 1]!, seq: e.seq }));
        await c.query(
          `INSERT INTO forecasts (id, user_id, contract_id, probability, created_at, prev_hash, signature_hash, command_seq)
           SELECT * FROM unnest($1::bigint[], $2::text[], $3::text[], $4::int[], $5::bigint[], $6::text[], $7::text[], $8::bigint[])`,
          [recs.map((r) => r.id), recs.map((r) => r.userId), recs.map((r) => r.contractId), recs.map((r) => r.probability), recs.map((r) => r.ts), recs.map((r) => r.prevHash), recs.map((r) => r.hash), recs.map((r) => r.seq)],
        );
      }

      // engine-level projections: trades and ledger postings
      const trades: unknown[][] = [[], [], [], [], [], [], [], [], []];
      const ledger: unknown[][] = [[], [], [], [], [], [], [], []];
      for (const i of items) {
        for (const r of i.result.engine) {
          for (const e of r.events) {
            if (e.type === "Trade") {
              const mk = m.marketOfSymbol(e.trade.symbol)!;
              const row = [e.trade.id, mk.contractId, mk.outcome, Number(e.trade.price), Number(e.trade.qty), e.trade.buyAccountId, e.trade.sellAccountId, e.trade.ts, i.env.seq];
              row.forEach((v, k) => trades[k]!.push(v));
            } else if (e.type === "LedgerPosted") {
              for (const p of e.tx.postings) {
                const row = [i.env.seq, e.tx.id, e.tx.kind, e.tx.ref, p.ledgerAccount, p.accountId, p.asset, p.amount.toString()];
                row.forEach((v, k) => ledger[k]!.push(v));
              }
            }
          }
        }
      }
      if (trades[0]!.length) {
        await c.query(
          `INSERT INTO trades (id, contract_id, outcome, price, qty, buyer, seller, ts_ms, command_seq)
           SELECT * FROM unnest($1::bigint[], $2::text[], $3::text[], $4::int[], $5::int[], $6::text[], $7::text[], $8::bigint[], $9::bigint[])`,
          trades,
        );
      }
      if (ledger[0]!.length) {
        await c.query(
          `INSERT INTO ledger_entries (command_seq, tx_id, kind, ref, ledger_account, account_id, asset, amount)
           SELECT * FROM unnest($1::bigint[], $2::bigint[], $3::text[], $4::text[], $5::text[], $6::text[], $7::text[], $8::numeric[])`,
          ledger,
        );
      }

      if (events.length) {
        await c.query(
          `INSERT INTO events (event_seq, command_seq, contract_id, type, payload, ts_ms)
           SELECT * FROM unnest($1::bigint[], $2::bigint[], $3::text[], $4::text[], $5::jsonb[], $6::bigint[])`,
          [events.map((e) => e.eventSeq), events.map((e) => e.seq), events.map((e) => e.contractId), events.map((e) => e.type), events.map((e) => JSON.stringify(e.data)), events.map((e) => e.ts)],
        );
      }
    });
  }

  /** SQL-side checks: ledger balances per transaction and asset; escrow = 1 point per pair; payouts = collateral. */
  async dbChecks(): Promise<{ unbalancedTransactions: number; escrowMismatches: string[]; settlementMismatches: number }> {
    const a = await this.pool.query<{ n: string }>(
      "SELECT count(*)::text AS n FROM (SELECT tx_id, asset FROM ledger_entries GROUP BY tx_id, asset HAVING sum(amount) <> 0) x",
    );
    const b = await this.pool.query<{ id: string }>(
      `SELECT c.id FROM contracts c
         LEFT JOIN (SELECT ledger_account, sum(amount) AS bal FROM ledger_entries WHERE ledger_account LIKE 'sys:esc-%' GROUP BY ledger_account) e
           ON e.ledger_account = 'sys:esc-' || lower(c.id) || ':PTS'
         LEFT JOIN (SELECT asset, -sum(amount) AS supply FROM ledger_entries WHERE ledger_account LIKE 'sys:issuance:%' GROUP BY asset) y
           ON y.asset = c.id || '-YES'
        WHERE c.status <> 'DRAFT' AND coalesce(e.bal, 0) <> 100 * coalesce(y.supply, 0)`,
    );
    const s = await this.pool.query<{ n: string }>("SELECT count(*)::text AS n FROM settlements WHERE paid_out <> collateral_locked");
    return { unbalancedTransactions: Number(a.rows[0]?.n ?? 0), escrowMismatches: b.rows.map((r) => r.id), settlementMismatches: Number(s.rows[0]?.n ?? 0) };
  }
}
