/**
 * Bounded waits for page renders.
 *
 * Every public page awaits the database. On a serverless host with the embedded
 * (in-memory) database, the first request after a cold start has to boot a
 * PostgreSQL compiled to WebAssembly inside the function. If that is slow, the
 * HTML is never flushed and the browser sits on a blank tab with a spinner —
 * which is what "my site is not loading" looks like from the outside.
 *
 * So a page never waits on the database indefinitely: it waits `ms`, and if the
 * answer is not ready it renders with empty state. The page then hydrates and
 * the client fetches the real data from the API, which can take as long as it
 * needs. A slightly-empty first paint beats a blank screen.
 */

export class DeadlineExceeded extends Error {
  constructor(public readonly ms: number) {
    super(`Operation did not finish within ${ms}ms`);
    this.name = "DeadlineExceeded";
  }
}

/**
 * Resolve with `work`, or reject with DeadlineExceeded after `ms`. The pending
 * work is NOT cancelled — it keeps filling whatever cache it was populating, so
 * the next request is warm.
 */
export async function withDeadline<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new DeadlineExceeded(ms)), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Run `work` with a deadline, falling back to `fallback()` on timeout OR error.
 * Use this for anything whose absence degrades the page but must not block it.
 */
export async function withDeadlineOrDefault<T>(work: Promise<T>, ms: number, fallback: () => T): Promise<T> {
  try {
    return await withDeadline(work, ms);
  } catch {
    return fallback();
  }
}
