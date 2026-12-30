/**
 * Read models for the Pending and Order screens.
 */
import { displayTaxId } from "@/lib/india";
import { and, asc, desc, eq, getTableColumns, inArray, sql } from "drizzle-orm";
import type { Db } from "@/db/types";
import { allocations, dispatchLines, dispatchRevisions, dispatches, orderLines, orderLineVersions, orderRevisions, orders, parties, users } from "@/db/schema";
import { todayIST } from "@/lib/dates";
import { toCenti } from "@/lib/qty";
import { LedgerError } from "@/lib/errors";
import { unitKey, unitLabel } from "@/lib/units";
import { ORDERS_PER_PAGE } from "@/lib/paging";
import { searchList } from "@/lib/search";
import { balance, cancelledQty, daysOld, isOverdue, isPastDue } from "./domain";
import { firmItems, firmParties } from "./names";
import { countingDispatches, currentDispatchRevisions, isCurrentDispatch, isCurrentOrder, loadLines, sentByOrderLine } from "./state";
import { canChange, stockOf, type Ctx } from "./service";

export interface PendingItemRow {
  itemId: string;
  /** The line's packing unit as stored (null = item's own unit); `unit` is what to show. */
  unitCode: string | null;
  itemName: string;
  unit: string;
  ordered: number;
  sent: number;
  balance: number;
}

export interface PendingParty {
  partyId: string;
  partyName: string;
  items: PendingItemRow[];
  oldestDays: number | null;
  overdueLines: number;
}

export interface PendingItem extends PendingItemRow {
  parties: number;
  oldestDays: number | null;
  overdueLines: number;
}

/** Open balances by party (per item; units differ so they are never added across items) and by item. */
export async function pendingOverview(db: Db, ctx: Ctx, opts: { includeSettled?: boolean } = {}) {
  const today = todayIST(ctx.now);
  const [lines, ps, its] = await Promise.all([
    loadLines(db, ctx.companyId, { openOnly: !opts.includeSettled }),
    firmParties(db, ctx.companyId),
    firmItems(db, stockOf(ctx)),
  ]);
  const partyName = new Map(ps.map((p) => [p.id, p.name]));
  const item = new Map(its.map((i) => [i.id, i]));

  const byParty = new Map<string, PendingParty>();
  const byItem = new Map<string, PendingItem & { partySet: Set<string> }>();
  for (const l of lines) {
    const b = balance(l);
    const it = item.get(l.itemId)!;
    const age = b ? daysOld(l, today) : null;
    const overdue = isOverdue(l, today) ? 1 : 0;

    const p = byParty.get(l.partyId) ?? { partyId: l.partyId, partyName: partyName.get(l.partyId) ?? "?", items: [], oldestDays: null, overdueLines: 0 };
    // One row per item AND unit: 20 pcs and 2 dabba are never added together.
    let row = p.items.find((r) => r.itemId === l.itemId && r.unitCode === (l.unit ?? null));
    if (!row) p.items.push((row = { itemId: l.itemId, unitCode: l.unit ?? null, itemName: it.name, unit: unitLabel(l.unit, it.unit), ordered: 0, sent: 0, balance: 0 }));
    row.ordered += l.ordered - cancelledQty(l);
    row.sent += l.dispatched;
    row.balance += b;
    if (age !== null) p.oldestDays = Math.max(p.oldestDays ?? 0, age);
    p.overdueLines += overdue;
    byParty.set(l.partyId, p);

    const k = unitKey(l.itemId, l.unit);
    const i = byItem.get(k) ?? { itemId: l.itemId, unitCode: l.unit ?? null, itemName: it.name, unit: unitLabel(l.unit, it.unit), ordered: 0, sent: 0, balance: 0, parties: 0, oldestDays: null, overdueLines: 0, partySet: new Set<string>() };
    i.ordered += l.ordered - cancelledQty(l);
    i.sent += l.dispatched;
    i.balance += b;
    if (b) i.partySet.add(l.partyId);
    if (age !== null) i.oldestDays = Math.max(i.oldestDays ?? 0, age);
    i.overdueLines += overdue;
    byItem.set(k, i);
  }

  const partiesOut = [...byParty.values()]
    .map((p) => ({ ...p, items: p.items.sort((a, b) => a.itemName.localeCompare(b.itemName) || (a.unitCode ?? "").localeCompare(b.unitCode ?? "")) }))
    .sort((a, b) => b.overdueLines - a.overdueLines || (b.oldestDays ?? -1) - (a.oldestDays ?? -1) || a.partyName.localeCompare(b.partyName));
  const itemsOut: PendingItem[] = [...byItem.values()]
    .map(({ partySet, ...i }) => ({ ...i, parties: partySet.size }))
    .sort((a, b) => a.itemName.localeCompare(b.itemName) || (a.unitCode ?? "").localeCompare(b.unitCode ?? ""));
  return { today, parties: partiesOut, items: itemsOut };
}

