"use client";

import { classifyResponse, timeoutFor, UPLOAD_TIMEOUT_MS } from "./retry";

/**
 * `retryable`: the failure wasn't about the request itself (server busy or
 * down, or a reply that wasn't ours), so sending it again later may work.
 */
export type ApiResult<T = Record<string, unknown>> =
  | ({ ok: true } & T)
  | { ok: false; code: string; message?: string; details?: Record<string, unknown>; retryable?: boolean };

/** No answer: offline, or no reply in time (message "offline" / "timeout"). */
export class NetworkError extends Error {}

/** The server couldn't take an upload just now (busy, down, or a reply that wasn't ours). */
export class RetryableError extends Error {}

/** fetch that gives up after `ms`, so a stalled connection fails instead of hanging. */
export async function send(url: string, init: RequestInit, ms: number): Promise<Response> {
  const signal = typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function" ? AbortSignal.timeout(ms) : undefined;
  try {
    return await fetch(url, { ...init, signal });
  } catch (e) {
    throw new NetworkError(e instanceof Error && e.name === "TimeoutError" ? "timeout" : "offline");
  }
}

/** The reply as an ApiResult; failures that are worth retrying are marked. */
async function result<T>(res: Response): Promise<ApiResult<T>> {
  const body: unknown = await res.json().catch(() => null);
  const outcome = classifyResponse(res.status, body);
  if (outcome === "ok" || outcome === "fix") return body as ApiResult<T>;
  const b = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
  return { ...b, ok: false, code: typeof b.code === "string" ? b.code : "UNKNOWN", retryable: true };
}

/** The firm this screen was opened in (set by the root layout). */
export function currentFirm(): string | null {
  if (typeof document === "undefined") return null;
  return document.querySelector('meta[name="godown-firm"]')?.getAttribute("content") || null;
}

function firmHeaders(firm: string | null | undefined): Record<string, string> {
  const f = firm === undefined ? currentFirm() : firm;
  return f ? { "x-godown-firm": f } : {};
}

/**
 * The login moved to another firm (e.g. switched in another window) while this
 * screen still shows the old one: reload so the person sees which firm they are in.
 */
function firmChanged(res: Response, quiet: boolean) {
  if (res.status !== 409 || quiet) return;
  window.location.reload();
}

/** Fired after the server accepts something, so open screens check for changes right away. */
export const SAVED_EVENT = "godown:saved";

/** `firm`: send for this firm instead of the screen's (the outbox sends each entry for the firm it was made in). */
export async function postJson<T>(url: string, body: unknown, opts: { firm?: string | null; timeoutMs?: number } = {}): Promise<ApiResult<T>> {
  const res = await send(url, { method: "POST", headers: { "content-type": "application/json", ...firmHeaders(opts.firm) }, body: JSON.stringify(body) }, opts.timeoutMs ?? timeoutFor(url));
  firmChanged(res, opts.firm !== undefined);
  if (res.status === 401) {
    // Session ended (logged out elsewhere / expired). Called from async helpers, not render.
    // eslint-disable-next-line @next/next/no-location-assign-relative-destination
    window.location.href = "/login";
    throw new NetworkError("unauthenticated");
  }
  const r = await result<T>(res);
  if (r.ok) window.dispatchEvent(new Event(SAVED_EVENT));
  return r;
}

export async function getJson<T>(url: string): Promise<ApiResult<T>> {
  const res = await send(url, { headers: firmHeaders(undefined), cache: "no-store" }, timeoutFor(url));
  firmChanged(res, false);
  return result<T>(res);
}

export async function upload(captureId: string, kind: "slip_photo" | "voice_note" | "parcel_photo", blob: Blob, firm?: string | null): Promise<string> {
  const form = new FormData();
  form.append("captureId", captureId);
  form.append("kind", kind);
  form.append("file", blob, kind);
  const res = await send("/api/uploads", { method: "POST", body: form, headers: firmHeaders(firm) }, UPLOAD_TIMEOUT_MS);
  const r = await result<{ attachmentId: string }>(res);
  if (!r.ok) throw r.retryable ? new RetryableError(r.code) : new Error(r.code);
  return r.attachmentId;
}

export const newId = () => crypto.randomUUID();
