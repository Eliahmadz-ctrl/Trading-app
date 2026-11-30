import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity, AlertTriangle, Crosshair, Gauge, Play, Pause, Square, OctagonX,
  Plug, Unplug, Wallet, TrendingUp, ListOrdered, Info,
} from 'lucide-react';
import { DerivClient } from './lib/deriv';
import { CompoundEngine, analyseTicks, evaluateCondition, expectedFinal, fmtMoney, fmtPct, profitTargetAmount } from './lib/engine';
import type {
  EngineSnapshot, GrowthOption, LogEntry, OpenTrade, SymbolInfo, Tick, TradeRecord, TradingConfig,
} from './lib/types';
import { DEFAULT_CONFIG, DEMO_GROWTH_RATES, FALLBACK_SYMBOLS } from './lib/types';
import TickChart from './components/TickChart';
import Calculator from './components/Calculator';
import ConfigPanel from './components/ConfigPanel';
import HistoryTable from './components/HistoryTable';
import LogPanel from './components/LogPanel';
import ConnectionPanel from './components/ConnectionPanel';

const CONFIG_KEY = 'deriv-compound-config-v1';
const TOKEN_KEY = 'deriv-compound-token-v1';
const APPID_KEY = 'deriv-compound-appid-v1';

function loadConfig(): TradingConfig {
  try {
    const raw = localStorage.getItem(CONFIG_KEY);
    if (raw) {
      const parsed = { ...DEFAULT_CONFIG, ...(JSON.parse(raw) as Partial<TradingConfig>) };
      // Migrate the old default (2×) to calculator-matching 1×. Users who
      // deliberately chose 2× can set it back in one click.
      if (parsed.takeProfitMultiple === 2) parsed.takeProfitMultiple = 1;
      return parsed;
    }
  } catch { /* ignore */ }
  return DEFAULT_CONFIG;
}

let logSeq = 1;

