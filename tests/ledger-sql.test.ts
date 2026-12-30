/**
 * The ledger sums are done in SQL: these check the SQL answers against the
 * ledger rules (current revision only, cancelled entries, shared godown), that
 * filtered reads agree with full ones, that no query grows its parameter list
 * with the firm's history, and the paged Orders list.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import * as schema from "@/db/schema";
import type { Db } from "@/db/types";
import { balance, unmatched } from "@/ledger/domain";
import { loadDispatchLines, loadLines, loadState } from "@/ledger/state";
import { cancelDispatch, cancelOrder, correctDispatch, correctOrder, createDispatch, createOrder } from "@/ledger/service";
import { openOrderSummary, orderDetail, orderList, orderPage } from "@/ledger/queries";
import { unmatchedCount } from "@/ledger/unmatched";
import { recordStock, stockLevels, stockOverview } from "@/stock/service";
import { buildReport } from "@/reports/service";
import { createItem, createParty } from "@/masters/service";
import { unitKey } from "@/lib/units";
import { cid, freshDb, makeCompany, NOW, TODAY } from "./helpers";

let db: Db;
let co: Awaited<ReturnType<typeof makeCompany>>;
const src = { channel: "app", inputMethod: "form" } as const;

beforeEach(async () => {
  db = await freshDb();
  co = await makeCompany(db);
});

const order = (quantity: number, o: { itemId?: string; partyId?: string; orderDate?: string } = {}) =>
  createOrder(db, co.owner, { ...src, captureId: cid(), partyId: o.partyId ?? co.sharma.id, orderDate: o.orderDate ?? TODAY, lines: [{ itemId: o.itemId ?? co.d4012.id, quantity }] });
const send = (quantity: number, o: { itemId?: string; partyId?: string; dispatchDate?: string } = {}) =>
  createDispatch(db, co.owner, { ...src, captureId: cid(), partyId: o.partyId ?? co.sharma.id, dispatchDate: o.dispatchDate ?? TODAY, lines: [{ itemId: o.itemId ?? co.d4012.id, quantity }] });
const receive = (quantity: number, itemId = co.d4012.id) =>
  recordStock(db, co.owner, { ...src, captureId: cid(), kind: "receipt", date: TODAY, lines: [{ itemId, quantity }] });

describe("SQL sums follow the current revisions", () => {
  it("a corrected then cancelled dispatch gives its quantity back", async () => {
    await receive(100);
    await order(30);
    const d = await send(10);
    await correctDispatch(db, co.owner, d.dispatchId, { ...src, baseRev: 1, partyId: co.sharma.id, dispatchDate: TODAY, lines: [{ itemId: co.d4012.id, quantity: 40 }] });
    let st = await loadState(db, co.owner.companyId);
    expect(st.lines.map((l) => [l.ordered, l.dispatched])).toEqual([[3000, 3000]]);
    expect(st.dispatchLines.map((l) => [l.quantity, l.allocated])).toEqual([[4000, 3000]]);
    expect((await stockLevels(db, co.owner.companyId)).get(unitKey(co.d4012.id, null))).toMatchObject({ movements: 10000, dispatched: 4000, inStock: 6000 });

    await cancelDispatch(db, co.owner, d.dispatchId, { baseRev: 2 });
    st = await loadState(db, co.owner.companyId);
    expect(st.lines.map((l) => [l.ordered, l.dispatched])).toEqual([[3000, 0]]);
    expect(st.dispatchLines).toEqual([]);
    expect((await stockLevels(db, co.owner.companyId)).get(unitKey(co.d4012.id, null))).toMatchObject({ dispatched: 0, inStock: 10000 });
  });

  it("an order moved to another party is only that party's, with the new quantity", async () => {
    const o = await order(30);
    const [line] = (await loadLines(db, co.owner.companyId)).map((l) => l);
    await correctOrder(db, co.owner, o.orderId, { baseRev: 1, partyId: co.gupta.id, orderDate: TODAY, lines: [{ orderLineId: line.orderLineId, itemId: co.d4012.id, quantity: 8 }] });
    expect(await loadLines(db, co.owner.companyId, { partyId: co.sharma.id })).toEqual([]);
    expect((await loadLines(db, co.owner.companyId, { partyId: co.gupta.id })).map((l) => l.ordered)).toEqual([800]);
  });

  it("filtered reads are the same rows a full read would give", async () => {
    const a = await order(10, { orderDate: "2026-10-01" });
    await order(5, { itemId: co.cotton.id, partyId: co.gupta.id });
    const c = await order(7);
    await send(12);
    await send(3, { itemId: co.cotton.id });
    await cancelOrder(db, co.owner, c.orderId, { baseRev: 1 });

    const all = await loadState(db, co.owner.companyId);
    const open = await loadLines(db, co.owner.companyId, { openOnly: true });
    expect(open).toEqual(all.lines.filter((l) => balance(l) > 0));
    expect(await loadLines(db, co.owner.companyId, { orderId: a.orderId })).toEqual(all.lines.filter((l) => l.orderId === a.orderId));
    expect(await loadLines(db, co.owner.companyId, { itemIds: [co.cotton.id] })).toEqual(all.lines.filter((l) => l.itemId === co.cotton.id));
    expect(await loadDispatchLines(db, co.owner.companyId, { unmatchedOnly: true })).toEqual(all.dispatchLines.filter((d) => unmatched(d) > 0));
    expect((await unmatchedCount(db, co.owner.companyId)).lines).toBe(all.dispatchLines.filter((d) => unmatched(d) > 0).length);
    expect((await loadState(db, co.owner.companyId, { partyId: co.gupta.id })).dispatchLines).toEqual([]);
  });

  it("a shared godown adds up both firms, and only their own", async () => {
    const [fab] = await db.insert(schema.companies).values({ name: "Fab", stockCompanyId: co.company.id }).returning();
    const [u] = await db.insert(schema.users).values({ companyId: fab.id, phone: "+919800000009", name: "F", role: "owner" }).returning();
    const fabOwner = { companyId: fab.id, userId: u.id, role: "owner" as const, stockId: co.company.id, now: NOW };
    const mehta = await createParty(db, fabOwner, { name: "Mehta" });
    await receive(100);
    await order(20);
    await send(5);
    await createOrder(db, fabOwner, { ...src, captureId: cid(), partyId: mehta.id, orderDate: TODAY, lines: [{ itemId: co.d4012.id, quantity: 9 }] });
    await createDispatch(db, fabOwner, { ...src, captureId: cid(), partyId: mehta.id, dispatchDate: TODAY, lines: [{ itemId: co.d4012.id, quantity: 4 }] });

    const other = await makeCompany(db, "Elsewhere");
    await createOrder(db, other.owner, { ...src, captureId: cid(), partyId: other.sharma.id, orderDate: TODAY, lines: [{ itemId: other.d4012.id, quantity: 99 }] });

    const row = (await stockOverview(db, co.owner)).find((r) => r.itemId === co.d4012.id)!;
    expect(row).toMatchObject({ inStock: 9100, owed: 2000, free: 7100 });
  });

  it("stock as it was at an earlier time leaves out later dispatches dated that day", async () => {
    await receive(50);
    await send(5);
    const past = new Date(Date.now() - 86_400_000 * 3650);
    const levels = await stockLevels(db, co.owner.companyId, [co.d4012.id], past);
    expect(levels.get(unitKey(co.d4012.id, null))?.dispatched ?? 0).toBe(0);
  });

  it("reports and order pages read the same numbers", async () => {
    const o = await order(30, { orderDate: "2026-10-01" });
    await send(12);
    const r = await buildReport(db, co.owner, { from: "2026-10-01", to: TODAY });
    expect(r.orders.byItem.map((i) => [i.ordered, i.sent, i.pending])).toEqual([[3000, 1200, 1800]]);
    expect(r.pending.byItem.map((i) => i.pending)).toEqual([1800]);
    expect((await orderDetail(db, co.owner, o.orderId)).events.filter((e) => e.kind === "dispatch").map((e) => e.quantity)).toEqual([1200]);
  });
});

describe("no query grows with the firm's history", () => {
  it("never binds a parameter per order or dispatch", async () => {
    let most = 0;
    const logged = drizzle(new PGlite(), { schema, logger: { logQuery: (_q, params) => void (most = Math.max(most, params.length)) } });
    await migrate(logged, { migrationsFolder: "drizzle" });
    db = logged as unknown as Db;
    co = await makeCompany(db);
    for (let i = 0; i < 40; i++) await order(2);
    for (let i = 0; i < 40; i++) await send(1);
    most = 0;
    await loadState(db, co.owner.companyId);
    await stockOverview(db, co.owner);
    await buildReport(db, co.owner, { from: "2026-10-01", to: TODAY });
    await unmatchedCount(db, co.owner.companyId);
    await openOrderSummary(db, co.owner);
    expect(most).toBeGreaterThan(0);
    expect(most).toBeLessThan(20);
  });
});

describe("Orders, a page at a time", () => {
  // Six open orders (one of them for a party whose order is on the last page), one sent in full, one cancelled.
  async function eight() {
    const zed = await createParty(db, co.owner, { name: "Zaveri Silks" });
    const velvet = await createItem(db, co.owner, { name: "Velvet", unit: "meter" });
    const done = await order(1, { itemId: co.cotton.id, orderDate: "2026-09-01" });
    await send(1, { itemId: co.cotton.id });
    const gone = await order(3, { orderDate: "2026-09-02" });
    await cancelOrder(db, co.owner, gone.orderId, { baseRev: 1 });
    const open: string[] = [];
    for (let day = 8; day >= 4; day--) open.push((await order(2, { orderDate: `2026-10-0${day}` })).orderId);
    const last = await order(4, { partyId: zed.id, itemId: velvet.id, orderDate: "2026-09-03" });
    open.push(last.orderId);
    return { open, done: done.orderId, gone: gone.orderId, last: last.orderId, velvet };
  }

  it("pages newest first, with counts for the whole list", async () => {
    const w = await eight();
    const first = await orderPage(db, co.viewer, { limit: 4 });
    expect(first.orders.map((o) => o.orderId)).toEqual(w.open.slice(0, 4));
    expect(first).toMatchObject({ counts: { open: 6, done: 1, cancelled: 1, all: 8 }, nextOffset: 4, filter: "open", q: "" });
    const second = await orderPage(db, co.viewer, { limit: 4, offset: first.nextOffset! });
    expect(second.orders.map((o) => o.orderId)).toEqual(w.open.slice(4));
    expect(second.nextOffset).toBeNull();
    expect((await orderPage(db, co.viewer, { filter: "done" })).orders.map((o) => o.orderId)).toEqual([w.done]);
    expect((await orderPage(db, co.viewer, { filter: "cancelled" })).orders.map((o) => o.orderId)).toEqual([w.gone]);
    expect((await orderPage(db, co.viewer, { filter: "all" })).orders).toEqual(await orderList(db, co.viewer));
  });

  it("is 50 a page unless asked", async () => {
    for (let i = 0; i < 51; i++) await order(1);
    const p = await orderPage(db, co.viewer);
    expect([p.orders.length, p.nextOffset]).toEqual([50, 50]);
  });

  it("searches every order, not just the first page, in either script", async () => {
    const w = await eight();
    for (const q of ["Zaveri", "velvet", "ज़वेरी"]) {
      expect((await orderPage(db, co.viewer, { q, limit: 2 })).orders.map((o) => o.orderId), q).toEqual([w.last]);
    }
    expect((await orderPage(db, co.viewer, { q: "zzqqxx" })).orders).toEqual([]);
  });

  it("narrows to one item, counts included", async () => {
    const w = await eight();
    const p = await orderPage(db, co.viewer, { itemId: w.velvet.id });
    expect(p).toMatchObject({ itemName: "Velvet", counts: { open: 1, done: 0, cancelled: 0, all: 1 } });
    expect(p.orders.map((o) => o.orderId)).toEqual([w.last]);
  });

  it("Home's numbers come from all orders, with the three waiting longest", async () => {
    const w = await eight();
    const s = await openOrderSummary(db, co.viewer);
    expect(s).toMatchObject({ open: 6, overdue: 1, parties: 2 });
    expect(s.oldest.map((o) => o.orderId)).toEqual([w.last, w.open[4], w.open[3]]);
  });

  it("another firm sees none of it", async () => {
    await eight();
    const other = await makeCompany(db, "Elsewhere");
    expect((await orderPage(db, other.owner, { filter: "all" })).counts.all).toBe(0);
    expect((await openOrderSummary(db, other.owner)).open).toBe(0);
  });
});