/** One party's open orders, oldest first. */
export async function partyOrders(db: Db, ctx: Ctx, partyId: string) {
  const today = todayIST(ctx.now);
  const [party] = await db.select().from(parties).where(and(eq(parties.id, partyId), eq(parties.companyId, ctx.companyId)));
  if (!party) throw new LedgerError("NOT_FOUND", "Party not found");
  const [lines, its] = await Promise.all([loadLines(db, ctx.companyId, { partyId }), firmItems(db, stockOf(ctx))]);
  const item = new Map(its.map((i) => [i.id, i]));
  const ordersById = new Map<string, { orderId: string; orderDate: string; promisedDate: string | null; status: string; daysOld: number; overdue: boolean; lines: (PendingItemRow & { cancelled: number })[] }>();
  for (const l of lines) {
    const o = ordersById.get(l.orderId) ?? { orderId: l.orderId, orderDate: l.orderDate, promisedDate: l.promisedDate, status: l.status, daysOld: daysOld(l, today), overdue: false, lines: [] };
    const it = item.get(l.itemId)!;
    o.lines.push({ itemId: l.itemId, unitCode: l.unit ?? null, itemName: it.name, unit: unitLabel(l.unit, it.unit), ordered: l.ordered, sent: l.dispatched, balance: balance(l), cancelled: cancelledQty(l) });
    o.overdue ||= isOverdue(l, today);
    ordersById.set(l.orderId, o);
  }
  const all = [...ordersById.values()].sort((a, b) => a.orderDate.localeCompare(b.orderDate));
  return {
    party: { id: party.id, name: party.name, city: party.city, state: party.state, taxIdType: party.taxIdType, taxId: displayTaxId(party.taxIdType, party.taxId) },
    open: all.filter((o) => o.lines.some((l) => l.balance > 0)).reverse(),
    closed: all.filter((o) => !o.lines.some((l) => l.balance > 0)).reverse(),
  };
}

export interface OrderListRow {
  orderId: string;
  partyId: string;
  partyName: string;
  orderDate: string;
  promisedDate: string | null;
  cancelled: boolean;
  daysOld: number;
  overdue: boolean;
  lines: (PendingItemRow & { cancelled: number })[];
}

/** Orders, newest first, with each line's ordered / sent / balance. Every order of the firm, or just `orderIds`. */
export async function orderList(db: Db, ctx: Ctx, opts: { orderIds?: string[] } = {}): Promise<OrderListRow[]> {
  if (opts.orderIds && !opts.orderIds.length) return [];
  const today = todayIST(ctx.now);
  const [lines, ps, its] = await Promise.all([
    loadLines(db, ctx.companyId, { orderIds: opts.orderIds }),
    firmParties(db, ctx.companyId),
    firmItems(db, stockOf(ctx)),
  ]);
  const partyName = new Map(ps.map((p) => [p.id, p.name]));
  const item = new Map(its.map((i) => [i.id, i]));
  const byOrder = new Map<string, OrderListRow>();
  // Lines come oldest order first and by line number within an order.
  for (const l of lines) {
    const o = byOrder.get(l.orderId) ?? {
      orderId: l.orderId,
      partyId: l.partyId,
      partyName: partyName.get(l.partyId) ?? "?",
      orderDate: l.orderDate,
      promisedDate: l.promisedDate,
      cancelled: l.status === "cancelled",
      daysOld: daysOld(l, today),
      overdue: false,
      lines: [],
    };
    const it = item.get(l.itemId)!;
    o.lines.push({ itemId: l.itemId, unitCode: l.unit ?? null, itemName: it.name, unit: unitLabel(l.unit, it.unit), ordered: l.ordered, sent: l.dispatched, balance: balance(l), cancelled: cancelledQty(l) });
    o.overdue ||= isOverdue(l, today);
    byOrder.set(l.orderId, o);
  }
  // Newest entered first, so that is the order within a day and party.
  return [...byOrder.values()].reverse().sort((a, b) => b.orderDate.localeCompare(a.orderDate) || a.partyName.localeCompare(b.partyName));
}

