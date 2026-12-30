"use client";

import { markSignedOut } from "@/client/api";
import { useEffect } from "react";

/** Registers the service worker in production builds (it would fight hot reload in development). */
export function ServiceWorker() {
  useEffect(() => {
    const channel = typeof BroadcastChannel !== "undefined" ? new BroadcastChannel("godown-logout") : null;
    if (channel) channel.onmessage = () => {
      markSignedOut();
      try { sessionStorage.clear(); } finally { window.location.replace("/login"); }
    };
    const restore = (event: PageTransitionEvent) => {
      if (event.persisted) window.location.reload();
    };
    window.addEventListener("pageshow", restore);
    return () => {
      channel?.close();
      window.removeEventListener("pageshow", restore);
    };
  }, []);

  useEffect(() => {
    if (process.env.NODE_ENV !== "production" || !("serviceWorker" in navigator)) return;
    navigator.serviceWorker.register("/sw.js", { scope: "/", updateViaCache: "none" }).catch(() => {});
  }, []);
  return null;
}
