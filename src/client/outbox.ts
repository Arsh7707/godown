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
import { currentFirm, isSignedOut, NetworkError, postJson, upload } from "./api";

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

export async function clearOutbox() {
  snapshot = [];
  listeners.forEach((l) => l());
  if (typeof indexedDB !== "undefined") await tx("readwrite", (store) => store.clear(), true);
}

async function tx<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>, clearing = false): Promise<T> {
  const db = await open();
  try {
    // A sync request that finishes after logout must not recreate a draft.
    if (isSignedOut() && mode === "readwrite" && !clearing) throw new Error("Signed out");
    return await new Promise<T>((resolve, reject) => {
      const transaction = db.transaction(STORE, mode);
      const r = fn(transaction.objectStore(STORE));
      transaction.oncomplete = () => resolve(r.result);
      transaction.onabort = () => reject(transaction.error);
    });
  } finally {
    db.close();
  }
}

// Tiny change feed so screens update when the outbox changes.
let snapshot: OutboxItem[] = [];
const listeners = new Set<() => void>();
async function refresh() {
  const items = ((await tx("readonly", (s) => s.getAll())) as OutboxItem[]).sort((a, b) => a.createdAt - b.createdAt);
  if (isSignedOut()) return;
  snapshot = items;
  listeners.forEach((l) => l());
}

type DistributiveOmit<T, K extends keyof T> = T extends unknown ? Omit<T, K> : never;
/** New items get their timestamp here. */
export type NewOutboxItem = DistributiveOmit<OutboxItem, "createdAt"> & { createdAt?: number };

export async function put(item: NewOutboxItem) {
  const stamp = item.firm !== undefined ? {} : { firm: currentFirm(), firmName: currentFirmName() };
  await tx("readwrite", (s) => s.put({ ...item, ...stamp, createdAt: item.createdAt ?? Date.now() }));
  await refresh();
  void sync();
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
/** Sends everything queued, oldest first. Stops at the first network failure; retried later. */
export async function sync(): Promise<void> {
  if (isSignedOut() || running || typeof indexedDB === "undefined") return;
  running = true;
  try {
    await refresh();
    const here = currentFirm();
    for (const item of snapshot) {
      if (isSignedOut()) return;
      if (item.state !== "queued") continue;
      // Made in another firm: wait until the app is in that firm again.
      if (item.firm && here && item.firm !== here) continue;
      const firm = item.firm ?? null;
      try {
        if (item.type === "save") {
          const url = item.kind === "order" ? "/api/orders" : item.kind === "dispatch" ? "/api/dispatches" : "/api/stock";
          // Counts queued before they carried their own time were made when queued.
          const body = item.kind === "count" ? { countedAt: new Date(item.createdAt).toISOString(), ...item.body } : item.body;
          const r = await postJson<{ share: { text: string; url: string } }>(url, body, { firm });
          if (!r.ok && r.code === "FIRM_CHANGED") continue;
          await tx("readwrite", (s) => s.put(r.ok ? { ...item, state: "done", share: r.share } : { ...item, state: "failed", error: r.code }));
        } else {
          let attachmentId = item.attachmentId;
          if (item.blob && item.blobKind && !attachmentId) {
            attachmentId = await upload(item.captureId, item.blobKind, item.blob, firm);
            await tx("readwrite", (s) => s.put({ ...item, attachmentId }));
          }
          const r = await postJson("/api/extract", {
            captureId: item.captureId,
            kind: item.kind === "receipt" || item.kind === "count" ? "stock" : item.kind,
            inputMethod: item.inputMethod,
            text: item.text,
            imageAttachmentId: item.blobKind === "slip_photo" ? attachmentId : undefined,
            audioAttachmentId: item.blobKind === "voice_note" ? attachmentId : undefined,
            audioSeconds: item.audioSeconds,
            defaultDate: item.defaultDate,
          }, { firm });
          if (!r.ok && r.code === "FIRM_CHANGED") continue;
          // The stored reading is fetched again (free, idempotent) when the user opens it from the Inbox.
          await tx("readwrite", (s) => s.put(r.ok ? { ...item, attachmentId, blob: undefined, state: "read" } : { ...item, attachmentId, state: "failed", error: r.code }));
        }
      } catch (e) {
        if (isSignedOut()) return;
        if (e instanceof NetworkError) break;
        if (e instanceof Error && e.message === "FIRM_CHANGED") continue;
        await tx("readwrite", (s) => s.put({ ...item, state: "failed", error: e instanceof Error ? e.message : "UNKNOWN" }));
      }
      await refresh();
    }
    // Forget sent entries after a day.
    for (const item of snapshot) if (item.type === "save" && item.state === "done" && Date.now() - item.createdAt > 86_400_000) await tx("readwrite", (s) => s.delete(item.id));
    await refresh();
  } finally {
    running = false;
  }
}

/** Keeps syncing while the app is open: on load, when back online, when reopened, and every 30s. */
export function useAutoSync() {
  const [online, setOnline] = useState(true);
  useEffect(() => {
    const go = () => void sync();
    const on = () => {
      setOnline(true);
      go();
    };
    const off = () => setOnline(false);
    const vis = () => document.visibilityState === "visible" && go();
    const t0 = setTimeout(() => setOnline(navigator.onLine), 0);
    window.addEventListener("online", on);
    window.addEventListener("offline", off);
    document.addEventListener("visibilitychange", vis);
    const timer = setInterval(go, 30_000);
    go();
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
