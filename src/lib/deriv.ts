import type { GrowthOption, SymbolInfo, Tick } from './types';
import { FALLBACK_GROWTH_RATES, FALLBACK_SYMBOLS, DEMO_GROWTH_RATES } from './types';

export interface DerivCallbacks {
  onStatus: (status: string) => void;
  onTick: (tick: Tick) => void;
  onHistory: (ticks: Tick[]) => void;
  onBalance: (balance: number, currency: string) => void;
  onOpenContract: (data: Record<string, unknown>) => void;
  onLog: (level: 'info' | 'success' | 'warn' | 'error' | 'trade', message: string) => void;
}

interface Pending {
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
  msgType: string;
}

const DERIV_WS = 'wss://ws.derivws.com/websockets/v3';
const DEFAULT_APP_ID = '1089';

const DEMO_BASE_PRICES: Record<string, number> = {
  R_100: 1523.45, R_75: 845.12, R_50: 432.67, R_25: 198.34, R_10: 98.76,
  '1HZ100V': 1523.45, '1HZ75V': 845.12, '1HZ50V': 432.67, '1HZ25V': 198.34, '1HZ10V': 98.76,
};

export class DerivClient {
  private ws: WebSocket | null = null;
  private reqId = 1;
  private pending = new Map<number, Pending>();
  private mode: 'live' | 'demo' | null = null;
  private appId = DEFAULT_APP_ID;
  private token: string | null = null;
  private symbol = 'R_100';
  private tickSubId: string | null = null;
  private contractSubId: string | null = null;
  private balanceSubId: string | null = null;
  private shouldReconnect = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private demoTimer: ReturnType<typeof setInterval> | null = null;
  private demoTicksWs: WebSocket | null = null;
  private demoPrice = 0;
  private demoBalance = 1000;
  private demoUsingLiveTicks = false;
  private demoContract: {
    contractId: string; stake: number; growthRate: number; value: number; ticksHeld: number; openedAt: number;
  } | null = null;
  private demoContractTimer: ReturnType<typeof setInterval> | null = null;
  private proposalSeq = 1;
  private accountId: string | null = null;
  private reconnectAttempts = 0;
  private maxReconnectAttempts = 5;

  get account() { return this.accountId; }

  constructor(private cb: DerivCallbacks) {}

  get isLive() { return this.mode === 'live'; }
  get isDemo() { return this.mode === 'demo'; }
  get connected() { return this.mode !== null; }

  /* ---------------- Live connection ---------------- */

