/**
 * Shared desk widgets.
 *
 * The Touch desk is meant to read like the Rise/Fall terminal, and the honest
 * way to do that is to render the same components — not to copy their markup
 * into a second file where the two can drift. These were private to
 * `bot-console.tsx`; they live here so both screens use one definition.
 */

import { durationLimits } from "@/lib/deriv-proposal";

export function StatCard({
  label,
  value,
  sub,
  tone = "text-white",
  dot = false,
}: {
  label: string;
  value: string;
  sub: string;
  tone?: string;
  dot?: boolean;
}) {
  return (
    <div className="card px-3.5 py-3">
      <p className="label">{label}</p>
      <p className={`mono mt-1 flex items-center gap-1.5 text-[16px] font-semibold leading-tight ${tone}`}>
        {dot && (
          <span
            className={`live-dot h-1.5 w-1.5 rounded-full ${
              tone.includes("fall") ? "bg-fall" : tone.includes("rise") ? "bg-rise" : "bg-slate-500"
            }`}
          />
        )}
        {value}
      </p>
      <p className="mt-0.5 truncate text-[10.5px] text-slate-500">{sub}</p>
    </div>
  );
}

export function MicroStat({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-lg border border-white/7 bg-white/[0.025] px-2.5 py-2">
      <p className="text-[9px] uppercase tracking-[0.1em] text-slate-500">{label}</p>
      <p className="mono mt-0.5 text-[12px] font-semibold text-slate-200">{value}</p>
    </div>
  );
}

export function Rail({
  label,
  value,
  progress,
  tone = "lime",
}: {
  label: string;
  value: string;
  progress: number;
  tone?: "lime" | "fall";
}) {
  const color = tone === "fall" ? "#fb7185" : "#c9f75c";
  return (
    <div>
      <div className="flex items-center justify-between text-[10.5px]">
        <span className="text-slate-500">{label}</span>
        <span className="mono text-slate-300">{value}</span>
      </div>
      <div className="mt-1 h-1.5 w-full overflow-hidden rounded-full bg-white/8">
        <div
          className="h-full rounded-full transition-all duration-500"
          style={{ width: `${Math.max(2, Math.min(100, progress))}%`, background: color }}
        />
      </div>
    </div>
  );
}

/** Deriv's five `duration_unit` values, labelled the way its own form labels them. */
export const DURATION_UNIT_CHOICES: Array<[string, string]> = [
  ["t", "Ticks"],
  ["s", "Seconds"],
  ["m", "Minutes"],
  ["h", "Hours"],
  ["d", "Days"],
];

/**
 * Duration exactly as Deriv's form asks for it: a quantity plus one of the five
 * units its proposal schema accepts.
 *
 * The unit is not cosmetic. "10" is ten ticks on one setting and ten days on
 * another, so both the gateway and `horizonSecondsFor` read the same pair — a
 * field that only ever offered ticks made every other unit unreachable, and the
 * server clamped against a single 1–10 range that only made sense for ticks.
 *
 * Shared because two desks now send `duration` + `duration_unit`: duplicating
 * it here would be the exact drift this file exists to prevent.
 */
export function DurationField({
  duration,
  durationUnit,
  onChange,
  label = "Duration",
}: {
  duration: number;
  durationUnit: string;
  onChange: (patch: { duration?: number; durationUnit?: string }) => void;
  label?: string;
}) {
  const unit = durationUnit || "t";
  const limits = durationLimits(unit);
  return (
    <label>
      <span className="field-label">{label}</span>
      <div className="flex gap-1.5">
        <input
          type="number"
          value={Number.isFinite(duration) ? duration : ""}
          step={1}
          min={limits.min}
          max={limits.max}
          onChange={(event) => {
            const raw = Number(event.target.value);
            if (!Number.isFinite(raw)) return;
            onChange({ duration: Math.max(limits.min, Math.min(limits.max, Math.round(raw))) });
          }}
          className="field mono !py-1.5 !text-[12px] min-w-0 flex-1"
        />
        <select
          value={unit}
          onChange={(event) => {
            const nextUnit = event.target.value;
            const nextLimits = durationLimits(nextUnit);
            // Carry the quantity across and re-clamp it: switching from Days to
            // Ticks must not leave "30" sitting in a field whose maximum is 10.
            const carried = Math.max(nextLimits.min, Math.min(nextLimits.max, Math.round(duration)));
            onChange({ durationUnit: nextUnit, duration: carried });
          }}
          className="field !py-1.5 !text-[12px] flex-1"
        >
          {DURATION_UNIT_CHOICES.map(([code, lab]) => (
            <option key={code} value={code}>
              {lab}
            </option>
          ))}
        </select>
      </div>
    </label>
  );
}

export function ToggleRow({
  label,
  hint,
  checked,
  onChange,
}: {
  label: string;
  hint: string;
  checked: boolean;
  onChange: (next: boolean) => void;
}) {
  return (
    <button
      type="button"
      onClick={() => onChange(!checked)}
      className={`flex items-center justify-between gap-2 rounded-xl border p-3 text-left transition ${
        checked ? "border-lime/35 bg-lime/[0.06]" : "border-white/8 bg-black/25"
      }`}
    >
      <span>
        <span className={`block text-[11.5px] font-semibold ${checked ? "text-lime" : "text-slate-300"}`}>{label}</span>
        <span className="block text-[10px] text-slate-500">{hint}</span>
      </span>
      <span className={`h-3.5 w-6 shrink-0 rounded-full p-0.5 ${checked ? "bg-lime/30" : "bg-white/10"}`}>
        <span
          className={`block h-2.5 w-2.5 rounded-full transition ${checked ? "translate-x-2.5 bg-lime" : "bg-slate-400"}`}
        />
      </span>
    </button>
  );
}
