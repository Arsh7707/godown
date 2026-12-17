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
import type { ExtractionResult } from "@/extraction/types";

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
      /** What was read (or why it couldn't be); missing on items read by an older version of the app. */
      result?: ExtractionResult;
      /** Entries of a read capture already dealt with, by position, so reopening it doesn't ask again. */
      closed?: Record<number, "saved" | "skipped">;
      /** The last try got no answer (no signal): the screen stops saying "reading". */
      stalled?: boolean;
      error?: string;
      /** Server-side failures so far (busy, down); lost connections don't count. */
      tries?: number;
      createdAt: number;
    }
  );

export type CaptureItem = Extract<OutboxItem, { type: "capture" }>;
type SaveItem = Extract<OutboxItem, { type: "save" }>;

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
/**
 * Change an item if it is still there. Sending takes a while; the person may
 * have finished with the item meanwhile, and it must not come back.
 */
export async function update(id: string, patch: Partial<CaptureItem> | Partial<SaveItem>): Promise<void> {
  const db = await open();
  await new Promise<void>((resolve, reject) => {
    const t = db.transaction(STORE, "readwrite");
    const store = t.objectStore(STORE);
    const r = store.get(id);
    r.onsuccess = () => {
      if (r.result) store.put({ ...r.result, ...patch });
    };
    t.oncomplete = () => resolve();
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  });
  await refresh();
}

/** Read a capture once more ("Try again"). */
export async function readAgain(id: string) {
  await update(id, { state: "queued", result: undefined, error: undefined, tries: 0, stalled: false });
  void sync({ force: true });
}

/** Waits until a capture has been read or refused; undefined if it was removed meanwhile. */
export async function settled(id: string): Promise<CaptureItem | undefined> {
  for (;;) {
    const item = await get(id);
    if (!item || item.type !== "capture") return undefined;
    if (item.state !== "queued") return item;
    await new Promise<void>((resolve) => {
      const l = () => {
        const now = snapshot.find((i) => i.id === id);
        if (now?.state === "queued") return;
        listeners.delete(l);
        resolve();
      };
      listeners.add(l);
      // It may have settled between reading it and listening.
      void refresh();
    });
  }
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
/** Something was added while a round was running: go again when it ends. */
let again = false;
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
async function serverFailed(item: OutboxItem, code: string) {
  const tries = (item.tries ?? 0) + 1;
  const next = tries >= MAX_SERVER_TRIES ? { state: "failed" as const, error: code, tries } : { error: code, tries };
  await update(item.id, next);
  holdOff();
}

/**
 * Sends everything queued: confirmed entries first (quick), then captures to
 * read (up to a minute each), oldest first. A lost connection, a timeout or a busy
 * server stops the round; the next one waits longer each time (up to 5 minutes)
 * unless `force` (the person just saved something, or the phone came back online).
 * Only answers about the entry itself mark it "failed" at once.
 */
export async function sync(opts: { force?: boolean } = {}): Promise<void> {
  if (typeof indexedDB === "undefined") return;
  if (running) {
    if (opts.force) again = true;
    return;
  }
  if (!opts.force && Date.now() < holdUntil) return;
  running = true;
  try {
    await refresh();
    const here = currentFirm();
    let stopped = false;
    for (const { id } of [...snapshot.filter((i) => i.type === "save"), ...snapshot.filter((i) => i.type === "capture")]) {
      // Read it fresh: it may have been changed or removed while earlier ones were sent.
      const item = await get(id);
      if (!item || item.state !== "queued") continue;
      // Made in another firm: wait until the app is in that firm again.
      if (item.firm && here && item.firm !== here) continue;
      const firm = item.firm ?? null;
      try {
        let r: ApiResult<{ share: { text: string; url: string }; result?: ExtractionResult }>;
        let attachmentId: string | undefined;
        if (item.type === "save") {
          const url = item.kind === "order" ? "/api/orders" : item.kind === "dispatch" ? "/api/dispatches" : "/api/stock";
          r = await postJson<{ share: { text: string; url: string } }>(url, item.body, { firm });
        } else {
          attachmentId = item.attachmentId;
          if (item.blob && item.blobKind && !attachmentId) {
            attachmentId = await upload(item.captureId, item.blobKind, item.blob, firm);
            await update(id, { attachmentId });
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
          await serverFailed(item, r.code);
          stopped = true;
          break;
        }
        if (item.type === "save") await update(id, r.ok ? { state: "done", share: r.share } : { state: "failed", error: r.code });
        else if (r.ok) await update(id, { blob: undefined, state: "read", result: r.result });
        else await update(id, { state: "failed", error: r.code });
      } catch (e) {
        if (e instanceof NetworkError) {
          if (item.type === "capture") await update(id, { stalled: true });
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
        await update(id, { state: "failed", error: e instanceof Error ? e.message : "UNKNOWN" });
      }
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
    if (again) {
      again = false;
      void sync({ force: true });
    }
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
