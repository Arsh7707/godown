/** One firm's screens never show another firm's rows. */
import { beforeAll, describe, expect, it, vi } from "vitest";
import * as s from "@/db/schema";
import type { Db } from "@/db/types";
import { billDetail, billDraft, billForDispatch, billList, createBill, lastRates } from "@/billing/service";
import { activityLog } from "@/ledger/activity";
import { dayEntries } from "@/ledger/history";
import { dispatchDetail, dispatchForEdit, dispatchList, orderDetail, orderList, partyOrders, pendingOverview } from "@/ledger/queries";
import { createDispatch, createOrder, getPending, type Ctx } from "@/ledger/service";
import { unmatchedOverview } from "@/ledger/unmatched";
import { itemsForManage, partiesForManage } from "@/masters/manage";
import { createItem, createParty } from "@/masters/service";
import { buildReport } from "@/reports/service";
import { itemStockHistory, recordStock, stockLevels, stockOverview } from "@/stock/service";
import { firmBooks } from "@/whatsapp/assistant";
import { draftFor, flaggedDraft, inboxDrafts } from "@/whatsapp/drafts";
import { ingestWebhook } from "@/whatsapp/ingest";
import { messageBody } from "@/whatsapp/simulator";
import { cid, freshDb, makeCompany, TODAY } from "./helpers";

vi.mock("server-only", () => ({}));

let db: Db;

/** A firm with one of everything; `tag` is in every name, so a leak shows. */
async function firm(tag: string, waGroupId: string) {
  const co = await makeCompany(db, `${tag} Firm`);
  const party = await createParty(db, co.owner, { name: `${tag} Party` });
  const item = await createItem(db, co.owner, { name: `${tag} Item`, unit: "pcs" });
  const entry = { channel: "app", inputMethod: "form" } as const;
  const { orderId } = await createOrder(db, co.staff, { ...entry, captureId: cid(), partyId: party.id, orderDate: TODAY, lines: [{ itemId: item.id, quantity: "10" }] });
  // More than ordered, so there is something unmatched too.
  const { dispatchId } = await createDispatch(db, co.staff, { ...entry, captureId: cid(), partyId: party.id, dispatchDate: TODAY, lines: [{ itemId: item.id, quantity: "15" }] });
  const { batchId } = await recordStock(db, co.owner, { ...entry, captureId: cid(), kind: "receipt", date: TODAY, lines: [{ itemId: item.id, quantity: "40" }], reason: `${tag} receipt` });
  const { billId, number } = await createBill(db, co.owner, dispatchId, { kind: "gst", billDate: TODAY, lines: [{ itemId: item.id, name: item.name, quantity: "15", unit: "pcs", rate: "100", gstRate: "5" }] });

  const [group] = await db.insert(s.whatsappGroups).values({ companyId: co.company.id, waGroupId }).returning();
  const message = messageBody({ group: waGroupId, from: "+919800000002", text: `${tag} message` });
  const { newEventIds } = await ingestWebhook(db, message.body);
  const draft = await flaggedDraft(db, { companyId: co.company.id, groupId: group.id, eventId: newEventIds[0], waMessageId: message.id, inputMethod: "text", senderUserId: co.staff.userId, senderPhone: "+919800000002", sourceText: `${tag} message` }, "needs_review");

  const ids = [co.company.id, co.owner.userId, co.staff.userId, party.id, item.id, orderId, dispatchId, batchId, billId, group.id, draft.id];
  return { ...co, party, item, orderId, dispatchId, billId, number, draftId: draft.id, ids };
}

let a: Awaited<ReturnType<typeof firm>>;
let b: Awaited<ReturnType<typeof firm>>;

beforeAll(async () => {
  db = await freshDb();
  a = await firm("Alpha", "120363000000000001@g.us");
  b = await firm("Bravo", "120363000000000002@g.us");
});

/** JSON, with Maps and Sets spelled out so nothing hides in them. */
const dump = (v: unknown) => JSON.stringify(v, (_, x) => (x instanceof Map || x instanceof Set ? [...x] : x));

const lists: [string, (ctx: Ctx) => Promise<unknown>][] = [
  ["pendingOverview", (c) => pendingOverview(db, c, { includeSettled: true })],
  ["getPending", (c) => getPending(db, c)],
  ["orderList", (c) => orderList(db, c)],
  ["dispatchList", (c) => dispatchList(db, c, { includeCancelled: true })],
  ["unmatchedOverview", (c) => unmatchedOverview(db, c)],
  ["dayEntries", (c) => dayEntries(db, c, TODAY)],
  ["activityLog", (c) => activityLog(db, c)],
  ["buildReport", (c) => buildReport(db, c, { from: TODAY, to: TODAY })],
  ["stockOverview", (c) => stockOverview(db, c)],
  ["stockLevels", (c) => stockLevels(db, c.companyId)],
  ["billList", (c) => billList(db, c)],
  ["partiesForManage", (c) => partiesForManage(db, c)],
  ["itemsForManage", (c) => itemsForManage(db, c)],
  ["inboxDrafts", (c) => inboxDrafts(db, c.companyId)],
  ["firmBooks", (c) => firmBooks(db, c)],
];

describe("cross-firm isolation", () => {
  it.each(lists)("%s shows only the firm's own rows", async (_, read) => {
    const out = dump(await read(a.owner));
    // The same read for the other firm has something in it, so the check isn't empty.
    expect(dump(await read(b.owner))).toMatch(new RegExp(`Bravo|${b.ids.join("|")}`));
    expect(out).toMatch(new RegExp(`Alpha|${a.ids.join("|")}`));
    expect(out).not.toContain("Bravo");
    for (const id of b.ids) expect(out).not.toContain(id);
  });

  it("asking for the other firm's record by id finds nothing", async () => {
    const notFound = { code: "NOT_FOUND" };
    await expect(partyOrders(db, a.owner, b.party.id)).rejects.toMatchObject(notFound);
    await expect(orderDetail(db, a.owner, b.orderId)).rejects.toMatchObject(notFound);
    await expect(dispatchDetail(db, a.owner, b.dispatchId)).rejects.toMatchObject(notFound);
    await expect(dispatchForEdit(db, a.owner, b.dispatchId)).rejects.toMatchObject(notFound);
    await expect(itemStockHistory(db, a.owner, b.item.id)).rejects.toMatchObject(notFound);
    await expect(billDetail(db, a.owner, b.billId)).rejects.toMatchObject(notFound);
    await expect(billDraft(db, a.owner, b.dispatchId)).rejects.toMatchObject(notFound);
    expect(await billForDispatch(db, a.owner, b.dispatchId)).toBeNull();
    expect(await dispatchList(db, a.owner, { dispatchId: b.dispatchId })).toEqual([]);
    expect(await dispatchList(db, a.owner, { partyId: b.party.id })).toEqual([]);
    expect(await billList(db, a.owner, { partyId: b.party.id })).toEqual([]);
    expect(await lastRates(db, a.owner, b.party.id, [b.item.id])).toEqual(new Map());
    expect(await draftFor(db, a.company.id, b.draftId)).toBeNull();
  });
});
