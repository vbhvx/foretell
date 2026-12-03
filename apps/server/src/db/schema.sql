-- Foretell schema. SIMULATION: points with no cash value.
--
-- Source of truth: `commands` (ordered, gap-free, append-only). Every other table is a projection
-- written by the single writer in the SAME transaction as the commands that produced it, so the
-- log and the projections can never disagree. Recovery replays `commands`.

CREATE TABLE IF NOT EXISTS schema_version (version int PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now());

CREATE OR REPLACE FUNCTION forbid_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% is append-only', TG_TABLE_NAME;
END $$;

CREATE TABLE IF NOT EXISTS commands (
  seq      bigint PRIMARY KEY CHECK (seq > 0),
  ts_ms    bigint NOT NULL,
  type     text   NOT NULL,
  ok       boolean NOT NULL,
  code     text,
  payload  jsonb  NOT NULL
);

CREATE TABLE IF NOT EXISTS events (
  event_seq    bigint PRIMARY KEY,
  command_seq  bigint NOT NULL REFERENCES commands (seq),
  contract_id  text,
  type         text   NOT NULL,
  payload      jsonb  NOT NULL,
  ts_ms        bigint NOT NULL
);
CREATE INDEX IF NOT EXISTS events_contract_idx ON events (contract_id, event_seq);

-- Personal data (display name) lives only here, never in the command log, so deleting an account
-- can remove it without rewriting history or touching ledger totals.
CREATE TABLE IF NOT EXISTS users (
  id            text PRIMARY KEY,
  name          text,
  kind          text NOT NULL CHECK (kind IN ('human', 'bot')),
  api_key_hash  text UNIQUE,
  created_seq   bigint NOT NULL REFERENCES commands (seq),
  deleted_at    timestamptz
);

CREATE TABLE IF NOT EXISTS contracts (
  id                 text PRIMARY KEY,
  question           text   NOT NULL,
  rule_json          jsonb  NOT NULL,
  rule_hash          text   NOT NULL,
  source             text   NOT NULL,
  close_at           bigint NOT NULL,
  finality_until     bigint NOT NULL,
  resolve_deadline   bigint NOT NULL,
  dispute_window_ms  bigint NOT NULL,
  status             text   NOT NULL CHECK (status IN ('DRAFT','OPEN','CLOSED','RESOLVING','RESOLVED','DISPUTED','SETTLED','VOID')),
  created_by         text   NOT NULL,
  frozen_at          bigint,
  frozen_rule_hash   text,
  updated_seq        bigint NOT NULL
);

-- INV-5 in the database too: once frozen, the terms can't change, whoever runs the UPDATE.
CREATE OR REPLACE FUNCTION contracts_freeze() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.frozen_at IS NOT NULL AND (
       NEW.rule_json IS DISTINCT FROM OLD.rule_json OR NEW.rule_hash IS DISTINCT FROM OLD.rule_hash
    OR NEW.source IS DISTINCT FROM OLD.source OR NEW.question IS DISTINCT FROM OLD.question
    OR NEW.close_at IS DISTINCT FROM OLD.close_at OR NEW.finality_until IS DISTINCT FROM OLD.finality_until
    OR NEW.frozen_at IS DISTINCT FROM OLD.frozen_at OR NEW.frozen_rule_hash IS DISTINCT FROM OLD.frozen_rule_hash) THEN
    RAISE EXCEPTION 'contract % terms are frozen (INV-5)', OLD.id;
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS contracts_freeze ON contracts;
CREATE TRIGGER contracts_freeze BEFORE UPDATE ON contracts FOR EACH ROW EXECUTE FUNCTION contracts_freeze();

CREATE TABLE IF NOT EXISTS mint_events (
  id           bigserial PRIMARY KEY,
  command_seq  bigint NOT NULL REFERENCES commands (seq),
  contract_id  text   NOT NULL REFERENCES contracts (id),
  user_id      text   NOT NULL,
  pairs        integer NOT NULL CHECK (pairs <> 0) -- negative = merge
);

-- INV-2: at most one resolution per contract (primary key), never updated.
CREATE TABLE IF NOT EXISTS resolutions (
  contract_id    text PRIMARY KEY REFERENCES contracts (id),
  outcome        text   NOT NULL CHECK (outcome IN ('YES', 'NO')),
  value          double precision NOT NULL,
  source         text   NOT NULL,
  evidence_url   text   NOT NULL,
  evidence_hash  text   NOT NULL CHECK (evidence_hash ~ '^[0-9a-f]{64}$'),
  retrieved_at   bigint NOT NULL,
  resolved_at    bigint NOT NULL,
  command_seq    bigint NOT NULL REFERENCES commands (seq)
);

