import { emaSeries, type Analysis, type Tick } from "@/lib/analysis";

function money(value: number): string {
  if (!Number.isFinite(value)) return "—";
  if (Math.abs(value) >= 1000) return value.toLocaleString("en-US", { maximumFractionDigits: 2 });
  return value.toLocaleString("en-US", { maximumFractionDigits: value < 10 ? 4 : 2 });
}

export function PriceChart({
  ticks,
  analysis,
  height = 260,
}: {
  ticks: Tick[];
  analysis?: Analysis | null;
  height?: number;
}) {
  const data = ticks.slice(-160);
  if (data.length < 2) {
    return (
      <div className="grid h-[260px] place-items-center rounded-xl border border-white/8 bg-black/30 text-xs text-slate-500">
        Waiting for the tick stream…
      </div>
    );
  }
  const quotes = data.map((tick) => tick.quote);
  const fast = emaSeries(quotes, 9);
  const slow = emaSeries(quotes, 21);
  const min = Math.min(...quotes, ...slow);
  const max = Math.max(...quotes, ...slow);
  const padding = (max - min) * 0.16 || 0.01;
  const lo = min - padding;
  const hi = max + padding;
  const w = 800;
  const h = 280;
  const x = (i: number) => (i / (data.length - 1)) * w;
  const y = (v: number) => h - ((v - lo) / (hi - lo)) * h;

  const line = (series: number[]) => series.map((v, i) => `${i === 0 ? "M" : "L"}${x(i).toFixed(2)},${y(v).toFixed(2)}`).join(" ");
  const pricePath = line(quotes);
  const areaPath = `${pricePath} L${w},${h} L0,${h} Z`;
  const last = quotes[quotes.length - 1];
  const first = quotes[0];
  const up = last >= first;
  const color = up ? "#34d399" : "#fb7185";
  const side = analysis?.actionSide ?? (up ? "RISE" : "FALL");
  const gradientId = `area-${side.toLowerCase()}-${data.length}`;

  return (
    <div className="relative w-full" style={{ height }}>
      <svg viewBox={`0 0 ${w} ${h}`} preserveAspectRatio="none" className="h-full w-full overflow-visible" role="img" aria-label="Live tick chart">
        <defs>
          <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor={color} stopOpacity="0.32" />
            <stop offset="65%" stopColor={color} stopOpacity="0.07" />
            <stop offset="100%" stopColor={color} stopOpacity="0" />
          </linearGradient>
        </defs>
        {[0.15, 0.4, 0.65, 0.9].map((p) => (
          <line key={p} x1="0" x2={w} y1={h * p} y2={h * p} stroke="rgba(255,255,255,0.055)" strokeDasharray="3 6" />
        ))}
        <path d={areaPath} fill={`url(#${gradientId})`} />
        <path d={line(slow)} fill="none" stroke="rgba(110,168,254,0.55)" strokeWidth="1.4" />
        <path d={line(fast)} fill="none" stroke="rgba(201,247,92,0.7)" strokeWidth="1.4" />
        <path d={pricePath} fill="none" stroke={color} strokeWidth="2.1" strokeLinejoin="round" />
        <line x1="0" x2={w} y1={y(last)} y2={y(last)} stroke={color} strokeOpacity="0.35" strokeDasharray="4 5" />
        <circle cx={w} cy={y(last)} r="3.4" fill={color} />
        <circle cx={w} cy={y(last)} r="8" fill={color} fillOpacity="0.18" />
      </svg>
      <div className="pointer-events-none absolute right-2 top-1 rounded-md border border-white/10 bg-black/60 px-1.5 py-0.5 font-mono text-[10px] text-slate-300">
        {money(max)}
      </div>
      <div className="pointer-events-none absolute right-2 bottom-7 rounded-md border border-white/10 bg-black/60 px-1.5 py-0.5 font-mono text-[10px] text-slate-300">
        {money(min)}
      </div>
      <div className="pointer-events-none absolute left-2 top-1 flex items-center gap-3 text-[10px] text-slate-500">
        <span className="flex items-center gap-1"><span className="h-1.5 w-3 rounded-full bg-lime/70" /> EMA 9</span>
        <span className="flex items-center gap-1"><span className="h-1.5 w-3 rounded-full bg-sky-glow/60" /> EMA 21</span>
      </div>
    </div>
  );
}