interface OrderSummary {
  orderId: string;
  partyId: string;
  partyName: string;
  itemIds: string[];
  orderDate: string;
  daysOld: number;
  status: "open" | "done" | "cancelled";
  overdue: boolean;
}

/** One small row per order (SQL adds up what is left), in list order: what filtering, counting and search need. */
async function orderSummaries(db: Db, ctx: Ctx): Promise<OrderSummary[]> {
  const today = todayIST(ctx.now);
  const sent = sentByOrderLine(db, ctx.companyId);
  const [rows, ps] = await Promise.all([
    db
      .select({
        orderId: orderRevisions.orderId,
        partyId: orderRevisions.partyId,
        orderDate: orderRevisions.orderDate,
        promisedDate: orderRevisions.promisedDate,
        status: orderRevisions.status,
        hasLeft: sql<boolean>`bool_or(${orderLineVersions.quantity} > coalesce(${sent.quantity}, 0))`,
        itemIds: sql<string>`string_agg(${orderLineVersions.itemId}::text, ',')`,
      })
      .from(orderRevisions)
      .innerJoin(orderLineVersions, eq(orderLineVersions.orderRevisionId, orderRevisions.id))
      .innerJoin(orders, eq(orders.id, orderRevisions.orderId))
      .leftJoin(sent, eq(sent.orderLineId, orderLineVersions.orderLineId))
      .where(and(eq(orderRevisions.companyId, ctx.companyId), isCurrentOrder(db)))
      .groupBy(orderRevisions.id, orders.id)
      .orderBy(desc(orderRevisions.orderDate), desc(orders.createdAt), desc(orders.id)),
    firmParties(db, ctx.companyId),
  ]);
  const partyName = new Map(ps.map((p) => [p.id, p.name]));
  return rows
    .map((r) => {
      const left = r.status === "open" && r.hasLeft;
      return {
        orderId: r.orderId,
        partyId: r.partyId,
        partyName: partyName.get(r.partyId) ?? "?",
        itemIds: r.itemIds.split(","),
        orderDate: r.orderDate,
        daysOld: daysOld(r, today),
        status: r.status === "cancelled" ? ("cancelled" as const) : left ? ("open" as const) : ("done" as const),
        overdue: left && isPastDue(r, today),
      };
    })
    .sort((a, b) => b.orderDate.localeCompare(a.orderDate) || a.partyName.localeCompare(b.partyName));
}

/** The full rows for these orders, in the order asked. */
async function orderRows(db: Db, ctx: Ctx, orderIds: string[]) {
  const rows = new Map((await orderList(db, ctx, { orderIds })).map((o) => [o.orderId, o]));
  return orderIds.map((id) => rows.get(id)!);
}

export type OrderFilter = "open" | "done" | "cancelled" | "all";
/** Most rows one request returns (a screen reloading everything it had shown). */
const MAX_ORDERS_PER_REQUEST = 500;

export interface OrderPage {
  orders: OrderListRow[];
  /** How many orders each filter holds, before the search. */
  counts: Record<OrderFilter, number>;
  /** Where the next page starts; null on the last one. */
  nextOffset: number | null;
  filter: OrderFilter;
  q: string;
  itemId?: string;
  itemName?: string;
}

