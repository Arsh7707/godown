/** GOD-40: a count made offline is compared with the stock as it was when counted, not when it synced. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@/db/types";
import { cancelDispatch, createDispatch } from "@/ledger/service";
import { itemStockHistory, recordStock, reverseStockEntry, stockOverview } from "@/stock/service";
import { emptyForm, payload, type EntrySource } from "@/components/entry/form-state";
import { postJson } from "@/client/api";
import { cid, freshDb, makeCompany, TODAY } from "./helpers";

let db: Db;
let co: Awaited<ReturnType<typeof makeCompany>>;
const app = { channel: "app", inputMethod: "form" } as const;
beforeEach(async () => {
  db = await freshDb();
  co = await makeCompany(db);
});

/** A time in India, on TODAY unless said otherwise. */
const at = (hhmm: string, date = TODAY) => new Date(`${date}T${hhmm}:00+05:30`);
const staffAt = (now: Date) => ({ ...co.staff, now });
const goodsIn = (qty: number, hhmm: string, date = TODAY) =>
  recordStock(db, staffAt(at(hhmm, date)), { ...app, captureId: cid(), kind: "receipt", date, lines: [{ itemId: co.d4012.id, quantity: qty }] });
const send = (qty: number, hhmm: string, date = TODAY) =>
  createDispatch(db, staffAt(at(hhmm)), { ...app, captureId: cid(), partyId: co.sharma.id, dispatchDate: date, lines: [{ itemId: co.d4012.id, quantity: qty }] });
/** A count made at `counted` that reaches the server at `synced`. */
const count = (qty: number, counted: string | null, synced: string, extra: { countedAt?: string; sentAt?: string } = {}) =>
  recordStock(db, staffAt(at(synced)), {
    ...app,
    captureId: cid(),
    kind: "count",
    date: TODAY,
    lines: [{ itemId: co.d4012.id, quantity: qty }],
    countedAt: counted ? at(counted).toISOString() : undefined,
    ...extra,
  });
const inStock = async () => (await stockOverview(db, co.viewer)).find((r) => r.itemId === co.d4012.id)!.inStock;

describe("a count synced late", () => {
  it.each([
    [100, 0, 8000],
    [95, -500, 7500],
  ])("counted %i at 10:00, 20 sent at 11:00, synced at 14:00", async (counted, change, after) => {
    await goodsIn(100, "09:00");
    await send(20, "11:00");
    const r = await count(counted, "10:00", "14:00");
    expect(r.lines[0]).toMatchObject({ before: 8000, change, after });
    expect(await inStock()).toBe(after);
  });

  it("ignores goods received after the count", async () => {
    await goodsIn(100, "09:00");
    await goodsIn(50, "11:00");
    await count(90, "10:00", "14:00");
    expect(await inStock()).toBe(14000);
  });

  it("includes goods sent on an earlier day even if typed in after the count", async () => {
    await goodsIn(100, "09:00", "2026-10-06");
    await send(20, "11:00", "2026-10-07");
    await count(80, "10:00", "14:00");
    expect(await inStock()).toBe(8000);
  });

  it("a dispatch cancelled or a receipt undone after the count never counted", async () => {
    await goodsIn(100, "09:00");
    const wrong = await goodsIn(7, "09:10");
    const d = await send(30, "09:30");
    await cancelDispatch(db, { ...co.owner, now: at("11:00") }, d.dispatchId, { baseRev: 1 });
    await reverseStockEntry(db, { ...co.owner, now: at("11:00") }, wrong.batchId);
    const r = await count(100, "10:00", "14:00");
    expect(r.lines[0]).toMatchObject({ change: 0 });
  });

  it("does not undo a newer count that synced first", async () => {
    await goodsIn(100, "09:00");
    await count(80, "12:00", "12:00");
    const older = await count(95, "10:00", "14:00");
    expect(older.lines[0]).toMatchObject({ change: 0 });
    expect(await inStock()).toBe(8000);
  });

  it("an earlier late count is used at its counted time by the next one", async () => {
    await goodsIn(100, "09:00");
    await count(95, "10:00", "13:00");
    const r = await count(95, "12:00", "14:00");
    expect(r.lines[0]).toMatchObject({ change: 0 });
  });

  it("corrects for a phone clock that is wrong, using the time the request was sent", async () => {
    await goodsIn(100, "09:00");
    await send(20, "11:00");
    // Phone is 2 hours fast: counted at 10:00 (says 12:00), sent at 14:00 (says 16:00).
    await count(100, "12:00", "14:00", { sentAt: at("16:00").toISOString() });
    expect(await inStock()).toBe(8000);
  });

  it("without a counted time, compares with stock now (older apps)", async () => {
    await goodsIn(100, "09:00");
    await send(20, "11:00");
    await count(100, null, "14:00");
    expect(await inStock()).toBe(10000);
  });

  it("shows the count in history at the time it was counted; rejects a time that is not one", async () => {
    await goodsIn(100, "09:00");
    await count(100, "10:00", "14:00");
    const h = await itemStockHistory(db, co.owner, co.d4012.id);
    expect(h.events.find((e) => e.kind === "count")!.at).toEqual(at("10:00"));
    await expect(count(1, null, "14:00", { countedAt: "yesterday" })).rejects.toMatchObject({ code: "INVALID_DATE" });
  });
});

describe("the phone sends when it counted", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });
  const src: EntrySource = { entryCaptureId: "e", captureId: null, inputMethod: "form", sourceAttachmentId: null, sourceText: null };

  it("stamps a count at submit, or keeps the time it was captured", () => {
    vi.useFakeTimers({ now: at("10:00") });
    expect(payload("count", emptyForm(TODAY), src, false).countedAt).toBe(at("10:00").toISOString());
    expect(payload("count", emptyForm(TODAY), { ...src, countedAt: at("08:00").toISOString() }, false).countedAt).toBe(at("08:00").toISOString());
    expect(payload("receipt", emptyForm(TODAY), src, false)).not.toHaveProperty("countedAt");
  });

  it("adds the time of each send, leaving the counted time alone", async () => {
    vi.useFakeTimers({ now: at("14:00") });
    const fetch = vi.fn(async (_url: string, _init: RequestInit) => new Response('{"ok":false,"code":"X"}'));
    vi.stubGlobal("fetch", fetch);
    await postJson("/api/stock", { countedAt: at("10:00").toISOString() }, { firm: null });
    expect(JSON.parse(fetch.mock.calls[0][1].body as string)).toEqual({ countedAt: at("10:00").toISOString(), sentAt: at("14:00").toISOString() });
  });
});