export function Gauge({ value, size = 132, label = "Confluence" }: { value: number; size?: number; label?: string }) {
  const radius = 52;
  const circumference = 2 * Math.PI * radius;
  const clamped = Math.max(0, Math.min(100, value));
  const dash = (clamped / 100) * circumference * 0.75;
  const tone = clamped >= 78 ? "#c9f75c" : clamped >= 65 ? "#63f2c6" : clamped >= 50 ? "#fbbf24" : "#fb7185";
  return (
    <div className="relative grid place-items-center" style={{ width: size, height: size }}>
      <svg viewBox="0 0 132 132" className="h-full w-full -rotate-[135deg]">
        <circle cx="66" cy="66" r={radius} fill="none" stroke="rgba(255,255,255,0.08)" strokeWidth="9" strokeDasharray={`${circumference * 0.75} ${circumference}`} strokeLinecap="round" />
        <circle
          cx="66"
          cy="66"
          r={radius}
          fill="none"
          stroke={tone}
          strokeWidth="9"
          strokeDasharray={`${dash} ${circumference}`}
          strokeLinecap="round"
          style={{ filter: `drop-shadow(0 0 8px ${tone}55)`, transition: "stroke-dasharray 600ms ease" }}
        />
      </svg>
      <div className="absolute inset-0 grid place-content-center text-center">
        <span className="mono text-[26px] font-semibold leading-none text-white">{Math.round(clamped)}</span>
        <span className="mt-1 text-[9px] uppercase tracking-[0.14em] text-slate-500">{label}</span>
        <span className="text-[9px] text-slate-600">/ 100</span>
      </div>
    </div>
  );
}

