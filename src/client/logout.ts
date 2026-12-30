"use client";

import { markSignedOut } from "./api";
import { clearOutbox } from "./outbox";

export async function clearPhoneData() {
  markSignedOut();
  const results = await Promise.allSettled([
    clearOutbox(),
    Promise.resolve().then(() => localStorage.clear()),
    Promise.resolve().then(() => sessionStorage.clear()),
    clearCaches(),
  ]);
  if (results.some((r) => r.status === "rejected")) throw new Error("Phone cleanup incomplete");
}

async function clearCaches() {
  if (typeof caches === "undefined") return;
  await Promise.all((await caches.keys()).map((key) => caches.delete(key)));
}

export async function logout() {
  try {
    const res = await fetch("/api/auth/logout", { method: "POST" });
    if (!res.ok) throw new Error("Logout failed");
    if (typeof BroadcastChannel !== "undefined") {
      const channel = new BroadcastChannel("godown-logout");
      channel.postMessage("logout");
      channel.close();
    }
    await clearPhoneData();
    // Discard in-memory drafts and the Next router cache too.
    window.location.replace("/login");
  } catch {
    window.alert(document.documentElement.lang === "hi" ? "लॉग आउट पूरा नहीं हुआ। दोबारा कोशिश करें।" : "Logout incomplete. Please try again.");
  }
}
