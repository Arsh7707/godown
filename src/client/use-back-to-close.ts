"use client";

import { useCallback, useEffect, useRef } from "react";

/**
 * For something covering the whole screen: the phone's Back closes it instead
 * of leaving the page under it. Opening adds a history step; the returned
 * `close` steps back over it.
 *
 * Everything closes through the history event, also a tap on Cancel or a
 * choice. Closing at once and stepping back after would let the late event
 * close whatever was opened next.
 */
export function useBackToClose(onClose: () => void): () => void {
  const latest = useRef(onClose);
  useEffect(() => {
    latest.current = onClose;
  }, [onClose]);
  const pushed = useRef(false);
  const leaving = useRef(false);

  useEffect(() => {
    // React runs effects twice in development: don't add the step twice.
    if (!pushed.current) window.history.pushState(null, "");
    pushed.current = true;
    const onPop = () => {
      // Already stepped back: a late `close` (e.g. a new name still being saved) must not leave the page.
      leaving.current = true;
      latest.current();
    };
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);

  return useCallback(() => {
    if (leaving.current) return;
    leaving.current = true;
    window.history.back();
  }, []);
}
