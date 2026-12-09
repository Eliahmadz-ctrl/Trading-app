import Link from "next/link";
import { ContractCatalogue } from "@/components/contract-catalogue";
import { StrategySwitcher } from "@/components/strategy-switcher";
import { STRATEGY_BY_ID } from "@/lib/strategies";

export const metadata = {
  title: "Contract catalogue — Pulsebot",
  description: "Every Deriv option contract priced against the probability it actually wins.",
};

/**
 * The catalogue is not a strategy in the trading sense — it is the reference
 * every strategy has to be checked against. It lives under /strategies because
 * that is where the question "which of these could ever pay?" belongs.
 */
export default function ContractsPage() {
  const strategy = STRATEGY_BY_ID.get("contracts");

  return (
    <main className="mx-auto max-w-[1320px] px-4 pb-16 sm:px-6">
      <div className="flex flex-col gap-4 py-6 lg:flex-row lg:items-end lg:justify-between">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <span className="pill pill-lime">Reference</span>
            <span className="pill">36 contract types</span>
          </div>
          <h1 className="mt-3 text-[26px] font-semibold tracking-tight text-white sm:text-[30px]">
            Contract catalogue
          </h1>
          <p className="mt-1.5 max-w-2xl text-[12.5px] leading-relaxed text-slate-400">{strategy?.premise}</p>
        </div>
        <Link className="btn btn-ghost !py-1.5 text-[12px]" href="/strategies">
          All strategies
        </Link>
      </div>

      <StrategySwitcher activeId="contracts" />
      <ContractCatalogue />
    </main>
  );
}
