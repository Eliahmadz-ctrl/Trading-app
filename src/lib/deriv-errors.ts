/**
 * Reading Deriv's transport failures — shared by server and browser.
 *
 * This module is deliberately dependency-free. The server-side socket code
 * imports `ws`, which cannot be bundled into a client component, but the desk
 * needs the same vocabulary to explain an error it received from the API. One
 * definition, two consumers, so the browser never renders a string the server
 * would have translated.
 */

/**
 * Is this error Deriv refusing the connection because of a rate limit?
 *
 * `ws` surfaces handshake rejections as an `Error` whose message embeds the HTTP
 * status ("Unexpected server response: 429"). During a reconnect storm the same
 * condition can appear as ECONNRESET, so both are treated as retryable — a
 * retry that turns out to be pointless costs one backoff, while a 429 treated as
 * fatal costs the whole cycle.
 */
export function isRateLimitError(error: unknown): boolean {
  // Check the status first, and check it on *any* object. A DerivRestError carries
  // `status: 429` even when its message says something else, and the previous
  // version only reached this check for real `Error` instances — so a rejected
  // REST call that had the number right was still not recognised as retryable.
  if (isStatus429(error)) return true;
  if (!(error instanceof Error)) return false;
  const message = error.message.toLowerCase();
  return (
    // Word-boundary, not substring: "contract 42901 closed" contains "429" and is
    // not a rate limit. Matching it there would make an unrelated failure retry.
    /\b429\b/.test(message) ||
    message.includes("too many requests") ||
    message.includes("rate limit")
  );
}

/** A human sentence for a Deriv connection failure. */
export function explainDerivTransport(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  if (isRateLimitError(error)) {
    return (
      "Deriv is rate-limiting new connections from this server (HTTP 429). " +
      "Its public gateway limits handshakes per source IP, and a busy deployment shares that IP. " +
      "Nothing is wrong with the strategy; the next cycle retries automatically."
    );
  }
  if (/timed out/i.test(raw)) return "Deriv did not answer in time — the connection was closed and will be retried.";
  if (/socket closed|session closed/i.test(raw)) return "Deriv closed the connection mid-request. It will be retried.";
  if (/econnreset|disconnected before secure tls/i.test(raw)) {
    return "Could not reach Deriv's gateway from this server (TLS connection dropped).";
  }
  return raw;
}

function isStatus429(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { status?: number }).status === 429;
}