/** One page of the Orders list. The filter and search apply to every order, not only those on screen. */
export async function orderPage(
  db: Db,
  ctx: Ctx,
  opts: { filter?: OrderFilter; q?: string; itemId?: string; offset?: number; limit?: number } = {},
): Promise<OrderPage> {
  const { filter = "open", q = "", itemId, offset = 0 } = opts;
  const limit = Math.min(Math.max(opts.limit ?? ORDERS_PER_PAGE, 1), MAX_ORDERS_PER_REQUEST);
  const [all, its] = await Promise.all([orderSummaries(db, ctx), firmItems(db, stockOf(ctx))]);
  const itemName = new Map(its.map((i) => [i.id, i.name]));
  const scoped = itemId ? all.filter((o) => o.itemIds.includes(itemId)) : all;
  const counts = { open: 0, done: 0, cancelled: 0, all: scoped.length };
  for (const o of scoped) counts[o.status]++;
  const found = searchList(
    filter === "all" ? scoped : scoped.filter((o) => o.status === filter),
    q,
    (o) => [o.partyName, ...o.itemIds.map((id) => itemName.get(id))],
  );
  const end = offset + limit;
  return {
    orders: await orderRows(db, ctx, found.slice(offset, end).map((o) => o.orderId)),
    counts,
    nextOffset: end < found.length ? end : null,
    filter,
    q,
    itemId,
    itemName: itemId && scoped.length ? itemName.get(itemId) : undefined,
  };
}

/** What Home shows about open orders: how many, how many overdue, for how many parties, and the three waiting longest. */
export async function openOrderSummary(db: Db, ctx: Ctx) {
  const open = (await orderSummaries(db, ctx)).filter((o) => o.status === "open");
  const oldest = [...open].sort((a, b) => Number(b.overdue) - Number(a.overdue) || b.daysOld - a.daysOld).slice(0, 3);
  return {
    open: open.length,
    overdue: open.filter((o) => o.overdue).length,
    parties: new Set(open.map((o) => o.partyId)).size,
    oldest: await orderRows(db, ctx, oldest.map((o) => o.orderId)),
  };
}

/** A dispatch's current version, to pre-fill the edit form. */
export async function dispatchForEdit(db: Db, ctx: Ctx, dispatchId: string) {
  const [d] = await db.select().from(dispatches).where(and(eq(dispatches.id, dispatchId), eq(dispatches.companyId, ctx.companyId)));
  if (!d) throw new LedgerError("NOT_FOUND", "Dispatch not found");
  const [cur] = await currentDispatchRevisions(db, ctx.companyId, dispatchId);
  const lines = await db.select().from(dispatchLines).where(eq(dispatchLines.dispatchRevisionId, cur.id));
  return {
    dispatchId,
    rev: cur.rev,
    status: cur.status,
    partyId: cur.partyId,
    dispatchDate: cur.dispatchDate,
    takenBy: cur.takenBy,
    transport: cur.transport,
    lrNumber: cur.lrNumber,
    notes: cur.notes,
    lines: lines.map((l) => ({ itemId: l.itemId, quantity: l.quantity, unit: l.unit })),
    canChange: cur.status === "active" && canChange(ctx, d.createdBy, d.createdAt),
  };
}

export interface TimelineEvent {
  at: Date;
  kind: "created" | "corrected" | "cancelled" | "dispatch";
  by: string;
  date?: string;
  text?: string;
  itemName?: string;
  unit?: string;
  quantity?: number;
  takenBy?: string | null;
  transport?: string | null;
  lrNumber?: string | null;
  dispatchId?: string;
  dispatchRev?: number;
  /** This user may edit/cancel this dispatch. */
  canChange?: boolean;
  /** A correction: what it changed compared with the version before. */
  changes?: OrderChange[];
}

export type OrderChange =
  | { kind: "qty"; itemName: string; unit: string; before: number; after: number }
  | { kind: "added"; itemName: string; unit: string; after: number }
  | { kind: "removed"; itemName: string }
  | { kind: "item"; before: string; after: string }
  | { kind: "promised"; before: string | null; after: string | null }
  | { kind: "date"; before: string; after: string }
  | { kind: "party"; before: string; after: string }
  | { kind: "notes" };

