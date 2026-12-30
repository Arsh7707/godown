import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { attachments, captures } from "@/db/schema";
import { LocalStorage, MemoryStorage, SupabaseStorage, type StorageProvider } from "@/storage";
import { cleanMedia } from "@/storage/retention";
import { freshDb, makeCompany, NOW } from "./helpers";

vi.mock("server-only", () => ({}));
afterEach(() => vi.unstubAllGlobals());

async function checkDeletion(store: StorageProvider) {
  const bytes = Buffer.from("private");
  await store.put("firm/a", bytes, "image/jpeg");
  await store.put("firm/b", bytes, "image/jpeg");
  await store.del("firm/a");
  await store.del("firm/a");
  await expect(store.get("firm/a")).rejects.toThrow();
  expect(await store.get("firm/b")).toEqual(bytes);
}

it("deletes only the requested object in memory", () => checkDeletion(new MemoryStorage()));

it("deletes local files idempotently and refuses traversal", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "godown-"));
  try {
    const store = new LocalStorage(dir);
    await checkDeletion(store);
    expect(() => store.del("../outside")).toThrow("Bad storage key");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it("requests exact Supabase keys and surfaces failures without logging bodies", async () => {
  const request = vi.fn().mockResolvedValueOnce(Response.json([])).mockResolvedValueOnce(new Response("private", { status: 403 }));
  vi.stubGlobal("fetch", request);
  const store = new SupabaseStorage("https://example.test", "secret", "captures");
  await store.del("firm/a b");
  expect(request).toHaveBeenCalledWith("https://example.test/storage/v1/object/captures", {
    method: "DELETE", headers: { authorization: "Bearer secret", apikey: "secret", "content-type": "application/json" },
    body: JSON.stringify({ prefixes: ["firm/a b"] }),
  });
  await expect(store.del("firm/b")).rejects.toThrow(/^Storage deletion failed: 403$/);
});

it("defaults to previewing old orphans, preserves references and retries failed deletes", async () => {
  const db = await freshDb();
  const { owner } = await makeCompany(db);
  const files = new MemoryStorage();
  const add = async (key: string, age: number) => {
    await files.put(key, Buffer.from(key));
    const [row] = await db.insert(attachments).values({
      companyId: owner.companyId, captureId: key, kind: "slip_photo", storageKey: key,
      mimeType: "image/jpeg", sizeBytes: key.length, createdBy: owner.userId, createdAt: new Date(+NOW - age * 86_400_000),
    }).returning();
    return row.id;
  };
  await add("failed", 100);
  await add("old", 91);
  await add("boundary", 90);
  const linked = await add("linked", 110);
  await db.insert(captures).values({
    companyId: owner.companyId, createdBy: owner.userId, captureId: "linked", imageAttachmentId: linked,
    channel: "app", kind: "order", inputMethod: "photo", status: "failed",
  });
  const del = vi.spyOn(files, "del").mockRejectedValueOnce(new Error("offline"));
  expect(await cleanMedia(db, files, { now: NOW })).toEqual({ dryRun: true, candidates: 2, deleted: 0, failed: 0 });
  for (const days of [0, -1, 0.5, NaN, Infinity]) await expect(cleanMedia(db, files, { days, enabled: true })).rejects.toThrow("MEDIA_RETENTION_DAYS");
  expect(del).not.toHaveBeenCalled();
  expect(await cleanMedia(db, files, { now: NOW, enabled: true })).toMatchObject({ deleted: 1, failed: 1 });
  expect((await db.select().from(attachments)).map((a) => a.storageKey).sort()).toEqual(["boundary", "failed", "linked"]);
  expect(await cleanMedia(db, files, { now: NOW, enabled: true, days: 89 })).toMatchObject({ deleted: 2, failed: 0 });
  expect(await files.get("linked")).toEqual(Buffer.from("linked"));
  expect(await db.select().from(attachments)).toHaveLength(1);
});

it("requires cron authorization and explicit opt-in for deletion", async () => {
  const db = await freshDb();
  vi.doMock("@/db/client", () => ({ db }));
  const { GET } = await import("@/app/api/cron/media/route");
  const request = new Request("https://example.test/api/cron/media", { headers: { authorization: "Bearer test" } });
  try {
    vi.stubEnv("CRON_SECRET", undefined);
    expect((await GET(request)).status).toBe(401);
    vi.stubEnv("CRON_SECRET", "other");
    expect((await GET(request)).status).toBe(401);
    vi.stubEnv("CRON_SECRET", "test");
    vi.stubEnv("MEDIA_RETENTION_DAYS", undefined);
    vi.stubEnv("MEDIA_RETENTION_ENABLED", "1");
    expect(await (await GET(request)).json()).toMatchObject({ dryRun: true });
    vi.stubEnv("MEDIA_RETENTION_ENABLED", "true");
    expect(await (await GET(request)).json()).toMatchObject({ dryRun: false });
  } finally {
    vi.unstubAllEnvs();
    vi.doUnmock("@/db/client");
  }
});
