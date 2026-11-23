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

-- ---------------------------------------------------------------------------------------------
-- Account flow (version 2). Additive only. IDENTITY DATA LIVES OUTSIDE THE EVENT LOG: nothing below
-- is ever written to `commands`, so replay and recovery are unaffected. An account points at its
-- trading user by reference (accounts.user_id -> users.id); billing here is simulated and never
-- touches points, orders or settlement.
-- ---------------------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS accounts (
  id                    text PRIMARY KEY,
  email                 text NOT NULL,
  password_hash         text,
  user_id               text NOT NULL REFERENCES users (id),
  name                  text NOT NULL,
  verified_at           timestamptz,
  onboarding_step       integer NOT NULL DEFAULT 1,
  onboarded_at          timestamptz,
  profile               jsonb NOT NULL DEFAULT '{}'::jsonb,
  prefs                 jsonb NOT NULL DEFAULT '{}'::jsonb,
  plan                  text NOT NULL DEFAULT 'free' CHECK (plan IN ('free', 'analyst', 'desk')),
  period_start          timestamptz NOT NULL DEFAULT now(),
  period_end            timestamptz NOT NULL DEFAULT now() + interval '30 days',
  cancel_at_period_end  boolean NOT NULL DEFAULT false,
  totp_secret           text,
  totp_enabled          boolean NOT NULL DEFAULT false,
  totp_last_step        bigint,
  deactivated_at        timestamptz,
  created_at            timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS accounts_email_idx ON accounts (lower(email));
CREATE UNIQUE INDEX IF NOT EXISTS accounts_user_idx ON accounts (user_id);

CREATE TABLE IF NOT EXISTS account_sessions (
  id          text PRIMARY KEY,
  account_id  text NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  token_hash  text NOT NULL UNIQUE,
  user_agent  text,
  ip          text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  last_seen   timestamptz NOT NULL DEFAULT now(),
  expires_at  timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS account_sessions_acct_idx ON account_sessions (account_id);

-- One-time tokens (email verification, password reset, 2FA challenges, emailed codes), hashed at rest.
CREATE TABLE IF NOT EXISTS account_tokens (
  id          bigserial PRIMARY KEY,
  account_id  text NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  kind        text NOT NULL CHECK (kind IN ('verify', 'reset', 'challenge', 'email_code', 'oauth_state')),
  token_hash  text NOT NULL,
  attempts    integer NOT NULL DEFAULT 0,
  expires_at  timestamptz NOT NULL,
  used_at     timestamptz
);
CREATE INDEX IF NOT EXISTS account_tokens_hash_idx ON account_tokens (token_hash);

CREATE TABLE IF NOT EXISTS recovery_codes (
  id          bigserial PRIMARY KEY,
  account_id  text NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  code_hash   text NOT NULL,
  used_at     timestamptz
);
CREATE INDEX IF NOT EXISTS recovery_codes_acct_idx ON recovery_codes (account_id);

CREATE TABLE IF NOT EXISTS account_oauth (
  provider    text NOT NULL,
  subject     text NOT NULL,
  account_id  text NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  PRIMARY KEY (provider, subject)
);

CREATE TABLE IF NOT EXISTS account_api_keys (
  id          text PRIMARY KEY,
  account_id  text NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  label       text NOT NULL,
  prefix      text NOT NULL,
  key_hash    text NOT NULL UNIQUE,
  created_at  timestamptz NOT NULL DEFAULT now(),
  last_used   timestamptz,
  revoked_at  timestamptz
);

CREATE TABLE IF NOT EXISTS usage_counters (
  account_id  text NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  period      text NOT NULL,
  metric      text NOT NULL,
  n           bigint NOT NULL DEFAULT 0,
  PRIMARY KEY (account_id, period, metric)
);

-- Simulated billing: only a brand and last four digits are kept, never a card number.
CREATE TABLE IF NOT EXISTS sim_cards (
  id          text PRIMARY KEY,
  account_id  text NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  brand       text NOT NULL,
  last4       text NOT NULL,
  exp_month   integer NOT NULL,
  exp_year    integer NOT NULL,
  is_default  boolean NOT NULL DEFAULT false
);
CREATE TABLE IF NOT EXISTS sim_invoices (
  id            text PRIMARY KEY,
  account_id    text NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  plan          text NOT NULL,
  amount_cents  integer NOT NULL,
  description   text NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS account_notifications (
  id          bigserial PRIMARY KEY,
  account_id  text NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  kind        text NOT NULL,
  title       text NOT NULL,
  body        text NOT NULL DEFAULT '',
  link        text,
  dedupe_key  text,
  read_at     timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS account_notifications_dedupe ON account_notifications (account_id, dedupe_key) WHERE dedupe_key IS NOT NULL;

CREATE TABLE IF NOT EXISTS support_threads (
  id          bigserial PRIMARY KEY,
  account_id  text NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  subject     text NOT NULL,
  status      text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'closed')),
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS support_messages (
  id          bigserial PRIMARY KEY,
  thread_id   bigint NOT NULL REFERENCES support_threads (id) ON DELETE CASCADE,
  author      text NOT NULL CHECK (author IN ('user', 'support')),
  body        text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS account_activity (
  id          bigserial PRIMARY KEY,
  account_id  text NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  kind        text NOT NULL,
  detail      text NOT NULL DEFAULT '',
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS account_activity_acct_idx ON account_activity (account_id, id DESC);

-- Development mail outbox. No provider is configured, so mail is logged and kept here (non-production only).
CREATE TABLE IF NOT EXISTS dev_emails (
  id          bigserial PRIMARY KEY,
  to_email    text NOT NULL,
  subject     text NOT NULL,
  body        text NOT NULL,
  link        text,
  created_at  timestamptz NOT NULL DEFAULT now()
);

INSERT INTO schema_version (version) VALUES (2) ON CONFLICT DO NOTHING;
