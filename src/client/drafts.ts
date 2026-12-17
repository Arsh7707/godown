"use client";

/**
 * What someone has typed into an entry form but not saved yet, kept on the
 * phone so back, refresh or a crash doesn't lose it. The form offers it again;
 * nothing is ever restored or saved without a tap.
 *
 * localStorage, not the outbox's IndexedDB: writing must finish before the
 * page goes away, and the outbox only holds entries the person has confirmed.
 */
import { useMemo, useSyncExternalStore } from "react";
import { currentFirm } from "./api";
import { draftKey, keepDraft, type Draft } from "./draft-rules";
import type { FormKind } from "@/components/entry/form-state";

const PREFIX = "godown:draft:";
const EMPTY: Draft[] = [];

let cache: Draft[] | null = null;
const listeners = new Set<() => void>();
function changed() {
  cache = null;
  listeners.forEach((l) => l());
}

/** Every draft on this phone, newest first; old and unreadable ones are dropped. */
function load(): Draft[] {
  if (cache) return cache;
  const found: Draft[] = [];
  try {
    for (const key of Object.keys(localStorage).filter((k) => k.startsWith(PREFIX))) {
      let d: unknown = null;
      try {
        d = JSON.parse(localStorage.getItem(key) ?? "null");
      } catch {
        // Cut off or damaged: dropped below.
      }
      if (keepDraft(d, Date.now())) found.push(d);
      else localStorage.removeItem(key);
    }
  } catch {
    // Storage blocked: no drafts, the form still works.
  }
  cache = found.sort((a, b) => b.savedAt - a.savedAt);
  return cache;
}

export function saveDraft(d: Omit<Draft, "v" | "firm" | "savedAt">) {
  const firm = currentFirm();
  const draft: Draft = { ...d, v: 1, firm, savedAt: Date.now() };
  try {
    localStorage.setItem(PREFIX + draftKey(firm, d.id), JSON.stringify(draft));
  } catch {
    // Storage full or blocked: typing must go on.
  }
  changed();
}

function dropWhere(match: (d: Draft) => boolean) {
  const gone = load().filter(match);
  if (!gone.length) return;
  for (const d of gone) localStorage.removeItem(PREFIX + draftKey(d.firm, d.id));
  changed();
}

export const dropDraft = (id: string) => dropWhere((d) => d.id === id);
/** Finished with a photo / voice note: forget what was typed for any entry on it. */
export const dropDraftsOf = (captureId: string) => dropWhere((d) => d.source.captureId === captureId);
/** Logging out on a shared phone. */
export const dropAllDrafts = () => dropWhere(() => true);

/** This firm's unsaved entries of one kind, newest first. */
export function useDrafts(kind: FormKind): Draft[] {
  const all = useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    load,
    () => EMPTY,
  );
  return useMemo(() => {
    const firm = currentFirm();
    return all.filter((d) => d.kind === kind && d.firm === firm);
  }, [all, kind]);
}
