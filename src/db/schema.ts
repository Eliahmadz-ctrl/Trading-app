import {
  bigint,
  boolean,
  doublePrecision,
  integer,
  jsonb,
  pgTable,
  serial,
  text,
  timestamp,
} from "drizzle-orm/pg-core";
import type { Analysis } from "@/lib/analysis";

export const accounts = pgTable("accounts", {
  id: serial("id").primaryKey(),
  label: text("label").notNull(),
  /**
   * Deriv v1 options account id (e.g. "VRTC1234567" / "CR1234567"). Trading is
   * scoped per account through the OTP exchange, so this is the identifier every
   * trade call needs. Kept under the historical `login_id` column name.
   */
  loginId: text("login_id").notNull(),
  /** Human label of the account from derivatives API (used for display only). */
  loginIdAlias: text("login_id_alias"),
  token: text("token").notNull(),
  accountType: text("account_type").notNull().default("demo"),
  currency: text("currency").notNull().default("USD"),
  balance: doublePrecision("balance").notNull().default(0),
  isVirtual: boolean("is_virtual").notNull().default(true),
  status: text("status").notNull().default("connected"),
  lastError: text("last_error"),
  lastSyncAt: timestamp("last_sync_at", { withTimezone: true }),
  /**
   * Which Deriv API accepted this token: "v1" (api.derivws.com, OAuth Bearer +
   * OTP socket) or "legacy" (ws.derivws.com v3, `{ authorize }`). Tokens from
   * app.deriv.com only work with legacy, so every call is routed by this.
   */
  api: text("api").notNull().default("v1"),
  /**
   * The app id this token was created for. A PAT is bound to the application it
   * was issued under, so the `Deriv-App-ID` header must match it — not just
   * whatever the deployment happens to be configured with. NULL means "use the
   * deployment default".
   */
  appId: text("app_id"),
  /** "oauth" | "pat" | "legacy" — decides whether the app-id header is sent. */
  tokenKind: text("token_kind").notNull().default("pat"),
  /** OAuth access tokens expire; null for PATs and legacy tokens. */
  tokenExpiresAt: timestamp("token_expires_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const botConfig = pgTable("bot_config", {
  id: integer("id").primaryKey().default(1),
  symbol: text("symbol").notNull().default("R_100"),
  strategy: text("strategy").notNull().default("confluence"),
  duration: integer("duration").notNull().default(5),
  durationUnit: text("duration_unit").notNull().default("t"),
  stake: doublePrecision("stake").notNull().default(1),
  maxStake: doublePrecision("max_stake").notNull().default(5),
  payoutRate: doublePrecision("payout_rate").notNull().default(0.95),
  /**
   * Minimum modelled clearance over break-even, as a probability (0.03 = three
   * points). This is the trade gate — the same rail `touch_config.minClearance`
   * uses. It replaced `min_confidence`, which compared a confluence score to a
   * threshold that was never measured against the payout.
   */
  minClearance: doublePrecision("min_clearance").notNull().default(0.03),
  cooldownSeconds: integer("cooldown_seconds").notNull().default(60),
  maxTradesPerSession: integer("max_trades_per_session").notNull().default(20),
  takeProfit: doublePrecision("take_profit").notNull().default(10),
  stopLoss: doublePrecision("stop_loss").notNull().default(10),
  maxConsecutiveLosses: integer("max_consecutive_losses").notNull().default(3),
  martingale: boolean("martingale").notNull().default(false),
  martingaleMultiplier: doublePrecision("martingale_multiplier").notNull().default(2),
  maxMartingaleSteps: integer("max_martingale_steps").notNull().default(2),
  maxOpenTrades: integer("max_open_trades").notNull().default(1),
  autoTrade: boolean("auto_trade").notNull().default(true),
  publishSignals: boolean("publish_signals").notNull().default(true),
  liveArmed: boolean("live_armed").notNull().default(false),
  activeAccountId: integer("active_account_id"),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export const signals = pgTable("signals", {
  id: serial("id").primaryKey(),
  publicId: text("public_id").notNull().unique(),
  symbol: text("symbol").notNull(),
  displayName: text("display_name").notNull(),
  contractType: text("contract_type").notNull(),
  duration: integer("duration").notNull(),
  durationUnit: text("duration_unit").notNull().default("t"),
  confidence: integer("confidence").notNull(),
  bias: doublePrecision("bias").notNull().default(0),
  entrySpot: doublePrecision("entry_spot").notNull(),
  exitSpot: doublePrecision("exit_spot"),
  entryEpoch: bigint("entry_epoch", { mode: "number" }).notNull(),
  entryTime: timestamp("entry_time", { withTimezone: true }).notNull().defaultNow(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  status: text("status").notNull().default("pending"),
  source: text("source").notNull().default("bot"),
  summary: text("summary").notNull().default(""),
  analysis: jsonb("analysis").$type<Analysis>(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const trades = pgTable("trades", {
  id: serial("id").primaryKey(),
  signalId: integer("signal_id"),
  accountId: integer("account_id"),
  mode: text("mode").notNull().default("paper"),
  /**
   * Which strategy opened this row: "rise-fall" or "touch".
   *
   * Both strategies write to one trades table so the expectancy ledger buckets
   * them the same way — a bucket keyed by contract type already separates
   * ONETOUCH from CALL. The column exists so a screen can show only its own
   * strategy's activity without guessing from contract type.
   */
  strategy: text("strategy").notNull().default("rise-fall"),
  contractId: text("contract_id"),
  proposalId: text("proposal_id"),
  symbol: text("symbol").notNull(),
  contractType: text("contract_type").notNull(),
  stake: doublePrecision("stake").notNull(),
  /** Barrier level for a barrier contract; null for Rise/Fall. */
  barrier: doublePrecision("barrier"),
  /** Signed distance from spot at entry, as a percentage of spot. */
  barrierDistancePct: doublePrecision("barrier_distance_pct"),
  /**
   * What the model said before the order, kept so a settled trade can be
   * compared against its own forecast. Without this the ledger can measure the
   * win rate but not whether the model was any good.
   */
  modelledProbability: doublePrecision("modelled_probability"),
  breakEvenProbability: doublePrecision("break_even_probability"),
  modelClearance: doublePrecision("model_clearance"),
  entrySpot: doublePrecision("entry_spot"),
  exitSpot: doublePrecision("exit_spot"),
  entryEpoch: bigint("entry_epoch", { mode: "number" }).notNull(),
  duration: integer("duration").notNull(),
  durationUnit: text("duration_unit").notNull().default("t"),
  payout: doublePrecision("payout"),
  profit: doublePrecision("profit"),
  status: text("status").notNull().default("open"),
  confidence: integer("confidence"),
  error: text("error"),
  openedAt: timestamp("opened_at", { withTimezone: true }).notNull().defaultNow(),
  settledAt: timestamp("settled_at", { withTimezone: true }),
});

export const events = pgTable("events", {
  id: serial("id").primaryKey(),
  level: text("level").notNull().default("info"),
  message: text("message").notNull(),
  meta: jsonb("meta"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const runtime = pgTable("runtime", {
  id: integer("id").primaryKey().default(1),
  running: boolean("running").notNull().default(false),
  engineMode: text("engine_mode").notNull().default("paper"),
  startedAt: timestamp("started_at", { withTimezone: true }),
  stopReason: text("stop_reason"),
  sessionPnl: doublePrecision("session_pnl").notNull().default(0),
  consecutiveLosses: integer("consecutive_losses").notNull().default(0),
  wins: integer("wins").notNull().default(0),
  losses: integer("losses").notNull().default(0),
  tradesCount: integer("trades_count").notNull().default(0),
  dayKey: text("day_key").notNull().default(""),
  lastTradeAt: timestamp("last_trade_at", { withTimezone: true }),
  lastSignalAt: timestamp("last_signal_at", { withTimezone: true }),
  lastCycleAt: timestamp("last_cycle_at", { withTimezone: true }),
  lastHeartbeat: timestamp("last_heartbeat", { withTimezone: true }),
  lastError: text("last_error"),
  lastAnalysis: jsonb("last_analysis").$type<Analysis>(),
  lastPrice: doublePrecision("last_price"),
  feedSource: text("feed_source").notNull().default("unknown"),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

/**
 * Touch / No Touch engine configuration.
 *
 * Separate from `bot_config` because the two strategies need different numbers:
 * a Rise/Fall leg lasts ticks with a ~95% payout, a Touch leg lasts minutes with
 * whatever Deriv quotes per barrier. Sharing one row would let a symbol or
 * duration set on the terminal silently retarget the barrier bot.
 */
export const touchConfig = pgTable("touch_config", {
  id: integer("id").primaryKey().default(1),
  symbol: text("symbol").notNull().default("R_100"),
  durationMinutes: integer("duration_minutes").notNull().default(2),
  stake: doublePrecision("stake").notNull().default(1),
  /** Minimum modelled clearance over the quoted break-even, as a probability. */
  minClearance: doublePrecision("min_clearance").notNull().default(0.03),
  minWinProbability: doublePrecision("min_win_probability").notNull().default(0.5),
  barrierPolicy: text("barrier_policy").notNull().default("nearest"),
  autoTrade: boolean("auto_trade").notNull().default(true),
  maxTradesPerSession: integer("max_trades_per_session").notNull().default(6),
  takeProfit: doublePrecision("take_profit").notNull().default(10),
  stopLoss: doublePrecision("stop_loss").notNull().default(10),
  maxConsecutiveLosses: integer("max_consecutive_losses").notNull().default(3),
  maxOpenTrades: integer("max_open_trades").notNull().default(1),
  cooldownSeconds: integer("cooldown_seconds").notNull().default(120),
  liveArmed: boolean("live_armed").notNull().default(false),
  activeAccountId: integer("active_account_id"),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

/** Running state and session counters for the Touch engine. */
export const touchRuntime = pgTable("touch_runtime", {
  id: integer("id").primaryKey().default(1),
  running: boolean("running").notNull().default(false),
  engineMode: text("engine_mode").notNull().default("paper"),
  startedAt: timestamp("started_at", { withTimezone: true }),
  stopReason: text("stop_reason"),
  sessionPnl: doublePrecision("session_pnl").notNull().default(0),
  consecutiveLosses: integer("consecutive_losses").notNull().default(0),
  wins: integer("wins").notNull().default(0),
  losses: integer("losses").notNull().default(0),
  tradesCount: integer("trades_count").notNull().default(0),
  dayKey: text("day_key").notNull().default(""),
  lastTradeAt: timestamp("last_trade_at", { withTimezone: true }),
  lastCycleAt: timestamp("last_cycle_at", { withTimezone: true }),
  lastError: text("last_error"),
  /** The most recent decision, so the desk can render a verdict between cycles. */
  lastDecision: jsonb("last_decision"),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

/**
 * Configuration for the compounding ladder — the second Touch bot.
 *
 * It shares `touch_config`'s market and rail settings conceptually, but not its
 * rows: the two bots run independently, and giving the ladder its own config keeps
 * a change to one from silently reshaping the other's staking.
 */
export const compoundConfig = pgTable("compound_config", {
  id: integer("id").primaryKey().default(1),
  symbol: text("symbol").notNull().default("R_100"),
  durationMinutes: integer("duration_minutes").notNull().default(2),
  /** Stake at rung 1, and the exact cost of a loss at any rung. */
  principal: doublePrecision("principal").notNull().default(1),
  /** Consecutive wins that complete a run. */
  entries: integer("entries").notNull().default(6),
  /** Runs that may fail before the bot stops for good. */
  maxFailedAttempts: integer("max_failed_attempts").notNull().default(4),
  /** The same decision rails the Touch bot uses. */
  minClearance: doublePrecision("min_clearance").notNull().default(0.03),
  minWinProbability: doublePrecision("min_win_probability").notNull().default(0.5),
  barrierPolicy: text("barrier_policy").notNull().default("nearest"),
  autoTrade: boolean("auto_trade").notNull().default(true),
  cooldownSeconds: integer("cooldown_seconds").notNull().default(120),
  /**
   * Optional money stops. `0` means OFF, not "instantly hit".
   *
   * These used to default to a hidden $10 each, and the take-profit was the real
   * ceiling on a run: at a $1.00 principal with 20% compound profit, cumulative
   * gain passes $10 on entry 14, so the ladder silently stopped there no matter
   * how many entries were configured. Nothing on the desk showed the number, so
   * "the bot only trades to the 13th entry" looked like a bug in the ladder when
   * it was an invisible $10 rail.
   *
   * They default to off because the attempt budget is already a hard, stated cap
   * (principal x maxFailedAttempts). A second invisible one only caused surprise.
   */
  stopLoss: doublePrecision("stop_loss").notNull().default(0),
  takeProfit: doublePrecision("take_profit").notNull().default(0),
  /**
   * Keep rotating runs after the take-profit fires, instead of stopping.
   *
   * The take-profit used to be terminal: it set `running = false`, so a run that
   * reached the target ended the session rather than banking it and starting the
   * next one. With this on, the target is confirmed *hit* — the run ends, the
   * profit is kept, the attempt budget is cleared and the ladder begins its next
   * run from the principal. The take-profit still fires; it just no longer means
   * "and never trade again".
   *
   * Off by default, because silently continuing to trade past a limit somebody
   * set is worse than stopping short of it.
   */
  takeProfitRepeats: boolean("take_profit_repeats").notNull().default(false),
  /**
   * Demand a +100% payout per trade, so $1 in returns $2 and $10 returns $20.
   *
   * This is a different strategy, not a bigger setting. Under the default
   * compounding rule the rung stakes whatever Deriv pays at the nearest coarse
   * barrier — around +20% — which is a 83% break-even. Demanding +100% moves the
   * trade to the nearest few ticks, where the payout doubles and the win
   * probability falls toward a coin flip, so the break-even is 50%. The switch
   * exists because that trade-off is the user's to make; the desk shows both
   * expected values side by side rather than implying one is free.
   */
  hundredPercentPayout: boolean("hundred_percent_payout").notNull().default(false),
  /**
   * What entry 1's win must leave, so entry 2 can start at $1.00 or more.
   *
   * Only bites when the principal is under this: a $1.00 principal at +20% already
   * returns $1.20, so the rule is satisfied and nothing is demanded. A $0.35
   * principal returns $0.42, which would leave entry 2 at $0.35 again — not a
   * ladder, just flat-betting the minimum until it loses. Set to 0 to switch it
   * off and accept the flat rungs.
   */
  secondRungFloor: doublePrecision("second_rung_floor").notNull().default(1),
  liveArmed: boolean("live_armed").notNull().default(false),
  activeAccountId: integer("active_account_id"),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

/**
 * Live state for the compounding ladder.
 *
 * `entry`, `earned` and `failedAttempts` are the ladder's position. They are
 * stored rather than derived because a restart mid-run must resume at the same
 * rung with the same compounded stake — recomputing from history would let a
 * deployment boundary silently reset a run, which is exactly the moment a
 * compounding bot is most dangerous.
 */
export const compoundRuntime = pgTable("compound_runtime", {
  id: integer("id").primaryKey().default(1),
  running: boolean("running").notNull().default(false),
  engineMode: text("engine_mode").notNull().default("paper"),
  startedAt: timestamp("started_at", { withTimezone: true }),
  stopReason: text("stop_reason"),
  /** Which rung of the current run comes next (1-based). */
  entry: integer("entry").notNull().default(1),
  /** Profit realised on the rungs already won in the current run. */
  earned: doublePrecision("earned").notNull().default(0),
  /** The stake for the next rung, compounded from `earned`. */
  nextStake: doublePrecision("next_stake").notNull().default(1),
  /** Failed runs. Reset by a completed run, so the budget spans the session. */
  failedAttempts: integer("failed_attempts").notNull().default(0),
  /** Completed runs. */
  runsCompleted: integer("runs_completed").notNull().default(0),
  sessionPnl: doublePrecision("session_pnl").notNull().default(0),
  /**
   * The session P&L when the ladder was last started or resumed.
   *
   * The money stops must be evaluated against movement *since the operator last
   * acknowledged them*, not against a lifetime total. Without this, resuming after
   * a take-profit did nothing: `running` went true, the total was still over the
   * limit, and the next cycle refused for the same reason — so only a full reset
   * could restart trading, which throws away the run.
   */
  pnlBaseline: doublePrecision("pnl_baseline").notNull().default(0),
  tradesCount: integer("trades_count").notNull().default(0),
  dayKey: text("day_key").notNull().default(""),
  lastTradeAt: timestamp("last_trade_at", { withTimezone: true }),
  lastCycleAt: timestamp("last_cycle_at", { withTimezone: true }),
  lastError: text("last_error"),
  /** The most recent decision, so the desk can render a verdict between cycles. */
  lastDecision: jsonb("last_decision"),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

/**
 * Over/Under (digit) strategy — its own bot, its own ladder state.
 *
 * A separate pair of tables rather than a `strategy` discriminator on
 * `compound_config`, for the same reason the Touch engine has its own: the
 * ladder arithmetic is shared, but the *decision* is not. The compound ladder
 * asks "where am I in the rung sequence"; this bot also has to ask "which digit
 * did the tape actually land on, and does clearing the barrier beat the price
 * the venue is charging". Two decisions, two places to read the settings from,
 * so a change to one desk's rails cannot silently move the other's.
 */
export const overUnderConfig = pgTable("over_under_config", {
  id: integer("id").primaryKey().default(1),
  symbol: text("symbol").notNull().default("R_100"),
  /** Barrier digit. DIGITOVER accepts 0–8, DIGITUNDER accepts 1–9. */
  barrier: integer("barrier").notNull().default(5),
  /** Which side of the barrier is being bought. */
  contractType: text("contract_type").notNull().default("DIGITOVER"),
  /** Contract length, in `durationUnit`. Sent to Deriv as `duration`. */
  duration: integer("duration").notNull().default(5),
  /** How `duration` is read — Deriv's own enum, not free text. */
  durationUnit: text("duration_unit").notNull().default("t"),
  /** Stake at rung 1, and the exact cost of a loss at any rung. */
  principal: doublePrecision("principal").notNull().default(1),
  /** Consecutive wins that complete a run. */
  entries: integer("entries").notNull().default(6),
  /** Runs that may fail before the bot stops for good. */
  maxFailedAttempts: integer("max_failed_attempts").notNull().default(4),
  /** How much measured probability must beat break-even by before a trade. */
  minClearance: doublePrecision("min_clearance").notNull().default(0.03),
  /** Absolute floor on the measured probability, independent of clearance. */
  minWinProbability: doublePrecision("min_win_probability").notNull().default(0.5),
  /** Ticks of tape required before the distribution is trusted at all. */
  minSamples: integer("min_samples").notNull().default(120),
  autoTrade: boolean("auto_trade").notNull().default(true),
  cooldownSeconds: integer("cooldown_seconds").notNull().default(60),
  /** Money stops. `0` means OFF, not "instantly hit". */
  stopLoss: doublePrecision("stop_loss").notNull().default(0),
  takeProfit: doublePrecision("take_profit").notNull().default(0),
  liveArmed: boolean("live_armed").notNull().default(false),
  activeAccountId: integer("active_account_id"),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export const overUnderRuntime = pgTable("over_under_runtime", {
  id: integer("id").primaryKey().default(1),
  running: boolean("running").notNull().default(false),
  engineMode: text("engine_mode").notNull().default("paper"),
  startedAt: timestamp("started_at", { withTimezone: true }),
  stopReason: text("stop_reason"),
  /** Which rung of the current run comes next (1-based). */
  entry: integer("entry").notNull().default(1),
  /** Profit realised on the rungs already won in the current run. */
  earned: doublePrecision("earned").notNull().default(0),
  /** The stake for the next rung, compounded from `earned`. */
  nextStake: doublePrecision("next_stake").notNull().default(1),
  failedAttempts: integer("failed_attempts").notNull().default(0),
  runsCompleted: integer("runs_completed").notNull().default(0),
  sessionPnl: doublePrecision("session_pnl").notNull().default(0),
  pnlBaseline: doublePrecision("pnl_baseline").notNull().default(0),
  tradesCount: integer("trades_count").notNull().default(0),
  dayKey: text("day_key").notNull().default(""),
  lastTradeAt: timestamp("last_trade_at", { withTimezone: true }),
  lastCycleAt: timestamp("last_cycle_at", { withTimezone: true }),
  lastError: text("last_error"),
  lastDecision: jsonb("last_decision"),
  /**
   * The payout rate the venue last quoted for this barrier, as a fraction of
   * stake (0.2 = +20%).
   *
   * The break-even the gate compares against is `1/(1+payoutRate)`, so this
   * number IS the decision. It is never guessed: `null` means no proposal has
   * been measured yet and the cycle refuses rather than assuming 20%, because a
   * gate run against a made-up payout would clear or refuse for reasons that
   * have nothing to do with the price being charged.
   */
  lastPayoutRate: doublePrecision("last_payout_rate"),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export type Account = typeof accounts.$inferSelect;
export type OverUnderConfig = typeof overUnderConfig.$inferSelect;
export type OverUnderRuntime = typeof overUnderRuntime.$inferSelect;
export type CompoundConfig = typeof compoundConfig.$inferSelect;
export type CompoundRuntime = typeof compoundRuntime.$inferSelect;
export type TouchConfig = typeof touchConfig.$inferSelect;
export type TouchRuntime = typeof touchRuntime.$inferSelect;
export type BotConfig = typeof botConfig.$inferSelect;
export type Signal = typeof signals.$inferSelect;
export type Trade = typeof trades.$inferSelect;
export type EventRow = typeof events.$inferSelect;
export type Runtime = typeof runtime.$inferSelect;

/**
 * Registered Deriv OAuth2 applications. The client secret is stored encrypted
 * and never leaves the server; the operator enters it in the terminal instead
 * of putting it in a deployment env var or a chat message.
 */
export const derivApps = pgTable("deriv_apps", {
  id: serial("id").primaryKey(),
  /** The registered OAuth 2.0 client id (an App ID from developers.deriv.com). */
  clientId: text("client_id").notNull(),
  /**
   * Optional. Deriv's documented PKCE flow is a *public client* flow and does not
   * use a secret, so this stays empty for the normal path. It is only stored if
   * someone supplies one — a confidential client would need it.
   */
  clientSecret: text("client_secret").notNull().default(""),
  redirectUri: text("redirect_uri").notNull(),
  /** Space-separated scopes requested at authorisation time. */
  scopes: text("scopes").notNull().default("trade"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

/**
 * One in-flight authorisation request. Holds the PKCE verifier between the
 * redirect out and the callback, keyed by the `state` value, single use.
 */
export const oauthFlows = pgTable("oauth_flows", {
  id: serial("id").primaryKey(),
  state: text("state").notNull(),
  /** PKCE code_verifier, encrypted at rest. */
  codeVerifier: text("code_verifier").notNull(),
  clientId: text("client_id").notNull(),
  redirectUri: text("redirect_uri").notNull(),
  scopes: text("scopes").notNull().default("trade"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  usedAt: timestamp("used_at", { withTimezone: true }),
});

/** Issued access tokens. There is no refresh token — expiry means re-auth. */
export const oauthTokens = pgTable("oauth_tokens", {
  id: serial("id").primaryKey(),
  clientId: text("client_id").notNull(),
  /** Access token, encrypted at rest. */
  accessToken: text("access_token").notNull(),
  scope: text("scope"),
  expiresAt: timestamp("expires_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
  revokedAt: timestamp("revoked_at", { withTimezone: true }),
});
