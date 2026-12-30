import { expect, it, vi } from "vitest";
import { POST } from "@/app/api/extract/route";
import type { Db } from "@/db/types";
import { defaultDeps } from "@/extraction";
import { FakeExtractor, FakeTranscriber } from "@/whatsapp/fake-ai";
import { cid, freshDb, makeCompany } from "./helpers";

let db: Db;
let user: { companyId: string; userId: string; role: string; language: string };
vi.mock("server-only", () => ({}));
vi.mock("@/db/client", () => ({ get db() { return db; } }));
vi.mock("@/auth/session", () => ({ currentUser: async () => user }));
vi.mock("next/headers", () => ({ headers: async () => new Headers() }));
vi.mock("@/extraction", async (original) => ({
  ...await original<typeof import("@/extraction")>(),
  defaultDeps: vi.fn(),
}));

it("Try again re-reads a failed capture and only caches the successful read", async () => {
  db = await freshDb();
  const { owner } = await makeCompany(db);
  user = { ...owner, language: "en" };
  const extractor = new FakeExtractor();
  const extract = vi.spyOn(extractor, "extract").mockRejectedValueOnce(new Error("reader unavailable"));
  vi.mocked(defaultDeps).mockReturnValue({ extractor, transcriber: new FakeTranscriber() });

  const body = JSON.stringify({ captureId: cid(), kind: "order", inputMethod: "text", text: "Sharma ko D-4012 5 pcs" });
  const read = async () => (await POST(new Request("https://example.org/api/extract", { method: "POST", body }))).json();
  expect(await read()).toMatchObject({ ok: true, result: { ok: false, message: "reader unavailable" } });
  const retry = await read();
  expect(retry).toMatchObject({ ok: true, result: { ok: true } });
  expect(await read()).toEqual({ ...retry, duplicate: true });
  expect(extract).toHaveBeenCalledTimes(2);
});
