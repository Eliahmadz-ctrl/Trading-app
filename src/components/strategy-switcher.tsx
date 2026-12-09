"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { STRATEGIES } from "@/lib/strategies";

/**
 * Strategy tabs.
 *
 * Sits at the top of every strategy page so switching is one click from wherever
 * you are, rather than a trip back to a hub. Reads the registry, so a new
 * strategy appears here as soon as it is registered.
 */
export function StrategySwitcher({ activeId }: { activeId?: string }) {
  const pathname = usePathname();
  const active = activeId ?? STRATEGIES.find((s) => pathname.startsWith(s.href))?.id;

  return (
    <div className="flex flex-wrap items-center gap-1.5 rounded-2xl border border-white/8 bg-ink-850/60 p-1.5">
      {STRATEGIES.map((strategy) => {
        const isActive = strategy.id === active;
        return (
          <Link
            aria-current={isActive ? "page" : undefined}
            className={`rounded-xl px-3 py-1.5 text-[11.5px] font-semibold transition ${
              isActive
                ? "bg-lime/15 text-lime ring-1 ring-lime/35"
                : "text-slate-400 hover:bg-white/5 hover:text-white"
            }`}
            href={strategy.href}
            key={strategy.id}
          >
            {strategy.shortName}
          </Link>
        );
      })}
      <Link
        className="ml-auto rounded-xl px-3 py-1.5 text-[11.5px] font-medium text-slate-500 transition hover:text-white"
        href="/strategies"
      >
        Compare
      </Link>
    </div>
  );
}
