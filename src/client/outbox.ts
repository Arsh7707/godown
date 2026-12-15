"use client";

/**
 * Entries made without internet are kept on the phone (IndexedDB) and sent
 * when the connection returns. Every item carries its client-generated id,
 * so sending twice never saves twice.
 *
 * - "save": a confirmed form entry (the user already checked it).
 * - "capture": a photo / voice note / message still to be read. Once read it
 *   waits in the Inbox for the user to confirm; nothing is saved unreviewed.
 */
import { useEffect, useState, useSyncExternalStore } from "react";
import { currentFirm, NetworkError, postJson, RetryableError, upload, type ApiResult } from "./api";
import { backoffMs, MAX_SERVER_TRIES } from "./retry";

/** Name of the firm this screen belongs to (set by the root layout). */
export function currentFirmName(): string | null {
  if (typeof document === "undefined") return null;
  return document.querySelector('meta[name="godown-firm-name"]')?.getAttribute("content") || null;
}

/** Every item remembers the firm it was made in and is only sent while the app is in that firm. */
interface FirmStamp {
  /** Company id; missing on items saved before firms existed (sent as-is). */
  firm?: string | null;
  firmName?: string | null;
}

export type OutboxItem = FirmStamp &
  (
  | {
      id: string;
      type: "save";
      kind: "order" | "dispatch" | "receipt" | "count";
      body: Record<string, unknown>;
      /** For the list: party name and a short line. */
      label: string;
      state: "queued" | "done" | "failed";
      error?: string;
      /** Server-side failures so far (busy, down); lost connections don't count. */
      tries?: number;
      share?: { text: string; url: string };
      createdAt: number;
    }
  | {
      id: string;
      type: "capture";
      kind: "order" | "dispatch" | "receipt" | "count";
      captureId: string;
      inputMethod: "photo" | "voice" | "text";
      blob?: Blob;
      blobKind?: "slip_photo" | "voice_note";
      text?: string;
      audioSeconds?: number;
      /** A past day picked in History, for entries that don't say a date. */
      defaultDate?: string;
      attachmentId?: string;
      state: "queued" | "read" | "failed";
      error?: string;
      /** Server-side failures so far (busy, down); lost connections don't count. */
      tries?: number;
      createdAt: number;
    }
  );

const DB = "order-book";
const STORE = "outbox";

function open(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE, { keyPath: "id" });
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function tx<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await open();
  return new Promise((resolve, reject) => {
    const r = fn(db.transaction(STORE, mode).objectStore(STORE));
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}

// Tiny change feed so screens update when the outbox changes.
let snapshot: OutboxItem[] = [];
const listeners = new Set<() => void>();
async function refresh() {
  snapshot = ((await tx("readonly", (s) => s.getAll())) as OutboxItem[]).sort((a, b) => a.createdAt - b.createdAt);
  listeners.forEach((l) => l());
}

type DistributiveOmit<T, K extends keyof T> = T extends unknown ? Omit<T, K> : never;
/** New items get their timestamp here. */
export type NewOutboxItem = DistributiveOmit<OutboxItem, "createdAt"> & { createdAt?: number };

export async function put(item: NewOutboxItem) {
  const stamp = item.firm !== undefined ? {} : { firm: currentFirm(), firmName: currentFirmName() };
  await tx("readwrite", (s) => s.put({ ...item, ...stamp, createdAt: item.createdAt ?? Date.now() }));
  await refresh();
  void sync({ force: true });
}
export async function get(id: string): Promise<OutboxItem | undefined> {
  return (await tx("readonly", (s) => s.get(id))) as OutboxItem | undefined;
}
export async function remove(id: string) {
  await tx("readwrite", (s) => s.delete(id));
  await refresh();
}

export function useOutbox(): OutboxItem[] {
  const items = useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    () => snapshot,
    () => EMPTY,
  );
  useEffect(() => {
    void refresh();
  }, []);
  return items;
}
const EMPTY: OutboxItem[] = [];

let running = false;
/** Failed rounds in a row, and when the next unprompted round may start. */
let failures = 0;
let holdUntil = 0;

let retryTimer: ReturnType<typeof setTimeout> | undefined;

/**
 * Wait longer after each failed round, and try again by itself when the wait
 * is over: the 30 s background tick alone would stretch a 2 s backoff to 30 s.
 */
function holdOff() {
  failures++;
  const wait = backoffMs(failures);
  holdUntil = Date.now() + wait;
  if (typeof window === "undefined") return;
  clearTimeout(retryTimer);
  retryTimer = setTimeout(() => void sync(), wait + 50);
}