export function EquityCurve({ data }: { data: { label: string; value: number }[] }) {
  if (data.length < 2) {
    return (
      <div className="grid h-[150px] place-items-center rounded-xl border border-dashed border-white/10 text-[11px] text-slate-500">
        Equity curve builds as trades settle
      </div>
    );
  }
  const values = data.map((point) => point.value);
  const min = Math.min(...values, 0);
  const max = Math.max(...values, 0);
  const span = max - min || 1;
  const w = 620;
  const h = 160;
  const x = (i: number) => (i / (values.length - 1)) * w;
  const y = (v: number) => h - ((v - min) / span) * (h - 20) - 10;
  const path = values.map((v, i) => `${i === 0 ? "M" : "L"}${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(" ");
  const positive = values[values.length - 1] >= 0;
  const color = positive ? "#34d399" : "#fb7185";
  return (
    <div className="relative h-[150px] w-full">
      <svg viewBox={`0 0 ${w} ${h}`} preserveAspectRatio="none" className="h-full w-full">
        <defs>
          <linearGradient id="equity-fill" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor={color} stopOpacity="0.28" />
            <stop offset="100%" stopColor={color} stopOpacity="0" />
          </linearGradient>
        </defs>
        <line x1="0" x2={w} y1={y(0)} y2={y(0)} stroke="rgba(255,255,255,0.14)" strokeDasharray="4 5" />
        <path d={`${path} L${w},${h} L0,${h} Z`} fill="url(#equity-fill)" />
        <path d={path} fill="none" stroke={color} strokeWidth="2" />
        <circle cx={x(values.length - 1)} cy={y(values[values.length - 1])} r="3.5" fill={color} />
      </svg>
    </div>
  );
}

export function Sparkline({ values, positive, width = 96, height = 30 }: { values: number[]; positive: boolean; width?: number; height?: number }) {
  if (values.length < 2) return <div style={{ width, height }} />;
  const min = Math.min(...values);
  const max = Math.max(...values);
  const span = max - min || 1;
  const path = values
    .map((v, i) => `${i === 0 ? "M" : "L"}${(i / (values.length - 1)) * width},${height - ((v - min) / span) * (height - 4) - 2}`)
    .join(" ");
  return (
    <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} className="overflow-visible">
      <path d={path} fill="none" stroke={positive ? "#34d399" : "#fb7185"} strokeWidth="1.6" strokeLinejoin="round" />
    </svg>
  );
}

export function Meter({ value, tone = "lime" }: { value: number; tone?: "lime" | "rise" | "fall" | "sky" }) {
  const colors = { lime: "#c9f75c", rise: "#34d399", fall: "#fb7185", sky: "#6ea8fe" };
  return (
    <div className="h-1.5 w-full overflow-hidden rounded-full bg-white/8">
      <div className="h-full rounded-full transition-all duration-500" style={{ width: `${Math.max(2, Math.min(100, value))}%`, background: colors[tone] }} />
    </div>
  );
}

/**
 * Tick chart with the barrier the bot is watching drawn on it.
 *
 * The reason this exists rather than reusing `PriceChart`: a Touch position is
 * not a direction. The reader needs to see how far the barrier is from price in
 * the same picture as price itself, or the whole strategy reads as "pick a
 * number". Two barriers are drawn — the level the engine is currently working
 * with, and the break-even distance that level has to sit inside.
 */
export function BarrierChart({
  ticks,
  barrier,
  breakEvenDistancePct,
  height = 240,
}: {
  ticks: Tick[];
  barrier: number | null;
  breakEvenDistancePct?: number | null;
  height?: number;
}) {
  const data = ticks.slice(-160);
  if (data.length < 2) {
    return (
      <div
        className="grid place-items-center rounded-xl border border-white/8 bg-black/30 text-xs text-slate-500"
        style={{ height }}
      >
        Waiting for the tick stream…
      </div>
    );
  }

  const quotes = data.map((tick) => tick.quote);
  const last = quotes[quotes.length - 1];
  const candidates = [...quotes];
  if (barrier !== null) candidates.push(barrier);
  const min = Math.min(...candidates);
  const max = Math.max(...candidates);
  const padding = (max - min) * 0.18 || Math.abs(last) * 0.0005 || 0.01;
  const lo = min - padding;
  const hi = max + padding;

  const w = 800;
  const h = 280;
  const x = (i: number) => (i / (data.length - 1)) * w;
  const y = (v: number) => h - ((v - lo) / (hi - lo)) * h;

  const path = quotes.map((v, i) => `${i === 0 ? "M" : "L"}${x(i).toFixed(2)},${y(v).toFixed(2)}`).join(" ");
  const area = `${path} L${w},${h} L0,${h} Z`;

  // Break-even distance band, drawn as a shaded zone around spot. Anything the
  // barrier can be inside without clearing break-even is not a trade.
  const bandPx =
    breakEvenDistancePct && breakEvenDistancePct > 0
      ? Math.abs(y(last - (last * breakEvenDistancePct) / 100) - y(last + (last * breakEvenDistancePct) / 100)) / 2
      : 0;

  return (
    <div className="relative w-full" style={{ height }}>
      <svg
        viewBox={`0 0 ${w} ${h}`}
        preserveAspectRatio="none"
        className="h-full w-full overflow-visible"
        role="img"
        aria-label="Tick chart with the watched barrier"
      >
        <defs>
          <linearGradient id="barrier-area" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="#6ea8fe" stopOpacity="0.24" />
            <stop offset="100%" stopColor="#6ea8fe" stopOpacity="0" />
          </linearGradient>
        </defs>
        {bandPx > 1 && (
          <rect
            x="0"
            width={w}
            y={y(last) - bandPx}
            height={bandPx * 2}
            fill="rgba(251,191,36,0.07)"
            stroke="rgba(251,191,36,0.16)"
            strokeDasharray="4 6"
          />
        )}
        <path d={area} fill="url(#barrier-area)" />
        <path d={path} fill="none" stroke="#6ea8fe" strokeWidth="2" strokeLinejoin="round" />
        <line x1="0" x2={w} y1={y(last)} y2={y(last)} stroke="rgba(255,255,255,0.22)" strokeDasharray="3 5" />
        {barrier !== null && (
          <>
            <line x1="0" x2={w} y1={y(barrier)} y2={y(barrier)} stroke="#c9f75c" strokeWidth="1.6" strokeDasharray="7 5" />
            <circle cx={w} cy={y(barrier)} r="3.2" fill="#c9f75c" />
          </>
        )}
        <circle cx={w} cy={y(last)} r="3.4" fill="#6ea8fe" />
      </svg>
      <div className="pointer-events-none absolute right-2 top-1 flex flex-col items-end gap-1 font-mono text-[10px]">
        {barrier !== null && (
          <span className="rounded border border-lime/30 bg-black/70 px-1.5 py-0.5 text-lime">
            barrier {barrier.toFixed(2)}
          </span>
        )}
        <span className="rounded border border-white/10 bg-black/70 px-1.5 py-0.5 text-slate-300">
          spot {money(last)}
        </span>
      </div>
      <div className="pointer-events-none absolute left-2 bottom-1 flex items-center gap-3 text-[10px] text-slate-500">
        <span className="flex items-center gap-1">
          <span className="h-1.5 w-3 rounded-full bg-sky-glow/70" /> ticks
        </span>
        {bandPx > 1 && (
          <span className="flex items-center gap-1">
            <span className="h-1.5 w-3 rounded-full bg-amber-400/60" /> break-even distance
          </span>
        )}
      </div>
    </div>
  );
}