  async connectLive(appId: string, token?: string): Promise<void> {
    this.disconnect(true);
    this.appId = appId.trim() || DEFAULT_APP_ID;
    this.token = token?.trim() || null;
    this.mode = 'live';
    this.shouldReconnect = true;
    this.reconnectAttempts = 0;
    this.cb.onStatus('connecting');
    this.cb.onLog('info', `Connecting to Deriv WebSocket (app_id ${this.appId})…`);

    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(`${DERIV_WS}?app_id=${encodeURIComponent(this.appId)}`);
      this.ws = ws;
      const timeout = setTimeout(() => reject(new Error('Connection timed out. Check your internet connection.')), 15000);
      ws.onopen = () => {
        clearTimeout(timeout);
        this.cb.onStatus('connected');
        this.cb.onLog('success', 'Connected to Deriv WebSocket.');
        resolve();
      };
      ws.onerror = (ev) => {
        clearTimeout(timeout);
        reject(new Error(`WebSocket error (${ev.type}). Check your internet connection and app_id.`));
      };
      ws.onmessage = (ev) => this.handleMessage(ev.data);
      ws.onclose = (ev) => {
        this.ws = null;
        this.pending.clear();
        const closeInfo = ev.code !== 1000 || ev.reason ? ` (code ${ev.code}${ev.reason ? ': ' + ev.reason : ''})` : '';
        if (this.shouldReconnect && this.mode === 'live') {
          this.reconnectAttempts++;
          if (this.reconnectAttempts <= this.maxReconnectAttempts) {
            this.cb.onStatus('connecting');
            this.cb.onLog('warn', `Connection closed${closeInfo}. Reconnecting in 3s (attempt ${this.reconnectAttempts}/${this.maxReconnectAttempts})…`);
            this.reconnectTimer = setTimeout(() => {
              if (this.shouldReconnect) this.connectLive(this.appId, this.token ?? undefined).catch(() => {});
            }, 3000);
          } else {
            this.shouldReconnect = false;
            this.cb.onStatus('failed');
            this.cb.onLog('error', `Connection failed after ${this.maxReconnectAttempts} attempts${closeInfo}. Please check your internet connection and try again.`);
          }
        } else if (this.mode === 'live') {
          this.cb.onStatus('disconnected');
          this.cb.onLog('info', `Disconnected from Deriv${closeInfo}.`);
        }
      };
    });

    if (this.token) {
      try {
        const res = (await this.send({ authorize: this.token })) as Record<string, unknown>;
        const auth = (res.authorize ?? {}) as Record<string, unknown>;
        const loginid = auth.loginid ? String(auth.loginid) : 'unknown';
        this.accountId = loginid;
        this.cb.onStatus('authorized');
        this.cb.onLog('success', `Authorized as Deriv account ${loginid}.`);
        // Balance comes back with authorize; also subscribe for live updates.
        await this.subscribeBalance().catch(() => {});
      } catch (e) {
        this.cb.onStatus('connected');
        this.cb.onLog('error', `Authorization failed: ${e instanceof Error ? e.message : String(e)}. Live ticks still available; trading requires a valid token.`);
      }
    }
  }

  connectDemo(): void {
    this.disconnect(true);
    this.mode = 'demo';
    this.shouldReconnect = false;
    this.demoBalance = 1000;
    this.demoPrice = DEMO_BASE_PRICES[this.symbol] ?? 1000;
    this.demoUsingLiveTicks = false;
    this.cb.onStatus('demo');
    this.cb.onLog('info', 'Demo mode: simulated contracts. Live quotes from Deriv.');
    this.cb.onBalance(this.demoBalance, 'USD');
    // Fetch live quotes from Deriv WebSocket (public tick feed, no auth needed)
    this.connectDemoTicks();
  }

  /** Connect to Deriv WebSocket for live tick quotes only (no authorization, no trading). */
  private connectDemoTicks(): void {
    const wsUrl = `${DERIV_WS}?app_id=${encodeURIComponent(this.appId)}`;
    this.demoTicksWs = new WebSocket(wsUrl);
    const timeout = setTimeout(() => {
      if (this.demoTicksWs && this.demoTicksWs.readyState === WebSocket.CONNECTING) {
        this.cb.onLog('warn', 'Live quote feed timed out. Falling back to simulated ticks.');
        this.startDemoTicks();
      }
    }, 10000);

    this.demoTicksWs.onopen = () => {
      clearTimeout(timeout);
      this.cb.onLog('success', 'Connected to Deriv live quote feed.');
      // Subscribe to live ticks for the selected symbol
      void this.sendDemoTickSubscribe(this.symbol);
    };

    this.demoTicksWs.onmessage = (ev) => {
      let msg: Record<string, unknown>;
      try { msg = JSON.parse(ev.data); } catch { return; }
      const msgType = String(msg.msg_type ?? '');
      const error = msg.error as { code?: string; message?: string } | undefined;
      if (error) {
        this.cb.onLog('error', `Deriv quote feed error [${error.code ?? 'unknown'}]: ${error.message ?? 'Unknown error'}`);
        return;
      }
      if (msgType === 'tick' && msg.tick) {
        const t = msg.tick as Record<string, unknown>;
        const tick: Tick = {
          epoch: Number(t.epoch ?? Math.floor(Date.now() / 1000)),
          quote: Number(t.quote ?? 0),
          symbol: String(t.symbol ?? this.symbol),
        };
        if (tick.symbol === this.symbol) {
          this.demoPrice = tick.quote;
          this.cb.onTick(tick);
        }
      }
      // Also handle history response for initial chart data
      if (msgType === 'history' && Array.isArray(msg.history)) {
        const ticks: Tick[] = (msg.history as Record<string, unknown>[]).map((h) => ({
          epoch: Number(h.epoch ?? 0),
          quote: Number(h.quote ?? 0),
          symbol: this.symbol,
        }));
        if (ticks.length > 0) {
          this.demoPrice = ticks[ticks.length - 1].quote;
          this.cb.onHistory(ticks);
        }
      }
    };

    this.demoTicksWs.onerror = () => {
      clearTimeout(timeout);
      this.cb.onLog('warn', 'Live quote feed error. Falling back to simulated ticks.');
      this.startDemoTicks();
    };

    this.demoTicksWs.onclose = () => {
      this.demoTicksWs = null;
      if (this.demoUsingLiveTicks && this.mode === 'demo') {
        this.cb.onLog('warn', 'Live quote feed disconnected. Falling back to simulated ticks.');
        this.startDemoTicks();
      }
    };
  }

  /** Subscribe to live ticks for a symbol on the demo quote feed. */
  private async sendDemoTickSubscribe(symbol: string): Promise<void> {
    if (!this.demoTicksWs || this.demoTicksWs.readyState !== WebSocket.OPEN) return;
    // First get historical ticks to seed the chart
    try {
      const hist = (await this.sendDemoRequest({
        ticks_history: symbol, adjust_start_time: 1, count: 200, end: 'latest', style: 'ticks',
      })) as Record<string, unknown>;
      if (Array.isArray(hist.history)) {
        const ticks: Tick[] = (hist.history as Record<string, unknown>[]).map((h) => ({
          epoch: Number(h.epoch ?? 0), quote: Number(h.quote ?? 0), symbol,
        }));
        if (ticks.length > 0) {
          this.demoPrice = ticks[ticks.length - 1].quote;
          this.cb.onHistory(ticks);
        }
      }
    } catch { /* history is best-effort */ }
    // Then subscribe to live ticks
    try {
      await this.sendDemoRequest({ ticks: symbol, subscribe: 1 });
      this.demoUsingLiveTicks = true;
      this.cb.onLog('success', `Subscribed to live ticks for ${symbol}.`);
    } catch (e) {
      this.cb.onLog('warn', `Failed to subscribe to live ticks: ${e instanceof Error ? e.message : String(e)}. Falling back to simulated.`);
      this.startDemoTicks();
    }
  }

  /** Send a request on the demo quote feed WebSocket. */
  private sendDemoRequest(payload: Record<string, unknown>): Promise<unknown> {
    return new Promise((resolve, reject) => {
      if (!this.demoTicksWs || this.demoTicksWs.readyState !== WebSocket.OPEN) {
        reject(new Error('Demo quote feed not connected.'));
        return;
      }
      const reqId = this.reqId++;
      this.demoTicksWs.send(JSON.stringify({ ...payload, req_id: reqId }));
      setTimeout(() => reject(new Error('Demo quote feed request timed out.')), 10000);
      // Resolve immediately — data arrives via onmessage
      resolve({ req_id: reqId });
    });
  }

  disconnect(silent = false) {
    this.shouldReconnect = false;
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null; }
    if (this.demoTimer) { clearInterval(this.demoTimer); this.demoTimer = null; }
    if (this.demoContractTimer) { clearInterval(this.demoContractTimer); this.demoContractTimer = null; }
    if (this.demoTicksWs) {
      try { this.demoTicksWs.close(); } catch { /* noop */ }
      this.demoTicksWs = null;
    }
    this.demoUsingLiveTicks = false;
    if (this.ws) {
      try { this.ws.close(); } catch { /* noop */ }
      this.ws = null;
    }
    this.pending.clear();
    this.tickSubId = null;
    this.contractSubId = null;
    this.balanceSubId = null;
    this.demoContract = null;
    if (!silent) {
      this.mode = null;
      this.cb.onStatus('disconnected');
      this.cb.onLog('info', 'Disconnected from Deriv.');
    }
  }

  private handleMessage(raw: string) {
    let msg: Record<string, unknown>;
    try { msg = JSON.parse(raw); } catch { return; }
    const reqId = typeof msg.req_id === 'number' ? msg.req_id : null;
    const msgType = String(msg.msg_type ?? '');
    const error = msg.error as { code?: string; message?: string } | undefined;

    if (error) {
      this.cb.onLog('error', `Deriv error [${error.code ?? 'unknown'}]: ${error.message ?? 'Unknown error'}`);
      if (reqId !== null && this.pending.has(reqId)) {
        this.pending.get(reqId)!.reject(new Error(error.message ?? 'Deriv API error'));
        this.pending.delete(reqId);
      }
      return;
    }

    // Route subscription streams first (they share msg_type with responses).
    if (msgType === 'tick' && msg.tick) {
      const t = msg.tick as Record<string, unknown>;
      const tick: Tick = {
        epoch: Number(t.epoch ?? Math.floor(Date.now() / 1000)),
        quote: Number(t.quote ?? 0),
        symbol: String(t.symbol ?? this.symbol),
      };
      if (tick.symbol === this.symbol) this.cb.onTick(tick);
      // fall through to resolve pending too
    }
    if (msgType === 'history' && Array.isArray(msg.history)) {
      const ticks: Tick[] = (msg.history as Record<string, unknown>[]).map((h) => ({
        epoch: Number(h.epoch ?? 0),
        quote: Number(h.quote ?? 0),
        symbol: this.symbol,
      }));
      this.cb.onHistory(ticks);
    }
    if (msgType === 'balance' && msg.balance) {
      const b = msg.balance as Record<string, unknown>;
      this.cb.onBalance(Number(b.balance ?? 0), String(b.currency ?? 'USD'));
    }
    if (msgType === 'proposal_open_contract' && msg.proposal_open_contract) {
      this.cb.onOpenContract(msg.proposal_open_contract as Record<string, unknown>);
    }
    if (msgType === 'buy' && msg.buy) {
      this.cb.onOpenContract(msg.buy as Record<string, unknown>);
    }

    if (reqId !== null && this.pending.has(reqId)) {
      this.pending.get(reqId)!.resolve(msg);
      this.pending.delete(reqId);
    }
  }

  private send(payload: Record<string, unknown>): Promise<unknown> {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error('Not connected to Deriv.'));
    }
    const reqId = this.reqId++;
    const msgType = Object.keys(payload)[0];
    return new Promise((resolve, reject) => {
      this.pending.set(reqId, { resolve, reject, msgType });
      this.ws!.send(JSON.stringify({ ...payload, req_id: reqId }));
      setTimeout(() => {
        if (this.pending.has(reqId)) {
          this.pending.delete(reqId);
          reject(new Error(`Request timed out: ${msgType}`));
        }
      }, 20000);
    });
  }

  /* ---------------- Market data ---------------- */

  async getActiveSymbols(): Promise<SymbolInfo[]> {
    if (this.isDemo) return FALLBACK_SYMBOLS;
    try {
      const res = (await this.send({ active_symbols: 'brief', product_type: 'basic' })) as Record<string, unknown>;
      const list = (res.active_symbols ?? []) as Record<string, unknown>[];
      const synthetic = list
        .filter((s) => String(s.market) === 'synthetic_index')
        .map((s) => ({
          symbol: String(s.symbol),
          displayName: String(s.display_name ?? s.symbol),
          market: String(s.market),
          submarket: String(s.submarket ?? ''),
          pip: Number(s.pip ?? 0.01),
        }));
      return synthetic.length > 0 ? synthetic : FALLBACK_SYMBOLS;
    } catch {
      return FALLBACK_SYMBOLS;
    }
  }

  async getGrowthRates(symbol: string): Promise<GrowthOption[]> {
    if (this.isDemo) return DEMO_GROWTH_RATES;
    try {
      const res = (await this.send({ contracts_for: symbol, product_type: 'basic' })) as Record<string, unknown>;
      const cf = (res.contracts_for ?? {}) as Record<string, unknown>;
      const available = (cf.available ?? []) as Record<string, unknown>[];
      const rates = new Set<number>();

      for (const item of available) {
        if (String(item.contract_type ?? '').toUpperCase() !== 'ACCU') continue;
        const push = (v: unknown) => {
          const n = Number(v);
          if (Number.isFinite(n) && n > 0 && n < 1) rates.add(Math.round(n * 10000) / 10000);
        };
        push(item.growth_rate);
        if (Array.isArray(item.growth_rates)) item.growth_rates.forEach(push);
        const details = item.contract_type_details as Record<string, unknown> | undefined;
        if (details) {
          push(details.growth_rate);
          if (Array.isArray(details.growth_rates)) details.growth_rates.forEach(push);
        }
        // Some responses nest the rate under `contract_type_details` variants.
        const ctd = item as Record<string, unknown>;
        for (const key of Object.keys(ctd)) {
          if (key.toLowerCase().includes('growth')) push(ctd[key]);
        }
      }

      if (rates.size === 0) {
        this.cb.onLog('warn', 'contracts_for returned no parseable Accumulator growth rates. Showing labelled fallback rates — refresh after connecting to retry.');
        return FALLBACK_GROWTH_RATES;
      }
      const sorted = [...rates].sort((a, b) => a - b);
      this.cb.onLog('success', `Loaded ${sorted.length} Accumulator growth rate(s) from Deriv for ${symbol}.`);
      return sorted.map((r) => ({
        rate: r,
        label: `${(r * 100).toFixed(r * 100 % 1 === 0 ? 0 : 2)}%`,
        source: 'live-api' as const,
      }));
    } catch (e) {
      this.cb.onLog('warn', `Could not load growth rates from Deriv (${e instanceof Error ? e.message : String(e)}). Showing labelled fallback rates.`);
      return FALLBACK_GROWTH_RATES;
    }
  }

  async setSymbol(symbol: string): Promise<void> {
    this.symbol = symbol;
    if (this.isDemo) {
      if (this.demoUsingLiveTicks && this.demoTicksWs) {
        // Re-subscribe to live ticks for the new symbol on the demo quote feed
        this.cb.onLog('info', `Switching live quote feed to ${symbol}.`);
        void this.sendDemoTickSubscribe(symbol);
        return;
      }
      this.demoPrice = DEMO_BASE_PRICES[symbol] ?? 1000;
      this.cb.onLog('info', `Demo symbol set to ${symbol}.`);
      return;
    }
    if (!this.ws) return;
    // Forget previous tick subscription if we have one.
    if (this.tickSubId) {
      try { await this.send({ forget: this.tickSubId }); } catch { /* noop */ }
      this.tickSubId = null;
    }
    // Historical ticks (also seeds the chart), then live ticks.
    try {
      const hist = (await this.send({
        ticks_history: symbol, adjust_start_time: 1, count: 200, end: 'latest', style: 'ticks', subscribe: 1,
      })) as Record<string, unknown>;
      const sub = hist.subscription as Record<string, unknown> | undefined;
      if (sub?.id) this.tickSubId = String(sub.id);
      if (Array.isArray(hist.history)) {
        const ticks: Tick[] = (hist.history as Record<string, unknown>[]).map((h) => ({
          epoch: Number(h.epoch ?? 0), quote: Number(h.quote ?? 0), symbol,
        }));
        this.cb.onHistory(ticks);
      }
    } catch (e) {
      this.cb.onLog('error', `Failed to load tick history for ${symbol}: ${e instanceof Error ? e.message : String(e)}`);
    }
    try {
      const res = (await this.send({ ticks: symbol, subscribe: 1 })) as Record<string, unknown>;
      const sub = res.subscription as Record<string, unknown> | undefined;
      if (sub?.id) this.tickSubId = String(sub.id);
      if (res.tick) {
        const t = res.tick as Record<string, unknown>;
        this.cb.onTick({ epoch: Number(t.epoch ?? 0), quote: Number(t.quote ?? 0), symbol });
      }
    } catch (e) {
      this.cb.onLog('error', `Failed to subscribe to ticks for ${symbol}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  async subscribeBalance(): Promise<void> {
    if (this.isDemo || !this.ws) return;
    try {
      const res = (await this.send({ balance: 1, subscribe: 1 })) as Record<string, unknown>;
      const sub = res.subscription as Record<string, unknown> | undefined;
      if (sub?.id) this.balanceSubId = String(sub.id);
      if (res.balance) {
        const b = res.balance as Record<string, unknown>;
        this.cb.onBalance(Number(b.balance ?? 0), String(b.currency ?? 'USD'));
      }
    } catch { /* balance is best-effort */ }
  }

  async getStatement(limit = 50): Promise<Record<string, unknown>[]> {
    if (this.isDemo || !this.ws) return [];
    try {
      const res = (await this.send({ statement: 1, description: 1, limit })) as Record<string, unknown>;
      return (res.statement ?? []) as Record<string, unknown>[];
    } catch {
      return [];
    }
  }

  /* ---------------- Trading (Accumulator) ---------------- */

  async requestProposal(stake: number, growthRate: number, symbol: string): Promise<{ proposalId: string; askPrice: number }> {
    if (this.isDemo) {
      return { proposalId: `demo-prop-${this.proposalSeq++}`, askPrice: stake };
    }
    const payload: Record<string, unknown> = {
      proposal: 1,
      amount: stake,
      basis: 'stake',
      contract_type: 'ACCU',
      currency: 'USD',
      symbol,
      growth_rate: growthRate,
      subscribe: 1,
    };
    try {
      const res = (await this.send(payload)) as Record<string, unknown>;
      const p = res.proposal as Record<string, unknown>;
      return { proposalId: String(p.id), askPrice: Number(p.ask_price ?? stake) };
    } catch (e) {
      // Some accounts reject `growth_rate` on proposal; retry without it and let
      // the purchase carry the rate. If that also fails, surface the error.
      this.cb.onLog('warn', `Proposal with growth_rate failed (${e instanceof Error ? e.message : String(e)}). Retrying without it…`);
      const retry = { ...payload };
      delete retry.growth_rate;
      const res = (await this.send(retry)) as Record<string, unknown>;
      const p = res.proposal as Record<string, unknown>;
      return { proposalId: String(p.id), askPrice: Number(p.ask_price ?? stake) };
    }
  }

  async purchase(proposalId: string, stake: number): Promise<{ contractId: string; buyPrice: number }> {
    if (this.isDemo) {
      const contractId = `demo-${Date.now()}`;
      this.demoContract = { contractId, stake, growthRate: 0, value: stake, ticksHeld: 0, openedAt: Date.now() };
      this.cb.onLog('trade', `Demo purchase confirmed: contract ${contractId} @ ${stake.toFixed(2)}`);
      return { contractId, buyPrice: stake };
    }
    const res = (await this.send({ buy: proposalId, price: stake })) as Record<string, unknown>;
    const buy = res.buy as Record<string, unknown>;
    const contractId = String(buy.contract_id);
    this.cb.onLog('trade', `Purchase confirmed: contract ${contractId} @ ${Number(buy.buy_price ?? stake).toFixed(2)}`);
    // Subscribe to live contract updates.
    try {
      const sub = (await this.send({ proposal_open_contract: 1, contract_id: Number(contractId), subscribe: 1 })) as Record<string, unknown>;
      const s = sub.subscription as Record<string, unknown> | undefined;
      if (s?.id) this.contractSubId = String(s.id);
      if (sub.proposal_open_contract) this.cb.onOpenContract(sub.proposal_open_contract as Record<string, unknown>);
    } catch { /* open-contract stream is best-effort; polling via ticks still works */ }
    return { contractId, buyPrice: Number(buy.buy_price ?? stake) };
  }

  async sellContract(contractId: string): Promise<{ sellPrice: number; profit: number }> {
    if (this.isDemo) {
      const c = this.demoContract;
      if (!c) return { sellPrice: 0, profit: 0 };
      const sellPrice = c.value;
      const profit = sellPrice - c.stake;
      this.demoBalance += profit;
      this.cb.onBalance(this.demoBalance, 'USD');
      this.demoContract = null;
      if (this.demoContractTimer) { clearInterval(this.demoContractTimer); this.demoContractTimer = null; }
      this.cb.onLog('trade', `Demo sold contract ${contractId} @ ${sellPrice.toFixed(2)} (P/L ${profit >= 0 ? '+' : ''}${profit.toFixed(2)})`);
      return { sellPrice, profit };
    }
    const res = (await this.send({ sell: Number(contractId), min_price: 0 })) as Record<string, unknown>;
    const sell = res.sell as Record<string, unknown>;
    const sellPrice = Number(sell.sell_price ?? 0);
    const profit = Number(sell.profit ?? sellPrice - Number(sell.buy_price ?? 0));
    this.cb.onLog('trade', `Sold contract ${contractId} @ ${sellPrice.toFixed(2)} (P/L ${profit >= 0 ? '+' : ''}${profit.toFixed(2)})`);
    return { sellPrice, profit };
  }

  /** Demo: start accumulator value simulation for an open demo contract. */
  startDemoContractSim(growthRate: number, onUpdate: (value: number, profit: number, ticksHeld: number) => void) {
    if (!this.demoContract) return;
    this.demoContract.growthRate = growthRate;
    if (this.demoContractTimer) clearInterval(this.demoContractTimer);
    this.demoContractTimer = setInterval(() => {
      const c = this.demoContract;
      if (!c) return;
      c.ticksHeld++;
      // Accumulator-style growth with noise so outcomes are mixed, not guaranteed.
      const drift = c.stake * c.growthRate * 0.18;
      const noise = (Math.random() - 0.48) * c.stake * 0.03;
      c.value = Math.max(0.01, c.value + drift + noise);
      onUpdate(c.value, c.value - c.stake, c.ticksHeld);
    }, 1000);
  }

  /* ---------------- Demo tick engine ---------------- */

  private startDemoTicks() {
    if (this.demoTimer) clearInterval(this.demoTimer);
    this.demoTimer = setInterval(() => {
      const vol = this.demoPrice * 0.0006;
      this.demoPrice = Math.max(0.01, this.demoPrice + (Math.random() - 0.5) * 2 * vol);
      this.cb.onTick({ epoch: Math.floor(Date.now() / 1000), quote: Math.round(this.demoPrice * 100) / 100, symbol: this.symbol });
    }, 1000);
  }
}
