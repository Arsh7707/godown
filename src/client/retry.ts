/**
 * When to give up on a request and when to try again. Pure functions, so the
 * rules can be tested without a browser.
 *
 * A request is worth retrying when the failure says nothing about the entry
 * itself: no connection, a timeout, the server busy or down (408, 429, 5xx),
 * or a reply that isn't our JSON (a gateway error page, a wifi login page).
 * Anything else the server answered (a 4xx with a code) needs the person to fix
 * the entry, so retrying would only repeat the same answer.
 */

/** How long to wait for an answer before treating the connection as gone. */
export const JSON_TIMEOUT_MS = 15_000;
/** Photo and voice uploads over a slow connection. */
export const UPLOAD_TIMEOUT_MS = 90_000;
/** Reading a photo/voice note or importing a sheet runs for up to a minute or two on the server (maxDuration). */
const SLOW_ROUTES: [RegExp, number][] = [
  [/^\/api\/extract\b/, 75_000],
  [/^\/api\/orders\/[^/]+\/interpret\b/, 75_000],
  [/^\/api\/import\b/, 150_000],
];

export function timeoutFor(url: string): number {
  for (const [re, ms] of SLOW_ROUTES) if (re.test(url)) return ms;
  return JSON_TIMEOUT_MS;
}

export function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

export type Outcome = "ok" | "retry" | "fix";

/** `body`: the parsed reply, or null when it wasn't JSON. */
export function classifyResponse(status: number, body: unknown): Outcome {
  if (isRetryableStatus(status)) return "retry";
  if (!body || typeof body !== "object" || typeof (body as { ok?: unknown }).ok !== "boolean") return "retry";
  return (body as { ok: boolean }).ok ? "ok" : "fix";
}

const BASE_MS = 2_000;
export const MAX_BACKOFF_MS = 5 * 60_000;

/**
 * Wait before the next try after `failures` failures in a row (1 = first
 * failure): doubles each time up to 5 minutes, with jitter (between half and
 * all of it) so phones that lost signal together don't all come back at once.
 */
export function backoffMs(failures: number, random: () => number = Math.random): number {
  const n = Math.max(1, Math.floor(failures));
  const full = Math.min(MAX_BACKOFF_MS, BASE_MS * 2 ** Math.min(n - 1, 30));
  return Math.round(full / 2 + random() * (full / 2));
}

/** Server-side failures (not lost connections) before an entry is shown as needing attention. */
export const MAX_SERVER_TRIES = 6;