export default function App() {
  const [config, setConfigState] = useState<TradingConfig>(loadConfig);
  const [status, setStatus] = useState<string>('disconnected');
  const [balance, setBalance] = useState<number | null>(null);
  const [currency, setCurrency] = useState('USD');
  const [ticks, setTicks] = useState<Tick[]>([]);
  const [symbols, setSymbols] = useState<SymbolInfo[]>(FALLBACK_SYMBOLS);
  const [growthRates, setGrowthRates] = useState<GrowthOption[]>(DEMO_GROWTH_RATES);
  const [growthSource, setGrowthSource] = useState('demo (connect live to load from Deriv)');
  const [snapshot, setSnapshot] = useState<EngineSnapshot | null>(null);
  const [logs, setLogs] = useState<LogEntry[]>([]);
  const [connOpen, setConnOpen] = useState(false);
  const [account, setAccount] = useState<string | null>(null);

  // Calculator state — always synced to the trading config so the table
  // shows exactly what the engine will do. Users can still tweak the
  // calculator freely to explore scenarios; the next config change re-syncs it.
  const [calcPrincipal, setCalcPrincipal] = useState(config.principal);
  const [calcRate, setCalcRate] = useState(config.growthRate);
  const [calcEntries, setCalcEntries] = useState(config.totalEntries);

  useEffect(() => {
    setCalcPrincipal(config.principal);
    setCalcRate(config.growthRate);
    setCalcEntries(config.totalEntries);
  }, [config.principal, config.growthRate, config.totalEntries]);

  const clientRef = useRef<DerivClient | null>(null);
  const engineRef = useRef<CompoundEngine>(new CompoundEngine(loadConfig()));
  const ticksRef = useRef<Tick[]>([]);
  const configRef = useRef<TradingConfig>(config);
  const tradingRef = useRef(false);
  const sellingRef = useRef(false);
  const stopAfterSellRef = useRef<null | 'stop' | 'emergency'>(null);

  const addLog = useCallback((level: LogEntry['level'], message: string) => {
    setLogs((prev) => [...prev.slice(-199), { id: `log-${logSeq++}`, time: Date.now(), level, message }]);
  }, []);

  const refreshSnapshot = useCallback(() => {
    setSnapshot(engineRef.current.snapshot());
  }, []);

  const setConfig = useCallback((patch: Partial<TradingConfig>) => {
    setConfigState((prev) => {
      const next = { ...prev, ...patch };
      configRef.current = next;
      engineRef.current.updateConfig(next);
      try { localStorage.setItem(CONFIG_KEY, JSON.stringify(next)); } catch { /* ignore */ }
      return next;
    });
    refreshSnapshot();
  }, [refreshSnapshot]);

  /* ---------------- Trade execution ---------------- */

  const settleTrade = useCallback(async (sellPrice: number, profit: number, reason: string) => {
    const engine = engineRef.current;
    const open = engine.openTrade;
    if (!open) return;
    const cfg = configRef.current;
    const record: TradeRecord = {
      id: `trade-${Date.now()}`,
      entryNo: open.entryNo,
      symbol: open.symbol,
      growthRate: open.growthRate,
      stake: open.stake,
      buyPrice: open.buyPrice,
      sellPrice,
      profit,
      status: profit > 0 ? 'won' : profit < 0 ? 'lost' : 'sold',
      openedAt: open.openedAt,
      closedAt: Date.now(),
      reason,
      balanceAfter: 0,
      compoundingBalanceAfter: 0,
    };
    const result = engine.onTradeSettled(record);
    record.compoundingBalanceAfter = engine.compoundingBalance;
    record.balanceAfter = engine.compoundingBalance;
    addLog(profit > 0 ? 'success' : 'warn',
      `Settled entry ${open.entryNo}: P/L ${profit >= 0 ? '+' : ''}${fmtMoney(profit)} (${reason}). Compounding balance ${fmtMoney(engine.compoundingBalance)}.`);
    if (result.reason) addLog('info', result.reason);
    if (stopAfterSellRef.current) {
      const mode = stopAfterSellRef.current;
      stopAfterSellRef.current = null;
      if (mode === 'emergency') engine.emergencyStop('Emergency stop: open contract sold and engine halted.');
      else engine.stop('Stopped by user after closing the open contract.');
      addLog('warn', engine.finishReason ?? 'Engine stopped.');
    }
    refreshSnapshot();
  }, [addLog, refreshSnapshot]);

  const sellOpenTrade = useCallback(async (reason: string) => {
    const client = clientRef.current;
    const engine = engineRef.current;
    const open = engine.openTrade;
    if (!client || !open || sellingRef.current) return;
    sellingRef.current = true;
    try {
      const { sellPrice, profit } = await client.sellContract(open.contractId);
      await settleTrade(sellPrice, profit, reason);
    } catch (e) {
      addLog('error', `Sell failed: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      sellingRef.current = false;
    }
  }, [addLog, settleTrade]);

  const checkSellTriggers = useCallback((profit: number, ticksHeld: number) => {
    const engine = engineRef.current;
    const open = engine.openTrade;
    if (!open) return;
    const cfg = configRef.current;
    const takeProfit = open.stake * open.growthRate * cfg.takeProfitMultiple;
    if (profit >= takeProfit) {
      addLog('trade', `Per-trade take-profit hit (${fmtMoney(profit)} ≥ ${fmtMoney(takeProfit)}). Selling…`);
      void sellOpenTrade('take-profit');
    } else if (cfg.maxHoldTicks > 0 && ticksHeld >= cfg.maxHoldTicks) {
      addLog('trade', `Max hold reached (${ticksHeld} ticks). Selling…`);
      void sellOpenTrade('max-hold');
    }
  }, [addLog, sellOpenTrade]);

  const executeTrade = useCallback(async () => {
    const client = clientRef.current;
    const engine = engineRef.current;
    const cfg = configRef.current;
    if (!client || tradingRef.current || !engine.isActive) return;
    tradingRef.current = true;
    engine.beginTradeAttempt();
    refreshSnapshot();
    const stake = engine.currentStake;
    const entryNo = engine.successfulEntries + 1;
    try {
      addLog('trade', `Trigger met — requesting ${cfg.symbol} ACCU proposal: stake ${fmtMoney(stake)} @ ${fmtPct(cfg.growthRate)} growth (entry ${entryNo}).`);
      const proposal = await client.requestProposal(stake, cfg.growthRate, cfg.symbol);
      const purchase = await client.purchase(proposal.proposalId, proposal.askPrice);
      const open: OpenTrade = {
        contractId: purchase.contractId,
        proposalId: proposal.proposalId,
        symbol: cfg.symbol,
        growthRate: cfg.growthRate,
        stake,
        buyPrice: purchase.buyPrice,
        currentValue: purchase.buyPrice,
        sellPrice: purchase.buyPrice,
        profit: 0,
        openedAt: Date.now(),
        ticksHeld: 0,
        entryNo,
      };
      engine.onTradeOpened(open);
      refreshSnapshot();
      if (client.isDemo) {
        client.startDemoContractSim(cfg.growthRate, (value, profit, ticksHeld) => {
          const o = engineRef.current.openTrade;
          if (!o) return;
          o.currentValue = value;
          o.sellPrice = value;
          o.profit = profit;
          o.ticksHeld = ticksHeld;
          refreshSnapshot();
          checkSellTriggers(profit, ticksHeld);
        });
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      addLog('error', `Trade rejected: ${msg}. Entry not advanced; balance unchanged.`);
      engine.onTradeRejected(msg);
      refreshSnapshot();
    } finally {
      tradingRef.current = false;
    }
  }, [addLog, checkSellTriggers, refreshSnapshot]);

  /* ---------------- Deriv client wiring ---------------- */

  useEffect(() => {
    const client = new DerivClient({
      onStatus: (s) => {
        setStatus(s);
        if (s === 'authorized' || s === 'demo') setAccount(client.account ?? (s === 'demo' ? 'Demo account' : null));
      },
      onTick: (tick) => {
        ticksRef.current = [...ticksRef.current.slice(-499), tick];
        setTicks(ticksRef.current);
        const engine = engineRef.current;
        if (engine.openTrade) {
          engine.openTrade.ticksHeld++;
          // Live: ticksHeld drives max-hold exit; profit comes from open-contract stream.
          const cfg = configRef.current;
          if (cfg.maxHoldTicks > 0 && engine.openTrade.ticksHeld >= cfg.maxHoldTicks && client.isLive) {
            addLog('trade', `Max hold reached (${engine.openTrade.ticksHeld} ticks). Selling…`);
            void sellOpenTrade('max-hold');
          }
        }
        if (engine.onTick(ticksRef.current)) {
          void executeTrade();
        }
      },
      onHistory: (hist) => {
        ticksRef.current = hist.slice(-500);
        setTicks(ticksRef.current);
      },
      onBalance: (b, c) => { setBalance(b); setCurrency(c); },
      onOpenContract: (data) => {
        const engine = engineRef.current;
        const open = engine.openTrade;
        if (!open) return;
        const cid = String(data.contract_id ?? '');
        if (cid && cid !== open.contractId) return;
        const sellPrice = Number(data.sell_price ?? data.current_value ?? open.sellPrice);
        const profit = Number(data.profit ?? (sellPrice - open.buyPrice));
        open.currentValue = Number(data.current_value ?? sellPrice);
        open.sellPrice = sellPrice;
        open.profit = profit;
        const ocStatus = String(data.status ?? '');
        if (ocStatus === 'sold' || ocStatus === 'expired') {
          addLog('trade', `Contract ${open.contractId} settled by Deriv (${ocStatus}).`);
          void settleTrade(sellPrice, profit, `Deriv settlement (${ocStatus})`);
          return;
        }
        refreshSnapshot();
        checkSellTriggers(profit, open.ticksHeld);
      },
      onLog: (level, message) => addLog(level, message),
    });
    clientRef.current = client;
    refreshSnapshot();
    return () => client.disconnect(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /* ---------------- Connection actions ---------------- */

  const refreshGrowth = useCallback(async (symbol: string) => {
    const client = clientRef.current;
    if (!client) return;
    const rates = await client.getGrowthRates(symbol);
    setGrowthRates(rates);
    const src = rates[0]?.source;
    setGrowthSource(src === 'live-api' ? 'live Deriv API' : src === 'demo' ? 'demo' : 'labelled fallback (API unavailable)');
    // Keep selection valid
    if (!rates.some((r) => r.rate === configRef.current.growthRate)) {
      setConfig({ growthRate: rates[0]?.rate ?? 0.05 });
    }
  }, [setConfig]);

  const handleConnectLive = useCallback(async (appId: string, token: string) => {
    const client = clientRef.current;
    if (!client) return;
    try { localStorage.setItem(APPID_KEY, appId); } catch { /* ignore */ }
    try { localStorage.setItem(TOKEN_KEY, token); } catch { /* ignore */ }
    await client.connectLive(appId, token || undefined);
    const syms = await client.getActiveSymbols();
    setSymbols(syms);
    await client.setSymbol(configRef.current.symbol);
    await refreshGrowth(configRef.current.symbol);
    const stmt = await client.getStatement(20);
    if (stmt.length > 0) addLog('info', `Loaded ${stmt.length} recent account transaction(s) from Deriv statement.`);
  }, [addLog, refreshGrowth]);

  const handleConnectDemo = useCallback(async () => {
    const client = clientRef.current;
    if (!client) return;
    client.connectDemo();
    setSymbols(FALLBACK_SYMBOLS);
    setGrowthRates(DEMO_GROWTH_RATES);
    setGrowthSource('demo simulator');
    await client.setSymbol(configRef.current.symbol);
  }, []);

  const handleDisconnect = useCallback(() => {
    const engine = engineRef.current;
    if (engine.isActive || engine.status === 'paused') {
      engine.stop('Disconnected by user.');
      refreshSnapshot();
    }
    clientRef.current?.disconnect();
    setAccount(null);
    setBalance(null);
  }, [refreshSnapshot]);

  // Symbol change → resubscribe + reload growth rates
  useEffect(() => {
    const client = clientRef.current;
    if (!client || !client.connected) return;
    void (async () => {
      await client.setSymbol(config.symbol);
      await refreshGrowth(config.symbol);
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [config.symbol]);

  /* ---------------- Engine controls ---------------- */

  const canTrade = status === 'authorized' || status === 'demo';
  const engineRunning = snapshot?.status === 'monitoring' || snapshot?.status === 'waiting_signal' || snapshot?.status === 'in_position';
  const configLocked = !!engineRunning || snapshot?.status === 'paused';

  const handleActivate = useCallback(() => {
    if (!canTrade) {
      addLog('error', 'Cannot activate: connect first (live with a valid token, or demo simulator).');
      setConnOpen(true);
      return;
    }
    const engine = engineRef.current;
    engine.updateConfig(configRef.current);
    const res = engine.start();
    if (!res.ok) { addLog('warn', res.reason ?? 'Could not start engine.'); return; }
    addLog('success', `Engine activated: ${configRef.current.symbol} ACCU @ ${fmtPct(configRef.current.growthRate)}, principal ${fmtMoney(configRef.current.principal)}, target ${fmtMoney(profitTargetAmount(configRef.current.principal, configRef.current.targetProfitPct))}, ${configRef.current.totalEntries} successful entries.`);
    refreshSnapshot();
    // Immediate check in case the condition is already met
    if (engine.onTick(ticksRef.current)) void executeTrade();
  }, [addLog, canTrade, executeTrade, refreshSnapshot]);

  const handlePause = useCallback(() => {
    const res = engineRef.current.pause();
    addLog(res.ok ? 'warn' : 'error', res.ok ? 'Engine paused. Open contract (if any) continues to be monitored; no new trades will open.' : (res.reason ?? 'Pause failed.'));
    refreshSnapshot();
  }, [addLog, refreshSnapshot]);

  const handleResume = useCallback(() => {
    const res = engineRef.current.resume();
    addLog(res.ok ? 'success' : 'error', res.ok ? 'Engine resumed.' : (res.reason ?? 'Resume failed.'));
    refreshSnapshot();
  }, [addLog, refreshSnapshot]);

  const handleStop = useCallback(() => {
    const engine = engineRef.current;
    if (engine.openTrade) {
      stopAfterSellRef.current = 'stop';
      addLog('warn', 'Stop requested — closing open contract first…');
      void sellOpenTrade('user-stop');
    } else {
      engine.stop();
      addLog('warn', engine.finishReason ?? 'Engine stopped.');
      refreshSnapshot();
    }
  }, [addLog, refreshSnapshot, sellOpenTrade]);

  const handleEmergency = useCallback(() => {
    const engine = engineRef.current;
    if (engine.openTrade) {
      stopAfterSellRef.current = 'emergency';
      addLog('error', 'EMERGENCY STOP — selling open contract immediately…');
      void sellOpenTrade('emergency-stop');
    } else {
      engine.emergencyStop();
      addLog('error', engine.finishReason ?? 'Emergency stop activated.');
      refreshSnapshot();
    }
  }, [addLog, refreshSnapshot, sellOpenTrade]);

  const handleReset = useCallback(() => {
    engineRef.current.reset();
    refreshSnapshot();
    addLog('info', 'Session reset. Configure parameters and activate again.');
  }, [addLog, refreshSnapshot]);

  /* ---------------- Derived data ---------------- */

  const stats = useMemo(() => analyseTicks(ticks), [ticks]);
  const condition = useMemo(() => evaluateCondition(ticks, config), [ticks, config]);
  const snap = snapshot ?? engineRef.current.snapshot();
  const expected = expectedFinal(config.principal, config.growthRate, config.totalEntries);
  const target = profitTargetAmount(config.principal, config.targetProfitPct);
  const progressPct = Math.min(100, (snap.successfulEntries / Math.max(1, config.totalEntries)) * 100);
  const remaining = Math.max(0, config.totalEntries - snap.successfulEntries);
  const lastTick = ticks[ticks.length - 1];
  const prevTick = ticks[ticks.length - 2];
  const tickDir = lastTick && prevTick ? (lastTick.quote > prevTick.quote ? 'up' : lastTick.quote < prevTick.quote ? 'down' : 'flat') : 'flat';

  const statusLabel: Record<string, string> = {
    disconnected: 'Disconnected', connecting: 'Connecting…', connected: 'Connected (no token)',
    authorized: 'Live — authorized', demo: 'Demo simulator', error: 'Error',
  };
  const engineLabel: Record<string, string> = {
    idle: 'Idle', monitoring: 'Monitoring', waiting_signal: 'Waiting for signal',
    in_position: 'In position', paused: 'Paused', stopped: 'Stopped',
    emergency: 'Emergency stop', completed: 'Completed', target_hit: 'Target hit',
  };

  return (
    <div className="app">
      {/* Header */}
      <header className="topbar">
        <div className="brand">
          <div className="brand-icon"><TrendingUp size={24} /></div>
          <div>
            <h1>Deriv Compound Trader</h1>
            <p>Automated Accumulator compounding engine · live Deriv WebSocket API</p>
          </div>
        </div>
        <div className="top-actions">
          <span className={`pill ${status === 'authorized' ? 'live' : status === 'demo' ? 'demo' : 'off'}`}>
            <span className="dot" /> {statusLabel[status] ?? status}
          </span>
          <span className="pill balance-chip"><Wallet size={14} /> {balance !== null ? fmtMoney(balance, currency) : '—'}</span>
          <span className="pill">{engineLabel[snap.status] ?? snap.status}</span>
          {status === 'disconnected' ? (
            <button className="btn btn-primary" onClick={() => setConnOpen(true)}><Plug size={15} /> Connect Deriv</button>
          ) : (
            <button className="btn" onClick={handleDisconnect}><Unplug size={15} /> Disconnect</button>
          )}
        </div>
      </header>

      {status === 'connected' && (
        <div className="banner warn">Connected without a token — live ticks work, but trading needs authorization. Open <strong>Connect Deriv</strong> and add your API token, or use the demo simulator.</div>
      )}
      {snap.finishReason && (snap.status === 'completed' || snap.status === 'target_hit' || snap.status === 'stopped' || snap.status === 'emergency') && (
        <div className={`banner ${snap.status === 'completed' || snap.status === 'target_hit' ? 'success' : 'warn'}`}>
          <strong>{engineLabel[snap.status]}:</strong> {snap.finishReason}{' '}
          <button className="btn btn-sm" onClick={handleReset} style={{ marginLeft: 8 }}>Reset session</button>
        </div>
      )}

      <div className="grid">
        {/* Column 1 — Account + Market */}
        <div className="col">
          <section className="card" aria-label="Account overview">
            <h2><Wallet size={17} /> Account Overview</h2>
            <dl className="kv">
              <dt>Connected account</dt><dd>{account ?? (status === 'demo' ? 'Demo account' : '—')}</dd>
              <dt>Account balance</dt><dd>{balance !== null ? fmtMoney(balance, currency) : '—'}</dd>
              <dt>Trading status</dt><dd>{engineLabel[snap.status] ?? snap.status}</dd>
              <dt>Symbol</dt><dd>{config.symbol}</dd>
              <dt>Contract</dt><dd>Accumulator (ACCU) @ {fmtPct(config.growthRate)}</dd>
              <dt>Total accumulated P/L</dt>
              <dd className={snap.totalProfit >= 0 ? 'pos' : 'neg'}>{snap.totalProfit >= 0 ? '+' : ''}{fmtMoney(snap.totalProfit, currency)}</dd>
              <dt>Trades (W / L)</dt><dd>{snap.wins} / {snap.losses}</dd>
            </dl>
          </section>

          <section className="card" aria-label="Live market monitoring">
            <div className="spread">
              <h2 style={{ margin: 0 }}><Activity size={17} /> Live Market — {config.symbol}</h2>
              <span className="muted small">{ticks.length} ticks buffered</span>
            </div>
            <TickChart ticks={ticks} threshold={config.threshold} condition={config.tickCondition} />
            <div className="stat-grid" style={{ marginTop: 10 }}>
              <div className="stat"><div className="k">Last tick</div><div className="v">{stats.last !== null ? stats.last.toFixed(2) : '—'}</div></div>
              <div className="stat"><div className="k">Change</div>
                <div className={`v ${stats.change !== null && stats.change >= 0 ? 'pos' : 'neg'}`}>
                  {stats.change !== null ? `${stats.change >= 0 ? '+' : ''}${stats.change.toFixed(2)}` : '—'}
                </div></div>
              <div className="stat"><div className="k">Min / Max</div><div className="v" style={{ fontSize: 13 }}>{stats.min !== null ? `${stats.min.toFixed(2)} / ${stats.max!.toFixed(2)}` : '—'}</div></div>
              <div className="stat"><div className="k">Trend (buffer)</div><div className="v" style={{ fontSize: 13 }}>{stats.trend} · ↑{stats.rising} ↓{stats.falling}</div></div>
              <div className="stat"><div className="k">Even / Odd digits</div><div className="v" style={{ fontSize: 13 }}>{stats.even} / {stats.odd}</div></div>
              <div className="stat"><div className="k">Average</div><div className="v" style={{ fontSize: 13 }}>{stats.avg !== null ? stats.avg.toFixed(2) : '—'}</div></div>
            </div>

            <h3>Qualifying tick condition (live)</h3>
            <p className="muted" style={{ margin: '0 0 6px' }}>
              Trigger: <strong>{condition.description}</strong> —{' '}
              <span className={condition.met ? 'pos' : 'warn-t'}><strong>{condition.met ? 'MET ✓' : `waiting (${condition.satisfied}/${condition.total})`}</strong></span>
            </p>
            <div className="cond-window" aria-label="Condition window">
              {condition.window.length === 0 ? (
                <span className="muted small">Waiting for ticks…</span>
              ) : (
                condition.window.map((q, i) => (
                  <span key={i} className={`cond-chip ${condition.perTick[i] ? 'pass' : 'fail'}`}>
                    {q.toFixed(2)}<br /><span style={{ fontSize: 10 }}>{condition.perTick[i] ? '✓' : '✗'}</span>
                  </span>
                ))
              )}
            </div>
            {(config.tickCondition === 'below' || config.tickCondition === 'above') && (
              <div className="row">
                <button className="btn btn-sm" disabled={!lastTick}
                  onClick={() => lastTick && setConfig({ threshold: Math.round(lastTick.quote * 100) / 100 })}>
                  <Crosshair size={13} /> Set threshold to current price ({lastTick ? lastTick.quote.toFixed(2) : '—'})
                </button>
                <span className="muted small">Last tick dir: {tickDir}</span>
              </div>
            )}

            <h3>Recent ticks</h3>
            <div className="tick-list" aria-label="Recent tick feed">
              {ticks.slice(-12).reverse().map((t, i) => {
                const prev = ticks[ticks.length - 2 - i];
                const dir = prev ? (t.quote > prev.quote ? 'up' : t.quote < prev.quote ? 'down' : 'flat') : 'flat';
                return (
                  <div key={`${t.epoch}-${i}`} className={`tick-row ${dir}`}>
                    <span className="muted">{new Date(t.epoch * 1000).toLocaleTimeString('en-GB', { hour12: false })}</span>
                    <span>{t.quote.toFixed(2)}</span>
                    <span className={dir === 'up' ? 'pos' : dir === 'down' ? 'neg' : 'muted'}>{dir === 'up' ? '▲' : dir === 'down' ? '▼' : '—'}</span>
                  </div>
                );
              })}
              {ticks.length === 0 && <p className="muted">Connect to Deriv to stream live ticks.</p>}
            </div>
          </section>
        </div>

        {/* Column 2 — Config + Progress + Controls */}
        <div className="col">
          <ConfigPanel
            config={config}
            setConfig={setConfig}
            symbols={symbols}
            growthRates={growthRates}
            growthSource={growthSource}
            onRefreshGrowth={() => void refreshGrowth(config.symbol)}
            disabled={configLocked}
          />

          <section className="card" aria-label="Compounding progress">
            <h2><Gauge size={17} /> Compounding Progress</h2>
            <div className="progress" role="progressbar" aria-valuenow={Math.round(progressPct)} aria-valuemin={0} aria-valuemax={100}>
              <div style={{ width: `${progressPct}%` }} />
            </div>
            <p className="muted small" style={{ margin: '6px 0 10px' }}>
              {snap.successfulEntries} of {config.totalEntries} successful entries · {progressPct.toFixed(0)}%
            </p>
            <div className="stat-grid">
              <div className="stat"><div className="k">Current entry</div><div className="v">{Math.min(snap.successfulEntries + 1, config.totalEntries)} / {config.totalEntries}</div></div>
              <div className="stat"><div className="k">Current stake</div><div className="v">{fmtMoney(snap.currentStake)}</div></div>
              <div className="stat"><div className="k">Last realised P/L</div>
                <div className={`v ${snap.lastProfit !== null && snap.lastProfit >= 0 ? 'pos' : 'neg'}`}>
                  {snap.lastProfit !== null ? `${snap.lastProfit >= 0 ? '+' : ''}${fmtMoney(snap.lastProfit)}` : '—'}
                </div></div>
              <div className="stat"><div className="k">Accumulated balance</div><div className="v">{fmtMoney(snap.compoundingBalance)}</div></div>
              <div className="stat"><div className="k">Expected final (ideal)</div><div className="v">{fmtMoney(expected)}</div></div>
              <div className="stat"><div className="k">Remaining entries</div><div className="v">{remaining}</div></div>
              <div className="stat"><div className="k">Profit target</div><div className="v" style={{ fontSize: 14 }}>{fmtMoney(target)}</div></div>
              <div className="stat"><div className="k">Consecutive losses</div><div className="v">{snap.consecutiveLosses} / {config.maxConsecutiveLosses}</div></div>
            </div>
            {snap.openTrade && (
              <div className="banner info" style={{ marginTop: 10 }}>
                <strong>In position:</strong> {snap.openTrade.contractId} · stake {fmtMoney(snap.openTrade.stake)} · value {fmtMoney(snap.openTrade.currentValue)} · P/L{' '}
                <span className={snap.openTrade.profit >= 0 ? 'pos' : 'neg'}>{snap.openTrade.profit >= 0 ? '+' : ''}{fmtMoney(snap.openTrade.profit)}</span> · held {snap.openTrade.ticksHeld} ticks
              </div>
            )}
          </section>

          <section className="card" aria-label="Trading controls">
            <h2><ListOrdered size={17} /> Trading Controls</h2>
            <div className="controls">
              <button className="btn btn-green wide" onClick={handleActivate} disabled={engineRunning}>
                <Play size={15} /> Activate automatic trading
              </button>
              <button className="btn btn-amber" onClick={handlePause} disabled={!engineRunning}>
                <Pause size={15} /> Pause
              </button>
              <button className="btn btn-primary" onClick={handleResume} disabled={snap.status !== 'paused'}>
                <Play size={15} /> Resume
              </button>
              <button className="btn" onClick={handleStop} disabled={!engineRunning && snap.status !== 'paused'}>
                <Square size={15} /> Stop
              </button>
              <button className="btn btn-red" onClick={handleEmergency} disabled={!engineRunning && snap.status !== 'paused' && !snap.openTrade}>
                <OctagonX size={15} /> Emergency stop
              </button>
            </div>
            <p className="hint" style={{ marginTop: 8 }}>
              <AlertTriangle size={12} style={{ verticalAlign: -2 }} /> Emergency stop sells any open contract immediately and halts the engine. Configuration is locked while the engine is running or paused.
            </p>
          </section>

          <section className="card" aria-label="Compounding rules">
            <h2><Info size={17} /> Compounding rules (applied by the engine)</h2>
            <ul className="rules" style={{ margin: 0, paddingLeft: 18 }}>
              <li><strong>Only wins advance the sequence.</strong> A successful entry (realised P/L &gt; 0) increments the entry counter.</li>
              <li><strong>Losses reduce the balance.</strong> Next stake = compounding balance after the realised result, clamped to min/max stake. Losses never advance entries.</li>
              <li><strong>Rejected/errored purchases</strong> do not change the balance or entry counter.</li>
              <li><strong>Next stake uses settled results only</strong> — never assumed or projected profit.</li>
              <li><strong>Profit target:</strong> engine stops when the compounding balance reaches principal × (1 + target% / 100).</li>
              <li><strong>Safety pause:</strong> engine pauses after the configured number of consecutive losses.</li>
            </ul>
          </section>
        </div>

        {/* Column 3 — Calculator + History + Log */}
        <div className="col">
          <Calculator
            principal={calcPrincipal} setPrincipal={setCalcPrincipal}
            rate={calcRate} setRate={setCalcRate}
            entries={calcEntries} setEntries={setCalcEntries}
          />
          <HistoryTable history={engineRef.current.history} openTrade={snap.openTrade} />
          <LogPanel logs={logs} onClear={() => setLogs([])} />
        </div>
      </div>

      <footer className="footer">
        <p>
          Trading involves substantial risk of loss. This tool executes real Deriv Accumulator contracts when connected live with a trading token.
          Always test in demo mode first. Deriv is not responsible for third-party tools — use at your own risk.
        </p>
        <p>Data: Deriv official WebSocket API (ticks, history, contracts_for, proposal, buy, sell, balance). Demo mode uses clearly-labelled simulated data.</p>
      </footer>

      <ConnectionPanel
        open={connOpen}
        onClose={() => setConnOpen(false)}
        onConnectLive={(appId, token) => void handleConnectLive(appId, token)}
        onConnectDemo={() => void handleConnectDemo()}
        initialAppId={localStorage.getItem(APPID_KEY) ?? '1089'}
        initialToken={localStorage.getItem(TOKEN_KEY) ?? ''}
      />
    </div>
  );
}
