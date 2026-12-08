import Link from "next/link";
import { BotConsole } from "@/components/bot-console";
import { ensureRuntime, getState } from "@/lib/bot";
import type { BotState } from "@/lib/types";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type LoadResult = { state: BotState | null; error: string | null };

/** Loads the terminal state without constructing JSX inside try/catch. */
async function loadTerminal(): Promise<LoadResult> {
  try {
    return { state: await getState(), error: null };
  } catch (error) {
    return {
      state: null,
      error: error instanceof Error ? error.message : "The database is not reachable",
    };
  }
}

function TerminalError({ message }: { message: string }) {
  return (
    <main className="mx-auto grid min-h-[60vh] max-w-2xl place-items-center px-4">
      <div className="card w-full p-8 text-center">
        <p className="text-3xl">⚠️</p>
        <h1 className="mt-3 text-[20px] font-semibold text-white">Terminal could not load</h1>
        <p className="mt-2 text-[12.5px] text-slate-400">{message}</p>
        <p className="mt-1 text-[11.5px] text-slate-600">
          The engine tables are created automatically on first boot. Refresh in a moment.
        </p>
        <Link href="/" className="btn btn-ghost mt-4 text-[12px]">
          Back to home
        </Link>
      </div>
    </main>
  );
}

export default async function DashboardPage() {
  const result = await loadTerminal();
  if (result.state) {
    ensureRuntime();
    return <BotConsole initialState={result.state} />;
  }
  return <TerminalError message={result.error ?? "The database is not reachable"} />;
}
