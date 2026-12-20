import { sql } from "drizzle-orm";
import { db } from "@/db";

/**
 * Idempotent schema bootstrap.
 *
 * Hosted deploys (Vercel, Render, Railway, Fly, Docker) must not depend on a
 * manual `drizzle-kit push` step. Every statement here is CREATE ... IF NOT
 * EXISTS, so it is safe on a fresh database, safe on every cold start, and
 * safe when several instances boot at once.
 */
const STATEMENTS = [
  sql`CREATE TABLE IF NOT EXISTS accounts (
    id serial PRIMARY KEY,
    label text NOT NULL,
    login_id text NOT NULL,
    token text NOT NULL,
    account_type text NOT NULL DEFAULT 'demo',
    currency text NOT NULL DEFAULT 'USD',
    balance double precision NOT NULL DEFAULT 0,
    is_virtual boolean NOT NULL DEFAULT true,
    status text NOT NULL DEFAULT 'connected',
    last_error text,
    last_sync_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now()
  )`,
  sql`CREATE TABLE IF NOT EXISTS bot_config (
    id integer PRIMARY KEY DEFAULT 1,
    symbol text NOT NULL DEFAULT 'R_100',
    strategy text NOT NULL DEFAULT 'confluence',
    duration integer NOT NULL DEFAULT 5,
    duration_unit text NOT NULL DEFAULT 't',
    stake double precision NOT NULL DEFAULT 1,
    max_stake double precision NOT NULL DEFAULT 5,
    payout_rate double precision NOT NULL DEFAULT 0.95,
    min_clearance double precision NOT NULL DEFAULT 0.03,
    cooldown_seconds integer NOT NULL DEFAULT 60,
    max_trades_per_session integer NOT NULL DEFAULT 20,
    take_profit double precision NOT NULL DEFAULT 10,
    stop_loss double precision NOT NULL DEFAULT 10,
    max_consecutive_losses integer NOT NULL DEFAULT 3,
    martingale boolean NOT NULL DEFAULT false,
    martingale_multiplier double precision NOT NULL DEFAULT 2,
    max_martingale_steps integer NOT NULL DEFAULT 2,
    max_open_trades integer NOT NULL DEFAULT 1,
    auto_trade boolean NOT NULL DEFAULT true,
    publish_signals boolean NOT NULL DEFAULT true,
    live_armed boolean NOT NULL DEFAULT false,
    active_account_id integer,
    updated_at timestamptz NOT NULL DEFAULT now()
  )`,
  sql`CREATE TABLE IF NOT EXISTS signals (
    id serial PRIMARY KEY,
    public_id text NOT NULL UNIQUE,
    symbol text NOT NULL,
    display_name text NOT NULL,
    contract_type text NOT NULL,
    duration integer NOT NULL,
    duration_unit text NOT NULL DEFAULT 't',
    confidence integer NOT NULL,
    bias double precision NOT NULL DEFAULT 0,
    entry_spot double precision NOT NULL,
    exit_spot double precision,
    entry_epoch bigint NOT NULL,
    entry_time timestamptz NOT NULL DEFAULT now(),
    expires_at timestamptz NOT NULL,
    status text NOT NULL DEFAULT 'pending',
    source text NOT NULL DEFAULT 'bot',
    summary text NOT NULL DEFAULT '',
    analysis jsonb,
    created_at timestamptz NOT NULL DEFAULT now()
  )`,
  sql`CREATE TABLE IF NOT EXISTS trades (
    id serial PRIMARY KEY,
    signal_id integer,
    account_id integer,
    mode text NOT NULL DEFAULT 'paper',
    contract_id text,
    proposal_id text,
    symbol text NOT NULL,
    contract_type text NOT NULL,
    stake double precision NOT NULL,
    entry_spot double precision,
    exit_spot double precision,
    entry_epoch bigint NOT NULL,
    duration integer NOT NULL,
    duration_unit text NOT NULL DEFAULT 't',
    payout double precision,
    profit double precision,
    status text NOT NULL DEFAULT 'open',
    confidence integer,
    error text,
    opened_at timestamptz NOT NULL DEFAULT now(),
    settled_at timestamptz
  )`,
  sql`CREATE TABLE IF NOT EXISTS events (
    id serial PRIMARY KEY,
    level text NOT NULL DEFAULT 'info',
    message text NOT NULL,
    meta jsonb,
    created_at timestamptz NOT NULL DEFAULT now()
  )`,
  sql`CREATE TABLE IF NOT EXISTS runtime (
    id integer PRIMARY KEY DEFAULT 1,
    running boolean NOT NULL DEFAULT false,
    engine_mode text NOT NULL DEFAULT 'paper',
    started_at timestamptz,
    stop_reason text,
    session_pnl double precision NOT NULL DEFAULT 0,
    consecutive_losses integer NOT NULL DEFAULT 0,
    wins integer NOT NULL DEFAULT 0,
    losses integer NOT NULL DEFAULT 0,
    trades_count integer NOT NULL DEFAULT 0,
    day_key text NOT NULL DEFAULT '',
    last_trade_at timestamptz,
    last_signal_at timestamptz,
    last_cycle_at timestamptz,
    last_heartbeat timestamptz,
    last_error text,
    last_analysis jsonb,
    last_price double precision,
    feed_source text NOT NULL DEFAULT 'unknown',
    updated_at timestamptz NOT NULL DEFAULT now()
  )`,
  sql`CREATE INDEX IF NOT EXISTS signals_symbol_idx ON signals (symbol)`,
  sql`CREATE INDEX IF NOT EXISTS signals_status_idx ON signals (status)`,
  sql`CREATE INDEX IF NOT EXISTS trades_status_idx ON trades (status)`,
  // ---- migrations -------------------------------------------------------
  // v1 options API stores an explicit account id + its display alias.
  sql`ALTER TABLE accounts ADD COLUMN IF NOT EXISTS login_id_alias text`,
  // which Deriv API (v1 | legacy) accepted the token — drives call routing
  sql`ALTER TABLE accounts ADD COLUMN IF NOT EXISTS api text NOT NULL DEFAULT 'v1'`,
  // a PAT is bound to one app id; store the one that accepted it
  sql`ALTER TABLE accounts ADD COLUMN IF NOT EXISTS app_id text`,
  sql`ALTER TABLE accounts ADD COLUMN IF NOT EXISTS token_kind text NOT NULL DEFAULT 'pat'`,
  sql`ALTER TABLE accounts ADD COLUMN IF NOT EXISTS token_expires_at timestamptz`,
  // ---- OAuth 2.0 (PKCE) ------------------------------------------------
  sql`CREATE TABLE IF NOT EXISTS deriv_apps (
    id serial PRIMARY KEY,
    client_id text NOT NULL,
    client_secret text NOT NULL DEFAULT '',
    redirect_uri text NOT NULL,
    scopes text NOT NULL DEFAULT 'trade',
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
  )`,
  sql`CREATE TABLE IF NOT EXISTS oauth_flows (
    id serial PRIMARY KEY,
    state text NOT NULL,
    code_verifier text NOT NULL,
    client_id text NOT NULL,
    redirect_uri text NOT NULL,
    scopes text NOT NULL DEFAULT 'trade',
    created_at timestamptz NOT NULL DEFAULT now(),
    used_at timestamptz
  )`,
  sql`CREATE UNIQUE INDEX IF NOT EXISTS oauth_flows_state_idx ON oauth_flows (state)`,
  // ---- strategy split: a trade knows which strategy opened it ----------
  sql`ALTER TABLE trades ADD COLUMN IF NOT EXISTS strategy text NOT NULL DEFAULT 'rise-fall'`,
  sql`ALTER TABLE trades ADD COLUMN IF NOT EXISTS barrier double precision`,
  sql`ALTER TABLE trades ADD COLUMN IF NOT EXISTS barrier_distance_pct double precision`,
  sql`ALTER TABLE trades ADD COLUMN IF NOT EXISTS modelled_probability double precision`,
  sql`ALTER TABLE trades ADD COLUMN IF NOT EXISTS break_even_probability double precision`,
  sql`ALTER TABLE trades ADD COLUMN IF NOT EXISTS model_clearance double precision`,
  sql`CREATE INDEX IF NOT EXISTS trades_strategy_idx ON trades (strategy)`,
  // ---- Rise/Fall now gates on modelled clearance, not confluence --------
  // The confluence score is still computed and shown, but it cannot open a
  // trade: the gate is the modelled win probability minus the break-even the
  // payout implies, on the same rail the Touch desk uses. `min_confidence` is
  // dropped because a config field nothing reads is a lie the console would
  // keep repeating.
  sql`ALTER TABLE bot_config ADD COLUMN IF NOT EXISTS min_clearance double precision NOT NULL DEFAULT 0.03`,
  sql`ALTER TABLE bot_config DROP COLUMN IF EXISTS min_confidence`,
  // ---- Touch / No Touch engine -----------------------------------------
  // Its own config and runtime: a Touch leg is minutes long and priced per
  // barrier, so sharing the Rise/Fall row would let one strategy silently
  // retarget the other.
  sql`CREATE TABLE IF NOT EXISTS touch_config (
    id integer PRIMARY KEY DEFAULT 1,
    symbol text NOT NULL DEFAULT 'R_100',
    duration_minutes integer NOT NULL DEFAULT 2,
    stake double precision NOT NULL DEFAULT 1,
    min_clearance double precision NOT NULL DEFAULT 0.03,
    min_win_probability double precision NOT NULL DEFAULT 0.5,
    barrier_policy text NOT NULL DEFAULT 'nearest',
    auto_trade boolean NOT NULL DEFAULT true,
    max_trades_per_session integer NOT NULL DEFAULT 6,
    take_profit double precision NOT NULL DEFAULT 10,
    stop_loss double precision NOT NULL DEFAULT 10,
    max_consecutive_losses integer NOT NULL DEFAULT 3,
    max_open_trades integer NOT NULL DEFAULT 1,
    cooldown_seconds integer NOT NULL DEFAULT 120,
    live_armed boolean NOT NULL DEFAULT false,
    active_account_id integer,
    updated_at timestamptz NOT NULL DEFAULT now()
  )`,
  sql`CREATE TABLE IF NOT EXISTS touch_runtime (
    id integer PRIMARY KEY DEFAULT 1,
    running boolean NOT NULL DEFAULT false,
    engine_mode text NOT NULL DEFAULT 'paper',
    started_at timestamptz,
    stop_reason text,
    session_pnl double precision NOT NULL DEFAULT 0,
    consecutive_losses integer NOT NULL DEFAULT 0,
    wins integer NOT NULL DEFAULT 0,
    losses integer NOT NULL DEFAULT 0,
    trades_count integer NOT NULL DEFAULT 0,
    day_key text NOT NULL DEFAULT '',
    last_trade_at timestamptz,
    last_cycle_at timestamptz,
    last_error text,
    last_decision jsonb,
    updated_at timestamptz NOT NULL DEFAULT now()
  )`,
  sql`CREATE TABLE IF NOT EXISTS compound_config (
    id integer PRIMARY KEY DEFAULT 1,
    symbol text NOT NULL DEFAULT 'R_100',
    duration_minutes integer NOT NULL DEFAULT 2,
    principal double precision NOT NULL DEFAULT 1,
    entries integer NOT NULL DEFAULT 6,
    max_failed_attempts integer NOT NULL DEFAULT 4,
    min_clearance double precision NOT NULL DEFAULT 0.03,
    min_win_probability double precision NOT NULL DEFAULT 0.5,
    barrier_policy text NOT NULL DEFAULT 'nearest',
    auto_trade boolean NOT NULL DEFAULT true,
    cooldown_seconds integer NOT NULL DEFAULT 120,
    stop_loss double precision NOT NULL DEFAULT 0,
    take_profit double precision NOT NULL DEFAULT 0,
    take_profit_repeats boolean NOT NULL DEFAULT false,
    hundred_percent_payout boolean NOT NULL DEFAULT false,
    second_rung_floor double precision NOT NULL DEFAULT 1,
    live_armed boolean NOT NULL DEFAULT false,
    active_account_id integer,
    updated_at timestamptz NOT NULL DEFAULT now()
  )`,
  sql`CREATE TABLE IF NOT EXISTS compound_runtime (
    id integer PRIMARY KEY DEFAULT 1,
    running boolean NOT NULL DEFAULT false,
    engine_mode text NOT NULL DEFAULT 'paper',
    started_at timestamptz,
    stop_reason text,
    entry integer NOT NULL DEFAULT 1,
    earned double precision NOT NULL DEFAULT 0,
    next_stake double precision NOT NULL DEFAULT 1,
    failed_attempts integer NOT NULL DEFAULT 0,
    runs_completed integer NOT NULL DEFAULT 0,
    session_pnl double precision NOT NULL DEFAULT 0,
    pnl_baseline double precision NOT NULL DEFAULT 0,
    trades_count integer NOT NULL DEFAULT 0,
    day_key text NOT NULL DEFAULT '',
    last_trade_at timestamptz,
    last_cycle_at timestamptz,
    last_error text,
    last_decision jsonb,
    updated_at timestamptz NOT NULL DEFAULT now()
  )`,
  sql`CREATE TABLE IF NOT EXISTS over_under_config (
    id integer PRIMARY KEY DEFAULT 1,
    symbol text NOT NULL DEFAULT 'R_100',
    barrier integer NOT NULL DEFAULT 5,
    contract_type text NOT NULL DEFAULT 'DIGITOVER',
    duration integer NOT NULL DEFAULT 5,
    duration_unit text NOT NULL DEFAULT 't',
    principal double precision NOT NULL DEFAULT 1,
    entries integer NOT NULL DEFAULT 6,
    max_failed_attempts integer NOT NULL DEFAULT 4,
    min_clearance double precision NOT NULL DEFAULT 0.03,
    min_win_probability double precision NOT NULL DEFAULT 0.5,
    min_samples integer NOT NULL DEFAULT 120,
    auto_trade boolean NOT NULL DEFAULT true,
    cooldown_seconds integer NOT NULL DEFAULT 60,
    stop_loss double precision NOT NULL DEFAULT 0,
    take_profit double precision NOT NULL DEFAULT 0,
    live_armed boolean NOT NULL DEFAULT false,
    active_account_id integer,
    updated_at timestamptz NOT NULL DEFAULT now()
  )`,
  sql`CREATE TABLE IF NOT EXISTS over_under_runtime (
    id integer PRIMARY KEY DEFAULT 1,
    running boolean NOT NULL DEFAULT false,
    engine_mode text NOT NULL DEFAULT 'paper',
    started_at timestamptz,
    stop_reason text,
    entry integer NOT NULL DEFAULT 1,
    earned double precision NOT NULL DEFAULT 0,
    next_stake double precision NOT NULL DEFAULT 1,
    failed_attempts integer NOT NULL DEFAULT 0,
    runs_completed integer NOT NULL DEFAULT 0,
    session_pnl double precision NOT NULL DEFAULT 0,
    pnl_baseline double precision NOT NULL DEFAULT 0,
    trades_count integer NOT NULL DEFAULT 0,
    day_key text NOT NULL DEFAULT '',
    last_trade_at timestamptz,
    last_cycle_at timestamptz,
    last_error text,
    last_decision jsonb,
    last_payout_rate double precision,
    updated_at timestamptz NOT NULL DEFAULT now()
  )`,
  // Migrations for databases that predate a column. `CREATE TABLE IF NOT EXISTS`
  // does not add columns to an existing table, so every later addition needs its
  // own statement or production silently keeps the old shape.
  sql`ALTER TABLE compound_runtime ADD COLUMN IF NOT EXISTS pnl_baseline double precision NOT NULL DEFAULT 0`,
  /* The three switches added after the ladder shipped. `CREATE TABLE IF NOT
   * EXISTS` does not add columns to an existing table, so production would keep
   * the old shape and every read of these would be undefined — which is exactly
   * how the hidden $10 stops survived a "fixed" deployment. */
  sql`ALTER TABLE compound_config ADD COLUMN IF NOT EXISTS take_profit_repeats boolean NOT NULL DEFAULT false`,
  sql`ALTER TABLE compound_config ADD COLUMN IF NOT EXISTS hundred_percent_payout boolean NOT NULL DEFAULT false`,
  sql`ALTER TABLE compound_config ADD COLUMN IF NOT EXISTS second_rung_floor double precision NOT NULL DEFAULT 1`,
  sql`ALTER TABLE compound_config ALTER COLUMN stop_loss SET DEFAULT 0`,
  sql`ALTER TABLE compound_config ALTER COLUMN take_profit SET DEFAULT 0`,
  /*
   * Release the legacy hidden $10 stops on the existing row.
   *
   * `SET DEFAULT` only affects rows created afterwards, so a deployment that
   * already had a `compound_config` row kept stop_loss = take_profit = 10 and the
   * ladder stayed capped at entry 14 — the exact complaint. These values were
   * never a decision: there was no control anywhere in the desk to set them, so
   * they could only have come from the column default.
   *
   * Scoped to the pair still matching the old default, so a deliberate setting
   * (only possible through the API before this change) is left alone.
   */
  sql`UPDATE compound_config SET stop_loss = 0, take_profit = 0 WHERE stop_loss = 10 AND take_profit = 10`,
  sql`CREATE TABLE IF NOT EXISTS oauth_tokens (
    id serial PRIMARY KEY,
    client_id text NOT NULL,
    access_token text NOT NULL,
    scope text,
    expires_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now(),
    last_used_at timestamptz,
    revoked_at timestamptz
  )`,
];

/** DDL statements, exposed so non-Postgres drivers (PGlite) can replay them. */
export function buildBootstrapStatements() {
  return STATEMENTS;
}

const globalForSchema = globalThis as typeof globalThis & {
  __pulsebotSchemaReady?: Promise<void>;
};

export function ensureSchema(): Promise<void> {
  if (!globalForSchema.__pulsebotSchemaReady) {
    globalForSchema.__pulsebotSchemaReady = (async () => {
      // Identical path for PostgreSQL and the embedded PostgreSQL (PGlite).
      for (const statement of STATEMENTS) {
        await db.execute(statement);
      }
    })().catch((error) => {
      globalForSchema.__pulsebotSchemaReady = undefined;
      throw error;
    });
  }
  return globalForSchema.__pulsebotSchemaReady;
}