/** An order with its lines and a timeline of what happened to it, and who did it. */
export async function orderDetail(db: Db, ctx: Ctx, orderId: string) {
  const today = todayIST(ctx.now);
  const [order] = await db.select().from(orders).where(and(eq(orders.id, orderId), eq(orders.companyId, ctx.companyId)));
  if (!order) throw new LedgerError("NOT_FOUND", "Order not found");
  const revs = await db.select().from(orderRevisions).where(eq(orderRevisions.orderId, orderId)).orderBy(asc(orderRevisions.rev));
  const cur = revs[revs.length - 1];
  const [lines, [party], its, us] = await Promise.all([
    loadLines(db, ctx.companyId, { orderId }),
    db.select({ id: parties.id, name: parties.name }).from(parties).where(eq(parties.id, cur.partyId)),
    firmItems(db, stockOf(ctx)),
    db.select({ id: users.id, name: users.name }).from(users).where(eq(users.companyId, ctx.companyId)),
  ]);
  const item = new Map(its.map((i) => [i.id, i]));
  const userName = new Map(us.map((u) => [u.id, u.name]));

  // Allocations to this order's lines from current, active dispatch revisions.
  const allocs = await db
    .select({
      quantity: allocations.quantity,
      itemId: dispatchLines.itemId,
      lineUnit: dispatchLines.unit,
      revision: getTableColumns(dispatchRevisions),
      dispatchCreatedBy: dispatches.createdBy,
      dispatchCreatedAt: dispatches.createdAt,
    })
    .from(orderLines)
    .innerJoin(allocations, eq(allocations.orderLineId, orderLines.id))
    .innerJoin(dispatchLines, eq(dispatchLines.id, allocations.dispatchLineId))
    .innerJoin(dispatchRevisions, eq(dispatchRevisions.id, dispatchLines.dispatchRevisionId))
    .innerJoin(dispatches, eq(dispatches.id, dispatchRevisions.dispatchId))
    .where(and(eq(orderLines.orderId, orderId), countingDispatches(db, ctx.companyId)))
    .orderBy(asc(allocations.createdAt), asc(allocations.id));

  // Every version's lines, to say what each correction changed.
  const versions = await db
    .select(getTableColumns(orderLineVersions))
    .from(orderLineVersions)
    .innerJoin(orderRevisions, eq(orderRevisions.id, orderLineVersions.orderRevisionId))
    .where(eq(orderRevisions.orderId, orderId));
  const partyIds = [...new Set(revs.map((r) => r.partyId))];
  const partyName = new Map((partyIds.length > 1 ? await db.select({ id: parties.id, name: parties.name }).from(parties).where(inArray(parties.id, partyIds)) : []).map((p) => [p.id, p.name]));
  const linesOf = (revId: string) => new Map(versions.filter((v) => v.orderRevisionId === revId).map((v) => [v.orderLineId, v]));
  const nameOf = (itemId: string) => item.get(itemId)?.name ?? "?";
  const unitOf = (itemId: string, u: string | null) => unitLabel(u, item.get(itemId)?.unit ?? "");
  const changesBetween = (a: (typeof revs)[number], b: (typeof revs)[number]): OrderChange[] => {
    const out: OrderChange[] = [];
    if (a.partyId !== b.partyId) out.push({ kind: "party", before: partyName.get(a.partyId) ?? "?", after: partyName.get(b.partyId) ?? "?" });
    if (a.orderDate !== b.orderDate) out.push({ kind: "date", before: a.orderDate, after: b.orderDate });
    const before = linesOf(a.id);
    const after = linesOf(b.id);
    for (const [id, v] of after) {
      const p = before.get(id);
      if (!p) out.push({ kind: "added", itemName: nameOf(v.itemId), unit: unitOf(v.itemId, v.unit), after: toCenti(v.quantity) });
      else if (p.itemId !== v.itemId || (p.unit ?? null) !== (v.unit ?? null)) out.push({ kind: "item", before: `${nameOf(p.itemId)} (${unitOf(p.itemId, p.unit)})`, after: `${nameOf(v.itemId)} (${unitOf(v.itemId, v.unit)})` });
      if (p && toCenti(p.quantity) !== toCenti(v.quantity)) out.push({ kind: "qty", itemName: nameOf(v.itemId), unit: unitOf(v.itemId, v.unit), before: toCenti(p.quantity), after: toCenti(v.quantity) });
    }
    for (const [id, p] of before) if (!after.has(id)) out.push({ kind: "removed", itemName: nameOf(p.itemId) });
    if ((a.promisedDate ?? null) !== (b.promisedDate ?? null)) out.push({ kind: "promised", before: a.promisedDate ?? null, after: b.promisedDate ?? null });
    if ((a.notes ?? "") !== (b.notes ?? "")) out.push({ kind: "notes" });
    return out;
  };

  const events: TimelineEvent[] = revs.map((r, i) => {
    const kind = r.rev === 1 ? "created" : r.status === "cancelled" ? "cancelled" : "corrected";
    return {
      at: r.createdAt,
      kind,
      by: userName.get(r.createdBy) ?? "?",
      text: r.reason ?? undefined,
      ...(kind === "corrected" && i > 0 ? { changes: changesBetween(revs[i - 1], r) } : {}),
    };
  });
  for (const a of allocs) {
    const r = a.revision;
    const it = item.get(a.itemId)!;
    events.push({
      at: r.createdAt,
      kind: "dispatch",
      by: userName.get(r.createdBy) ?? "?",
      date: r.dispatchDate,
      itemName: it.name,
      unit: unitLabel(a.lineUnit, it.unit),
      quantity: toCenti(a.quantity),
      takenBy: r.takenBy,
      transport: r.transport,
      lrNumber: r.lrNumber,
      dispatchId: r.dispatchId,
      dispatchRev: r.rev,
      canChange: canChange(ctx, a.dispatchCreatedBy, a.dispatchCreatedAt),
    });
  }
  events.sort((a, b) => a.at.getTime() - b.at.getTime());

  return {
    orderId,
    rev: cur.rev,
    party: party!,
    canChange: cur.status === "open" && canChange(ctx, order.createdBy, order.createdAt),
    status: cur.status,
    orderDate: cur.orderDate,
    promisedDate: cur.promisedDate,
    notes: cur.notes,
    channel: revs[0].channel,
    inputMethod: revs[0].inputMethod,
    createdBy: userName.get(order.createdBy) ?? "?",
    daysOld: daysOld({ orderDate: cur.orderDate }, today),
    overdue: lines.some((l) => isOverdue(l, today)),
    lines: lines
      .sort((a, b) => a.lineNo - b.lineNo)
      .map((l) => ({
        orderLineId: l.orderLineId,
        itemId: l.itemId,
        unitCode: l.unit ?? null,
        itemName: item.get(l.itemId)!.name,
        unit: unitLabel(l.unit, item.get(l.itemId)!.unit),
        ordered: l.ordered,
        sent: l.dispatched,
        balance: balance(l),
        cancelled: cancelledQty(l),
      })),
    events,
  };
}

