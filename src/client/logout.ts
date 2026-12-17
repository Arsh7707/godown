"use client";

import { dropAllDrafts } from "./drafts";

/**
 * Logs out and forgets the page copies the service worker kept for offline
 * use (public/sw.js), and anything shared in from WhatsApp but not opened, so
 * the next person on a shared phone can't see this login's screens offline.
 * Unsaved typing goes too.
 * Build files stay (they hold no data). The outbox is left alone: it may hold
 * entries not sent yet.
 */
export async function logout(): Promise<void> {
  await fetch("/api/auth/logout", { method: "POST" });
  dropAllDrafts();
  await clearPageCaches();
}

export async function clearPageCaches(): Promise<void> {
  if (typeof caches === "undefined") return;
  try {
    for (const key of await caches.keys()) if (key.startsWith("ob-pages-") || key === "ob-shared") await caches.delete(key);
  } catch {
    // Storage unavailable (private mode): nothing was kept.
  }
}