/** A server-side failure: try again later, or after too many tries show the entry as needing attention. */
async function serverFailed(item: OutboxItem, code: string, extra: Partial<OutboxItem> = {}) {
  const tries = (item.tries ?? 0) + 1;
  const next = tries >= MAX_SERVER_TRIES ? { state: "failed" as const, error: code, tries } : { error: code, tries };
  await tx("readwrite", (s) => s.put({ ...item, ...extra, ...next } as OutboxItem));
  holdOff();
}

/**
 * Sends everything queued, oldest first. A lost connection, a timeout or a busy
 * server stops the round; the next one waits longer each time (up to 5 minutes)
 * unless `force` (the person just saved something, or the phone came back online).
 * Only answers about the entry itself mark it "failed" at once.
 */
export async function sync(opts: { force?: boolean } = {}): Promise<void> {
  if (running || typeof indexedDB === "undefined") return;
  if (!opts.force && Date.now() < holdUntil) return;
  running = true;
  try {
    await refresh();
    const here = currentFirm();
    let stopped = false;
    for (const item of snapshot) {
      if (item.state !== "queued") continue;
      // Made in another firm: wait until the app is in that firm again.
      if (item.firm && here && item.firm !== here) continue;
      const firm = item.firm ?? null;
      try {
        let r: ApiResult<{ share: { text: string; url: string } }>;
        let attachmentId: string | undefined;
        if (item.type === "save") {
          const url = item.kind === "order" ? "/api/orders" : item.kind === "dispatch" ? "/api/dispatches" : "/api/stock";
          r = await postJson<{ share: { text: string; url: string } }>(url, item.body, { firm });
        } else {
          attachmentId = item.attachmentId;
          if (item.blob && item.blobKind && !attachmentId) {
            attachmentId = await upload(item.captureId, item.blobKind, item.blob, firm);
            await tx("readwrite", (s) => s.put({ ...item, attachmentId }));
          }
          r = await postJson("/api/extract", {
            captureId: item.captureId,
            kind: item.kind === "receipt" || item.kind === "count" ? "stock" : item.kind,
            inputMethod: item.inputMethod,
            text: item.text,
            imageAttachmentId: item.blobKind === "slip_photo" ? attachmentId : undefined,
            audioAttachmentId: item.blobKind === "voice_note" ? attachmentId : undefined,
            audioSeconds: item.audioSeconds,
            defaultDate: item.defaultDate,
          }, { firm });
        }
        if (!r.ok && r.code === "FIRM_CHANGED") continue;
        if (!r.ok && r.retryable) {
          await serverFailed(item, r.code, item.type === "capture" ? { attachmentId } : {});
          stopped = true;
          break;
        }
        if (item.type === "save") {
          await tx("readwrite", (s) => s.put(r.ok ? { ...item, state: "done", share: r.share } : { ...item, state: "failed", error: r.code }));
        } else {
          // The stored reading is fetched again (free, idempotent) when the user opens it from the Inbox.
          await tx("readwrite", (s) => s.put(r.ok ? { ...item, attachmentId, blob: undefined, state: "read" } : { ...item, attachmentId, state: "failed", error: r.code }));
        }
      } catch (e) {
        if (e instanceof NetworkError) {
          holdOff();
          stopped = true;
          break;
        }
        if (e instanceof RetryableError) {
          await serverFailed(item, e.message);
          stopped = true;
          break;
        }
        if (e instanceof Error && e.message === "FIRM_CHANGED") continue;
        await tx("readwrite", (s) => s.put({ ...item, state: "failed", error: e instanceof Error ? e.message : "UNKNOWN" }));
      }
      await refresh();
    }
    if (!stopped) {
      failures = 0;
      holdUntil = 0;
    }
    // Forget sent entries after a day.
    for (const item of snapshot) if (item.type === "save" && item.state === "done" && Date.now() - item.createdAt > 86_400_000) await tx("readwrite", (s) => s.delete(item.id));
    await refresh();
  } finally {
    running = false;
  }
}

/**
 * Keeps syncing while the app is open: on load, when back online, when
 * reopened (these three right away), and every 30s (respecting the backoff).
 */
export function useAutoSync() {
  const [online, setOnline] = useState(true);
  useEffect(() => {
    const go = () => void sync();
    const now = () => void sync({ force: true });
    const on = () => {
      setOnline(true);
      now();
    };
    const off = () => setOnline(false);
    const vis = () => document.visibilityState === "visible" && now();
    const t0 = setTimeout(() => setOnline(navigator.onLine), 0);
    window.addEventListener("online", on);
    window.addEventListener("offline", off);
    document.addEventListener("visibilitychange", vis);
    const timer = setInterval(go, 30_000);
    now();
    return () => {
      clearTimeout(t0);
      window.removeEventListener("online", on);
      window.removeEventListener("offline", off);
      document.removeEventListener("visibilitychange", vis);
      clearInterval(timer);
    };
  }, []);
  return online;
}
