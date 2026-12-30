"use client";

import { useEffect, useRef, useState } from "react";
import { usePathname, useRouter } from "next/navigation";
import { getJson, SAVED_EVENT } from "@/client/api";
import { createPoller } from "@/client/poller";
import { Icon } from "./ui/icons";
import { isFullScreenTask } from "./ui/tab-bar";

/** Reloading now would move things under the person's eyes or fingers. */
function inTheMiddleOfSomething(pathname: string) {
  return (
    isFullScreenTask(pathname) ||
    window.scrollY > 80 ||
    !!document.activeElement?.matches("input, textarea, select") ||
    !!document.querySelector('[role="dialog"]')
  );
}

/**
 * Keeps every screen current without throwing away the pages already opened
 * (they show again instantly). Now and then (see createPoller), when the app
 * comes back into view and right after a save, it asks the server whether
 * anything was saved; only then does it reload, which also makes the other
 * screens fetch the new numbers when next opened. If the person is reading
 * further down, typing or filling something in, it offers the reload instead,
 * and does it when they move to another screen.
 *
 * `mark` comes from the server with each full render, so a reload brings the
 * new mark and the next check is quiet.
 */
export function KeepFresh({ mark, label }: { mark: string; label: string }) {
  const router = useRouter();
  const pathname = usePathname();
  const known = useRef(mark);
  const path = useRef(pathname);
  /** A newer mark seen but not yet loaded. */
  const waiting = useRef<string | null>(null);
  /** Where the reload was offered: a fresh render or another screen hides it. */
  const [offer, setOffer] = useState<{ mark: string; path: string } | null>(null);

  const reload = useRef(() => {});
  useEffect(() => {
    reload.current = () => {
      if (waiting.current === null) return;
      known.current = waiting.current;
      waiting.current = null;
      setOffer(null);
      router.refresh();
    };
  }, [router]);

  useEffect(() => {
    known.current = mark;
    waiting.current = null;
  }, [mark]);

  useEffect(() => {
    path.current = pathname;
    reload.current();
  }, [pathname]);

  useEffect(() => {
    const poller = createPoller(
      async (own) => {
        const r = await getJson<{ mark: string }>("/api/changes");
        if (!r.ok || r.mark === known.current) return;
        waiting.current = r.mark;
        if (own || !inTheMiddleOfSomething(path.current)) reload.current();
        else setOffer({ mark: known.current, path: path.current });
      },
      () => document.visibilityState !== "visible",
    );
    const online = () => void poller.checkNow();
    const saved = () => void poller.checkNow(true);
    const touches = ["pointerdown", "keydown", "scroll"] as const;
    for (const e of touches) window.addEventListener(e, poller.touched, { passive: true });
    document.addEventListener("visibilitychange", poller.visibilityChanged);
    window.addEventListener("online", online);
    window.addEventListener(SAVED_EVENT, saved);
    return () => {
      poller.stop();
      for (const e of touches) window.removeEventListener(e, poller.touched);
      document.removeEventListener("visibilitychange", poller.visibilityChanged);
      window.removeEventListener("online", online);
      window.removeEventListener(SAVED_EVENT, saved);
    };
  }, []);

  if (offer?.mark !== mark || offer.path !== pathname) return null;
  return (
    <div role="status" className="pointer-events-none fixed inset-x-0 top-[calc(env(safe-area-inset-top)+0.75rem)] z-[45] flex justify-center px-4 print:hidden">
      <button type="button" onClick={() => reload.current()} className="pointer-events-auto flex min-h-12 items-center gap-2 rounded-full bg-brand px-5 text-base font-semibold text-ink-inverse shadow-raised">
        <Icon name="undo" size={20} />
        {label}
      </button>
    </div>
  );
}