export interface DispatchSummary {
  dispatchId: string;
  rev: number;
  status: "active" | "cancelled";
  partyId: string;
  partyName: string;
  dispatchDate: string;
  takenBy: string | null;
  transport: string | null;
  lrNumber: string | null;
  notes: string | null;
  createdBy: string;
  createdAt: Date;
  inputMethod: string;
  lines: { itemId: string; unitCode: string | null; itemName: string; unit: string; quantity: number }[];
  /** Part of the dispatch that matched no open order. */
  unmatched: number;
  canChange: boolean;
}

/** Dispatches as they stand now (latest version), newest first. */
export async function dispatchList(
  db: Db,
  ctx: Ctx,
  opts: { partyId?: string; dispatchId?: string; includeCancelled?: boolean; limit?: number } = {},
): Promise<DispatchSummary[]> {
  const revs = await db
    .select()
    .from(dispatchRevisions)
    .where(
      and(
        eq(dispatchRevisions.companyId, ctx.companyId),
        opts.dispatchId ? eq(dispatchRevisions.dispatchId, opts.dispatchId) : undefined,
        opts.partyId ? eq(dispatchRevisions.partyId, opts.partyId) : undefined,
        opts.includeCancelled ? undefined : eq(dispatchRevisions.status, "active"),
        isCurrentDispatch(db),
      ),
    )
    .orderBy(desc(dispatchRevisions.dispatchDate), desc(dispatchRevisions.createdAt))
    .limit(opts.limit ?? 200);
  if (!revs.length) return [];

  const revIds = revs.map((r) => r.id);
  const [lines, heads, ps, its, us] = await Promise.all([
    db.select().from(dispatchLines).where(inArray(dispatchLines.dispatchRevisionId, revIds)),
    db.select().from(dispatches).where(inArray(dispatches.id, revs.map((r) => r.dispatchId))),
    firmParties(db, ctx.companyId),
    firmItems(db, stockOf(ctx)),
    db.select({ id: users.id, name: users.name }).from(users).where(eq(users.companyId, ctx.companyId)),
  ]);
  const allocs = await db
    .select({ dispatchLineId: allocations.dispatchLineId, quantity: allocations.quantity })
    .from(allocations)
    .innerJoin(dispatchLines, eq(dispatchLines.id, allocations.dispatchLineId))
    .where(inArray(dispatchLines.dispatchRevisionId, revIds));
  const allocated = new Map<string, number>();
  for (const a of allocs) allocated.set(a.dispatchLineId, (allocated.get(a.dispatchLineId) ?? 0) + toCenti(a.quantity));
  const head = new Map(heads.map((h) => [h.id, h]));
  const partyName = new Map(ps.map((p) => [p.id, p.name]));
  const item = new Map(its.map((i) => [i.id, i]));
  const userName = new Map(us.map((u) => [u.id, u.name]));

  return revs.map((r) => {
    const h = head.get(r.dispatchId)!;
    const ls = lines.filter((l) => l.dispatchRevisionId === r.id);
    return {
      dispatchId: r.dispatchId,
      rev: r.rev,
      status: r.status,
      partyId: r.partyId,
      partyName: partyName.get(r.partyId) ?? "?",
      dispatchDate: r.dispatchDate,
      takenBy: r.takenBy,
      transport: r.transport,
      lrNumber: r.lrNumber,
      notes: r.notes,
      createdBy: userName.get(h.createdBy) ?? "?",
      createdAt: h.createdAt,
      inputMethod: r.inputMethod,
      lines: ls.map((l) => ({ itemId: l.itemId, unitCode: l.unit, itemName: item.get(l.itemId)?.name ?? "?", unit: unitLabel(l.unit, item.get(l.itemId)?.unit ?? ""), quantity: toCenti(l.quantity) })),
      unmatched: r.status === "active" ? ls.reduce((s, l) => s + toCenti(l.quantity) - (allocated.get(l.id) ?? 0), 0) : 0,
      canChange: r.status === "active" && canChange(ctx, h.createdBy, h.createdAt),
    };
  });
}

