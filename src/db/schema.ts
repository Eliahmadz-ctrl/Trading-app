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
  minConfidence: integer("min_confidence").notNull().default(68),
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
  contractId: text("contract_id"),
  proposalId: text("proposal_id"),
  symbol: text("symbol").notNull(),
  contractType: text("contract_type").notNull(),
  stake: doublePrecision("stake").notNull(),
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

export type Account = typeof accounts.$inferSelect;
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
