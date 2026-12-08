/**
 * GET /ping — deliberately primitive.
 *
 * No JavaScript, no CSS, no database, no Next.js render tree: a hand-written
 * text/plain body flushed as one small response. It exists to separate "the
 * deployment is unreachable" from "the app renders but something client-side
 * fails", which are impossible to tell apart from a blank tab.
 */
export const dynamic = "force-static";

export function GET() {
  return new Response(
    [
      "ok",
      `time=${new Date().toISOString()}`,
      "deployment=northstar-deriv-desk",
      "",
      "If you can read this, the deployment is reachable from this device and",
      "the problem is in the page's assets or JavaScript, not the network.",
    ].join("\n"),
    {
      headers: {
        "Content-Type": "text/plain; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Robots-Tag": "noindex",
      },
    },
  );
}
