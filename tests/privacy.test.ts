import { IDBFactory } from "fake-indexeddb";
import { afterEach, expect, it, vi } from "vitest";
import { logReadFailure } from "@/extraction/log";
import { ExtractionError } from "@/extraction/types";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.resetModules();
});

it("logs only the input category and reason even when a provider echoes party data", () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const error = new ExtractionError("refused", "Sharma +919800000001 ordered 40 boxes");
  logReadFailure("voice", error);
  logReadFailure("order change", error);
  expect(warn.mock.calls).toEqual([["[read] voice not read (refused)"], ["[read] order change not read (refused)"]]);
});

it("clears cached pages, shared files, catalogs, drafts and IndexedDB before leaving", async () => {
  vi.stubGlobal("indexedDB", new IDBFactory());
  const local = new Map([["ob_catalog_v1:a", "private"], ["ob_catalog_v1:b", "private"]]);
  const session = new Map([["draft", "order"]]);
  const caches = new Set(["ob-pages-v3", "ob-shared", "ob-static-v3"]);
  vi.stubGlobal("localStorage", local);
  vi.stubGlobal("sessionStorage", session);
  vi.stubGlobal("caches", { keys: async () => [...caches], delete: (name: string) => caches.delete(name) });
  const replace = vi.fn();
  vi.stubGlobal("window", { location: { replace } });
  const request = vi.fn().mockResolvedValue(Response.json({ ok: true }));
  vi.stubGlobal("fetch", request);
  const { put, get } = await import("@/client/outbox");
  const { logout } = await import("@/client/logout");
  const draft = { id: "draft", firm: "a", type: "capture", kind: "order", captureId: "a", inputMethod: "text", text: "private", state: "failed" } as const;
  await put(draft);
  expect(await get("draft")).toMatchObject(draft);
  await logout();
  expect(request).toHaveBeenCalledWith("/api/auth/logout", { method: "POST" });
  expect(replace).toHaveBeenCalledWith("/login");
  expect([local.size, session.size, caches.size]).toEqual([0, 0, 0]);
  expect(await get("draft")).toBeUndefined();
  await expect(put(draft)).rejects.toThrow("Signed out");
});

it("attempts other stores even if one cleanup fails", async () => {
  const clear = vi.fn();
  vi.stubGlobal("localStorage", { clear: () => { throw new Error("blocked"); } });
  vi.stubGlobal("sessionStorage", { clear });
  const { clearPhoneData } = await import("@/client/logout");
  await expect(clearPhoneData()).rejects.toThrow("cleanup incomplete");
  expect(clear).toHaveBeenCalled();
});

it("keeps unsynced work and reports an incomplete logout if revocation fails", async () => {
  const replace = vi.fn();
  const alert = vi.fn();
  const clear = vi.fn();
  vi.stubGlobal("localStorage", { clear });
  vi.stubGlobal("document", { documentElement: { lang: "en" } });
  vi.stubGlobal("window", { alert, location: { replace } });
  vi.stubGlobal("fetch", async () => new Response(null, { status: 500 }));
  const { logout } = await import("@/client/logout");
  await logout();
  expect(alert).toHaveBeenCalled();
  expect(replace).not.toHaveBeenCalled();
  expect(clear).not.toHaveBeenCalled();
});

it.each(["READ_FAILED", "FIRM_CHANGED"])("stops syncing after logout even when the pending request returns %s", async (code) => {
  vi.stubGlobal("indexedDB", new IDBFactory());
  const { get, sync, clearOutbox } = await import("@/client/outbox");
  const { markSignedOut } = await import("@/client/api");
  // Seed both entries before starting sync, bypassing put's automatic sync.
  await get("first");
  await new Promise<void>((resolve, reject) => {
    const open = indexedDB.open("order-book");
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const tx = open.result.transaction("outbox", "readwrite");
      for (const [createdAt, id] of ["first", "second"].entries()) {
        tx.objectStore("outbox").put({ id, createdAt, type: "capture", kind: "order", inputMethod: "text", captureId: id, state: "queued" });
      }
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error);
      open.result.close();
    };
  });
  const request = vi.fn(async () => {
    markSignedOut();
    await clearOutbox();
    return Response.json({ ok: false, code });
  });
  vi.stubGlobal("fetch", request);
  await sync();
  expect(request).toHaveBeenCalledTimes(1);
  expect(await get("first")).toBeUndefined();
  expect(await get("second")).toBeUndefined();
});
