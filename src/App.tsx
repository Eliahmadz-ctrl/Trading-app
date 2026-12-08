import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Activity, ArrowDownRight, ArrowUpRight, Bell, Check, ChevronDown, CircleHelp, Clock3, Copy, ExternalLink, Info, LockKeyhole, RefreshCw, ShieldCheck, Signal } from 'lucide-react';
import { getSignal, type Direction, type Signal as SignalData } from './strategy';

type Tick = { quote: number; epoch: number };
type ConnectionState = 'connecting' | 'connected' | 'offline' | 'error';
const WS_URL = 'wss://api.derivws.com/trading/v1/options/ws/public';
const SYMBOLS = [
  { code: '1HZ100V', label: 'Volatility 100 (1s)', tag: 'SYNTHETIC' },
  { code: '1HZ50V', label: 'Volatility 50 (1s)', tag: 'SYNTHETIC' },
  { code: 'R_100', label: 'Volatility 100', tag: 'SYNTHETIC' },
  { code: 'R_75', label: 'Volatility 75', tag: 'SYNTHETIC' },
  { code: 'R_50', label: 'Volatility 50', tag: 'SYNTHETIC' },
];
const fmt = (n: number, digits = 2) => n.toLocaleString(undefined, { minimumFractionDigits: digits, maximumFractionDigits: digits });

function MiniChart({ ticks, direction }: { ticks: Tick[]; direction: Direction }) {
  const points = ticks.slice(-80);
  if (points.length < 2) return <div className="chart-empty"><Activity size={19} /> Waiting for live ticks</div>;
  const values = points.map((point) => point.quote);
  const min = Math.min(...values); const max = Math.max(...values); const span = max - min || 1;
  const coords = values.map((value, i) => `${(i / (values.length - 1)) * 100},${95 - ((value - min) / span) * 85}`).join(' ');
  const color = direction === 'RISE' ? '#58d8ae' : direction === 'FALL' ? '#ff7f87' : '#8ea1b7';
  return <svg viewBox="0 0 100 100" preserveAspectRatio="none" className="spark-chart" role="img" aria-label="Recent Deriv tick prices">
    <defs><linearGradient id="area" x1="0" x2="0" y1="0" y2="1"><stop offset="0%" stopColor={color} stopOpacity=".22"/><stop offset="100%" stopColor={color} stopOpacity="0"/></linearGradient></defs>
    <polygon points={`0,100 ${coords} 100,100`} fill="url(#area)" />
    <polyline points={coords} fill="none" stroke={color} strokeWidth="1.35" vectorEffect="non-scaling-stroke" strokeLinejoin="round" strokeLinecap="round" />
    <line x1="0" x2="100" y1="50" y2="50" stroke="#243141" strokeDasharray="2 3" vectorEffect="non-scaling-stroke" />
  </svg>;
}