/** One dispatch: its lines, which orders they were counted against, and its history. */
export async function dispatchDetail(db: Db, ctx: Ctx, dispatchId: string) {
  const [h] = await db.select().from(dispatches).where(and(eq(dispatches.id, dispatchId), eq(dispatches.companyId, ctx.companyId)));
  if (!h) throw new LedgerError("NOT_FOUND", "Dispatch not found");
  const [summary] = await dispatchList(db, ctx, { dispatchId, includeCancelled: true });
  const revs = await db.select().from(dispatchRevisions).where(eq(dispatchRevisions.dispatchId, dispatchId)).orderBy(asc(dispatchRevisions.rev));
  const cur = revs[revs.length - 1];
  const allocs = await db
    .select({ quantity: allocations.quantity, itemId: dispatchLines.itemId, unit: dispatchLines.unit, orderId: orderLines.orderId, orderDate: orderRevisions.orderDate })
    .from(dispatchLines)
    .innerJoin(allocations, eq(allocations.dispatchLineId, dispatchLines.id))
    .innerJoin(orderLines, eq(orderLines.id, allocations.orderLineId))
    .innerJoin(orderRevisions, and(eq(orderRevisions.orderId, orderLines.orderId), isCurrentOrder(db)))
    .where(eq(dispatchLines.dispatchRevisionId, cur.id))
    .orderBy(asc(allocations.createdAt), asc(allocations.id));
  const us = await db.select({ id: users.id, name: users.name }).from(users).where(eq(users.companyId, ctx.companyId));
  const userName = new Map(us.map((u) => [u.id, u.name]));
  return {
    ...summary,
    goesTo: allocs.map((a) => ({ orderId: a.orderId, orderDate: a.orderDate, itemId: a.itemId, unitCode: a.unit, quantity: toCenti(a.quantity) })),
    history: revs.map((r) => ({ rev: r.rev, status: r.status, by: userName.get(r.createdBy) ?? "?", at: r.createdAt, reason: r.reason })),
  };
}