-- INV-6 / NFR-1: every read of a source, successful or not, kept permanently with its payload.
CREATE TABLE IF NOT EXISTS evidence (
  id            bigserial PRIMARY KEY,
  contract_id   text   NOT NULL REFERENCES contracts (id),
  command_seq   bigint NOT NULL REFERENCES commands (seq),
  ok            boolean NOT NULL,
  source        text   NOT NULL,
  url           text   NOT NULL,
  payload_hash  text,
  payload       text,
  value         double precision,
  retrieved_at  bigint NOT NULL,
  error_code    text,
  error_detail  text
);
CREATE INDEX IF NOT EXISTS evidence_contract_idx ON evidence (contract_id, id);

CREATE TABLE IF NOT EXISTS disputes (
  id           bigint PRIMARY KEY,
  contract_id  text   NOT NULL REFERENCES contracts (id),
  opened_by    text   NOT NULL,
  reason       text   NOT NULL,
  status       text   NOT NULL CHECK (status IN ('OPEN', 'UPHELD', 'VOIDED')),
  opened_at    bigint NOT NULL,
  decided_at   bigint,
  reviewer     text,
  note         text
);

-- INV-2 / INV-3: one settlement per contract, paid out = collateral locked.
CREATE TABLE IF NOT EXISTS settlements (
  contract_id        text PRIMARY KEY REFERENCES contracts (id),
  kind               text   NOT NULL CHECK (kind IN ('settle', 'void')),
  outcome            text,
  collateral_locked  bigint NOT NULL,
  paid_out           bigint NOT NULL,
  holders            integer NOT NULL,
  settled_at         bigint NOT NULL,
  reason             text,
  command_seq        bigint NOT NULL REFERENCES commands (seq),
  CHECK (paid_out = collateral_locked)
);

-- INV-7: append-only, hash-chained forecasts.
CREATE TABLE IF NOT EXISTS forecasts (
  id              bigint PRIMARY KEY,
  user_id         text   NOT NULL,
  contract_id     text   NOT NULL REFERENCES contracts (id),
  probability     integer NOT NULL CHECK (probability BETWEEN 0 AND 100),
  created_at      bigint NOT NULL,
  prev_hash       text   NOT NULL,
  signature_hash  text   NOT NULL UNIQUE,
  command_seq     bigint NOT NULL REFERENCES commands (seq)
);

CREATE TABLE IF NOT EXISTS trades (
  id           bigint PRIMARY KEY,
  contract_id  text   NOT NULL REFERENCES contracts (id),
  outcome      text   NOT NULL,
  price        integer NOT NULL CHECK (price BETWEEN 1 AND 99),
  qty          integer NOT NULL CHECK (qty > 0),
  buyer        text   NOT NULL,
  seller       text   NOT NULL,
  ts_ms        bigint NOT NULL,
  command_seq  bigint NOT NULL REFERENCES commands (seq)
);
CREATE INDEX IF NOT EXISTS trades_contract_idx ON trades (contract_id, id);

-- The P2 engine's double-entry postings, so INV-1 can also be checked in SQL.
CREATE TABLE IF NOT EXISTS ledger_entries (
  id              bigserial PRIMARY KEY,
  command_seq     bigint NOT NULL REFERENCES commands (seq),
  tx_id           bigint NOT NULL,
  kind            text   NOT NULL,
  ref             text   NOT NULL,
  ledger_account  text   NOT NULL,
  account_id      text,
  asset           text   NOT NULL,
  amount          numeric(38,0) NOT NULL CHECK (amount <> 0)
);
CREATE INDEX IF NOT EXISTS ledger_entries_tx_idx ON ledger_entries (tx_id);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['commands', 'events', 'mint_events', 'resolutions', 'evidence', 'settlements', 'forecasts', 'trades', 'ledger_entries'] LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS %I_append_only ON %I', t, t);
    EXECUTE format('CREATE TRIGGER %I_append_only BEFORE UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION forbid_mutation()', t, t);
  END LOOP;
END $$;

INSERT INTO schema_version (version) VALUES (1) ON CONFLICT DO NOTHING;