function App() {
  const [symbol, setSymbol] = useState(SYMBOLS[0].code);
  const [ticks, setTicks] = useState<Tick[]>([]);
  const [status, setStatus] = useState<ConnectionState>('connecting');
  const [lastMessage, setLastMessage] = useState('');
  const [copied, setCopied] = useState(false);
  const [now, setNow] = useState(Date.now());
  const socketRef = useRef<WebSocket | null>(null);
  const symbolInfo = SYMBOLS.find((item) => item.code === symbol)!;
  const latest = ticks.at(-1);
  const signal: SignalData = useMemo(() => getSignal(ticks.map((tick) => tick.quote), latest?.epoch ? latest.epoch * 1000 : Date.now()), [ticks, latest]);
  const stale = !latest || now - latest.epoch * 1000 > 15000;
  const effectiveDirection: Direction = stale ? 'WAIT' : signal.direction;

  const connect = useCallback(() => {
    socketRef.current?.close();
    setStatus('connecting'); setLastMessage('Opening Deriv public market-data stream…'); setTicks([]);
    const socket = new WebSocket(WS_URL);
    socketRef.current = socket;
    socket.onopen = () => {
      setStatus('connected'); setLastMessage('Connected to Deriv public feed');
      socket.send(JSON.stringify({ active_symbols: 'brief', req_id: 1 }));
      socket.send(JSON.stringify({ ticks_history: symbol, count: 240, end: 'latest', style: 'ticks', req_id: 2 }));
      socket.send(JSON.stringify({ ticks: symbol, subscribe: 1, req_id: 3 }));
    };
    socket.onmessage = (event) => {
      try {
        const data = JSON.parse(event.data);
        if (data.error) { setLastMessage(data.error.message || 'Deriv returned an error'); return; }
        if (data.msg_type === 'history' && data.history?.prices && data.history?.times) {
          const history = data.history.prices.map((quote: number, i: number) => ({ quote: Number(quote), epoch: Number(data.history.times[i]) })).filter((tick: Tick) => Number.isFinite(tick.quote) && Number.isFinite(tick.epoch));
          setTicks((old) => {
            const merged = [...history, ...old].sort((a, b) => a.epoch - b.epoch);
            return merged.filter((tick, i) => i === 0 || tick.epoch !== merged[i - 1].epoch).slice(-320);
          });
          setLastMessage(`Loaded ${history.length} historical ticks`);
        }
        if (data.msg_type === 'tick' && data.tick) {
          const next = { quote: Number(data.tick.quote), epoch: Number(data.tick.epoch) };
          setTicks((old) => [...old.filter((tick) => tick.epoch !== next.epoch), next].slice(-320));
          setLastMessage('Live quotes streaming');
        }
      } catch { setLastMessage('Could not read a market-data response'); }
    };
    socket.onerror = () => { setStatus('error'); setLastMessage('Feed connection failed. Check the connection and retry.'); };
    socket.onclose = () => { if (socketRef.current === socket) setStatus('offline'); };
  }, [symbol]);

  useEffect(() => { connect(); return () => socketRef.current?.close(); }, [connect]);
  useEffect(() => { const id = window.setInterval(() => setNow(Date.now()), 1000); return () => window.clearInterval(id); }, []);

  const copySignal = async () => {
    const date = new Date(signal.timestamp).toLocaleString();
    const text = `NORTHSTAR · DERIV RISE/FALL SIGNAL\n${symbolInfo.label} (${symbol})\n${effectiveDirection === 'WAIT' ? 'WAIT — no trade' : effectiveDirection}\nQuote: ${latest ? fmt(latest.quote, 4) : '—'}\nStrategy: EMA 9/21 pullback reclaim + RSI filter\nSignal time: ${date}\nResearch baseline only; not a probability or financial advice.`;
    try { await navigator.clipboard.writeText(text); setCopied(true); window.setTimeout(() => setCopied(false), 1600); } catch { setLastMessage('Clipboard permission was not available'); }
  };

  const freshness = latest ? (stale ? 'STALE' : 'LIVE') : 'WAITING';
  const rsiValue = signal.rsi;
  return <div className="app-shell">
    <header className="topbar">
      <a className="brand" href="#top"><div className="brand-mark"><Signal size={19} strokeWidth={2.4}/></div><span>NORTHSTAR<span className="brand-sub">TRADING DESK</span></span></a>
      <nav className="main-nav"><a className="active" href="#dashboard">Dashboard</a><a href="#signals">Signals</a><a href="#strategy">Strategy lab</a></nav>
      <div className="top-actions"><span className="feed-pill"><i className={status === 'connected' ? 'dot green' : 'dot amber'} />{status === 'connected' ? 'MARKET FEED' : 'FEED '+status.toUpperCase()}</span><button className="icon-button" aria-label="Notifications"><Bell size={17}/><i className="notification-dot"/></button><button className="profile-button"><span className="avatar">N</span><span>Guest workspace</span><ChevronDown size={14}/></button></div>
    </header>

    <main id="dashboard" className="content">
      <div className="page-intro"><div><div className="eyebrow"><span className="eyebrow-line"/>DERIV · SYNTHETIC INDICES</div><h1>Trading desk<span className="title-period">.</span></h1><p className="subtitle">A disciplined signal workspace. Clear setup, clear risk, no guesswork.</p></div><div className="intro-right"><div className="utc-clock"><Clock3 size={14}/><span>{new Date(now).toLocaleTimeString([], {hour:'2-digit', minute:'2-digit', second:'2-digit', hour12:false})} UTC</span></div><button className="button secondary" onClick={connect}><RefreshCw size={15}/>Refresh feed</button></div></div>

      <div className="warning-banner"><Info size={17}/><span><strong>Research mode.</strong> Signals are an unvalidated technical baseline, not a proven edge. No orders are being placed.</span><a href="#strategy">Read methodology <ExternalLink size={13}/></a></div>

      <div className="workspace-grid">
        <section className="panel market-panel">
          <div className="panel-head"><div><div className="panel-kicker"><span className="status-orb"/>MARKET OVERVIEW</div><h2>Price action</h2></div><div className="select-wrap"><select value={symbol} onChange={(event) => setSymbol(event.target.value)} aria-label="Select market">{SYMBOLS.map((item)=><option key={item.code} value={item.code}>{item.label}</option>)}</select><ChevronDown className="select-chevron" size={14}/></div></div>
          <div className="instrument-line"><div><span className="instrument-name">{symbolInfo.label}</span><span className="symbol-code">{symbol}</span></div><span className="market-tag"><span className="dot green"/>24/7 MARKET</span></div>
          <div className="quote-row"><div><span className="quote-label">CURRENT QUOTE</span><div className="quote-number">{latest ? fmt(latest.quote, 4) : '—'}</div></div><div className="quote-meta"><span className={`freshness ${stale ? 'muted' : ''}`}><i className={`dot ${stale ? 'amber' : 'green'}`}/>{freshness}</span><span>{latest ? new Date(latest.epoch * 1000).toLocaleTimeString() : 'Waiting for ticks'}</span></div></div>
          <div className="chart-wrap"><div className="chart-grid"><span>RECENT TICKS</span><span>LIVE STREAM</span></div><MiniChart ticks={ticks} direction={effectiveDirection}/><div className="chart-axis"><span>{ticks.length ? new Date(ticks[Math.max(0, ticks.length - 80)]?.epoch * 1000).toLocaleTimeString([], {hour:'2-digit',minute:'2-digit'}) : '—'}</span><span>{ticks.length ? `${Math.min(ticks.length, 80)} ticks` : 'No data yet'}</span><span>NOW</span></div></div>
          <div className="indicator-strip"><div><span>EMA 9</span><b>{signal.fast === null ? '—' : fmt(signal.fast, 4)}</b></div><div><span>EMA 21</span><b>{signal.slow === null ? '—' : fmt(signal.slow, 4)}</b></div><div><span>RSI 14</span><b>{rsiValue === null ? '—' : fmt(rsiValue, 1)}</b></div><div><span>STREAM</span><b className={status === 'connected' ? 'good-text' : 'warn-text'}>{status.toUpperCase()}</b></div></div>
        </section>

        <section id="signals" className={`panel signal-panel ${effectiveDirection.toLowerCase()}`}>
          <div className="panel-head"><div><div className="panel-kicker"><span className="status-orb"/>LATEST SETUP</div><h2>Signal card</h2></div><button className="icon-button faint" aria-label="About signals" title="Signals are research-only"><CircleHelp size={17}/></button></div>
          <div className="signal-status-line"><span className={`signal-label ${effectiveDirection.toLowerCase()}`}>{effectiveDirection === 'WAIT' ? 'NO TRADE' : `${effectiveDirection} BIAS`}</span><span className="signal-time">{signal.timestamp ? new Date(signal.timestamp).toLocaleTimeString([], {hour:'2-digit', minute:'2-digit', second:'2-digit'}) : '—'}</span></div>
          <div className="signal-direction">{effectiveDirection === 'RISE' ? <ArrowUpRight size={35}/> : effectiveDirection === 'FALL' ? <ArrowDownRight size={35}/> : <span className="wait-dash">—</span>}<div><strong>{effectiveDirection}</strong><small>{effectiveDirection === 'WAIT' ? 'Stay patient · protect capital' : 'Candidate setup · research only'}</small></div></div>
          <p className="signal-reason">{stale ? 'Market data is stale or unavailable. Waiting for a fresh quote.' : signal.reason}</p>
          <div className="signal-details"><div><span>MARKET</span><b>{symbol}</b></div><div><span>QUOTE</span><b>{latest ? fmt(latest.quote, 4) : '—'}</b></div><div><span>FILTERS</span><b>EMA 9/21 · RSI 14</b></div></div>
          <button className="button share-button" onClick={copySignal}>{copied ? <Check size={16}/> : <Copy size={15}/>} {copied ? 'Signal copied' : 'Copy signal card'}</button>
          <div className="not-advice"><ShieldCheck size={14}/>Signals are not trade instructions or a promise of profit.</div>
        </section>
      </div>

      <section className="lower-grid">
        <div id="strategy" className="panel strategy-panel"><div className="panel-head compact"><div><div className="panel-kicker">HOW THIS BASELINE WORKS</div><h2>Strategy lab</h2></div><span className="badge-outline">TEST CANDIDATE</span></div><div className="strategy-steps"><div className="step"><span className="step-no">01</span><div><b>Trend alignment</b><p>EMA 9 above/below EMA 21 sets a directional context.</p></div></div><div className="step"><span className="step-no">02</span><div><b>Pullback reclaim</b><p>Wait for price to reclaim or reject the fast average—not a signal on every tick.</p></div></div><div className="step"><span className="step-no">03</span><div><b>Momentum guardrail</b><p>RSI band filters extreme readings. It is not a win-probability estimate.</p></div></div></div><div className="method-note"><Info size={15}/><p>For Synthetic Indices, Deriv cautions that historical technical patterns (except Range Break) may be coincidental. This strategy has <strong>not</strong> demonstrated positive expectancy and should be evaluated out-of-sample in demo.</p></div></div>
        <div className="panel execution-panel"><div className="panel-head compact"><div><div className="panel-kicker">AUTOMATION</div><h2>Execution controls</h2></div><span className="lock-badge"><LockKeyhole size={12}/>LOCKED</span></div><div className="execution-state"><div className="lock-icon"><LockKeyhole size={19}/></div><div><b>Trading is not connected</b><p>This workspace currently reads public ticks and generates research signals only. It cannot access an account or place an order.</p></div></div><div className="mode-row"><span>Demo account</span><span className="mode-status">SETUP REQUIRED</span></div><div className="mode-row"><span>Live account</span><span className="mode-status disabled">OFF BY DEFAULT</span></div><div className="execution-foot"><ShieldCheck size={15}/><span>Live trading will require OAuth, an always-on worker, explicit arming, and hard risk limits.</span></div></div>
      </section>

      <footer className="footer"><div className="footer-left"><span className="footer-mark">N</span><span>Northstar <span className="footer-muted">· Deriv Rise/Fall research desk</span></span></div><div className="footer-right"><span><i className={`dot ${status === 'connected' ? 'green' : 'amber'}`}/>{lastMessage || 'Initializing market feed'}</span><a href="https://developers.deriv.com/docs/intro/api-overview/" target="_blank" rel="noreferrer">Deriv API docs <ExternalLink size={12}/></a></div></footer>
      <div className="disclaimer">Trading involves risk. A loss can equal the full stake. Past market data does not predict future results. This tool is experimental and does not provide financial advice.</div>
    </main>
  </div>;
}

export default App;
