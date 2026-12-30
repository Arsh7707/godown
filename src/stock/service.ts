/**
 * Stock: goods in, physical counts and adjustments, recorded as append-only
 * movements. Nothing is stored as "current stock":
 *
 *   in stock = sum(movements) − dispatched (current, active dispatches)
 *   owed     = balance still to send on open orders
 *   free     = in stock − owed          (low-stock alerts use this)
 *
 * A count corrects stock as it was when counted, not when it reached the
 * server (phones send saved counts later): see `stockLevels`' `asOf`.
 *
 * Dispatching more than is in stock is allowed (the user is warned first);
 * stock then shows negative until a count corrects it.
 */
import { randomUUID } from "node:crypto";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { Db } from "@/db/types";
import { companies, dispatchLines, dispatchRevisions, dispatches, items, orderLineVersions, orderRevisions, stockMovements, users } from "@/db/schema";
import { assertEntryDate, todayIST } from "@/lib/dates";
import { LedgerError } from "@/lib/errors";
import { centiToDecimal, toCenti, toPositiveCenti } from "@/lib/qty";
import { firmItems, firmParties } from "@/ledger/names";
import { countingDispatches, inFirms, isCurrentOrder, sentByOrderLine } from "@/ledger/state";
import { assertItems, audit, canChange, lockFirm, resolveUnits, stockOf, type Channel, type Ctx, type InputMethod } from "@/ledger/service";
import { unitKey, unitLabel } from "@/lib/units";

export type StockEntryKind = "receipt" | "count" | "adjustment";

export interface StockEntryInput {
  /** Client id for the whole entry; each line is saved as `${captureId}-${i}`. */
  captureId: string;
  kind: StockEntryKind;
  date: string;
  /** receipt: pieces in (> 0). count: pieces counted (≥ 0). adjustment: signed change (≠ 0). */
  lines: { itemId: string; quantity: string | number; unit?: string | null }[];
  reason?: string | null;
  channel: Channel;
  inputMethod: InputMethod;
  sourceAttachmentId?: string | null;
  sourceText?: string | null;
  /** count: when it was counted (ISO), by the phone's clock. Omitted = now. */
  countedAt?: string | null;
  /** The phone's clock when this request was sent; corrects `countedAt` if that clock is wrong. */
  sentAt?: string | null;
}

export interface StockLevel {
  itemId: string;
  /** null = the item's own unit. Stock is kept per unit, never converted. */
  unit: string | null;
  /** Sum of goods in, counts, adjustments and reversals (centi). */
  movements: number;
  dispatched: number;
  inStock: number;
}

function parseSigned(q: string | number): number {
  const s = String(q).trim();
  const neg = s.startsWith("-");
  const c = toPositiveCenti(neg ? s.slice(1) : s.replace(/^\+/, ""));
  return neg ? -c : c;
}

function parseCount(q: string | number): number {
  const s = String(q).trim();
  return s === "0" || s === "0.0" || s === "0.00" ? 0 : toPositiveCenti(s);
}

/** Firms that share one godown: the stock firm itself plus every firm that uses its stock. Stock firm first. */
export async function poolFirms(db: Db, stockId: string): Promise<{ id: string; name: string }[]> {
  const rows = await db
    .select({ id: companies.id, name: companies.name, stockCompanyId: companies.stockCompanyId })
    .from(companies)
    .where(sql`${companies.id} = ${stockId} or ${companies.stockCompanyId} = ${stockId}`);
  return rows.sort((a, b) => (a.id === stockId ? -1 : b.id === stockId ? 1 : a.name.localeCompare(b.name))).map(({ id, name }) => ({ id, name }));
}

/** The entry a reversal undoes. */
const reversed = alias(stockMovements, "reversed");

/**
 * Was this movement already true at `at`? A reversal goes with the entry it
 * undoes, so an undone entry never counts. Goods dated an earlier day had
 * moved by then even if typed in later; a count speaks only for its own time.
 */
function movedBy(at: Date) {
  return sql`(coalesce(${reversed.countedAt}, ${reversed.createdAt}, ${stockMovements.countedAt}, ${stockMovements.createdAt}) <= ${at.toISOString()}::timestamptz
    or (coalesce(${reversed.kind}, ${stockMovements.kind}) <> 'count' and coalesce(${reversed.entryDate}, ${stockMovements.entryDate}) < ${todayIST(at)}))`;
}

/**
 * Stock per item and unit, keyed by unitKey(itemId, unit). `stockId` is the firm that holds the stock.
 * `asOf` gives the stock as it was at that time, by today's records: cancelled
 * and corrected entries count as they stand now.
 */
export async function stockLevels(db: Db, stockId: string, itemIds?: string[], asOf?: Date): Promise<Map<string, StockLevel>> {
  if (itemIds && !itemIds.length) return new Map();
  const [moves, sent] = await Promise.all([
    db
      .select({ itemId: stockMovements.itemId, unit: stockMovements.unit, total: sql<string>`sum(${stockMovements.quantity})` })
      .from(stockMovements)
      .leftJoin(reversed, eq(reversed.id, stockMovements.reversesId))
      .where(and(eq(stockMovements.companyId, stockId), itemIds ? inArray(stockMovements.itemId, itemIds) : undefined, asOf && movedBy(asOf)))
      .groupBy(stockMovements.itemId, stockMovements.unit),
    // Every firm sharing the godown takes from the same stock.
    db
      .select({ itemId: dispatchLines.itemId, unit: dispatchLines.unit, total: sql<string>`sum(${dispatchLines.quantity})` })
      .from(dispatchRevisions)
      .innerJoin(dispatchLines, eq(dispatchLines.dispatchRevisionId, dispatchRevisions.id))
      .innerJoin(dispatches, eq(dispatches.id, dispatchRevisions.dispatchId))
      .where(
        and(
          countingDispatches(db, { poolOf: stockId }),
          itemIds ? inArray(dispatchLines.itemId, itemIds) : undefined,
          // Milliseconds, as `asOf` has: a dispatch typed in later but dated an earlier day had still gone.
          asOf && sql`not (date_trunc('milliseconds', ${dispatches.createdAt}) > ${asOf.toISOString()}::timestamptz and ${dispatchRevisions.dispatchDate} >= ${todayIST(asOf)})`,
        ),
      )
      .groupBy(dispatchLines.itemId, dispatchLines.unit),
  ]);
  const out = new Map<string, StockLevel>();
  const get = (itemId: string, unit: string | null) => {
    const k = unitKey(itemId, unit);
    let l = out.get(k);
    if (!l) out.set(k, (l = { itemId, unit, movements: 0, dispatched: 0, inStock: 0 }));
    return l;
  };
  for (const m of moves) get(m.itemId, m.unit).movements += signedCenti(String(m.total));
  for (const d of sent) get(d.itemId, d.unit).dispatched += toCenti(String(d.total));
  for (const l of out.values()) l.inStock = l.movements - l.dispatched;
  return out;
}

/** Balance still to send on every firm's orders from this godown, per unitKey. A key with nothing left is still a unit in use. */
async function owedByUnit(db: Db, stockId: string, itemId?: string): Promise<Map<string, number>> {
  const sent = sentByOrderLine(db, { poolOf: stockId });
  const rows = await db
    .select({
      itemId: orderLineVersions.itemId,
      unit: orderLineVersions.unit,
      owed: sql<string>`sum(case when ${orderRevisions.status} = 'cancelled' then 0 else greatest(${orderLineVersions.quantity} - coalesce(${sent.quantity}, 0), 0) end)`,
    })
    .from(orderRevisions)
    .innerJoin(orderLineVersions, eq(orderLineVersions.orderRevisionId, orderRevisions.id))
    .leftJoin(sent, eq(sent.orderLineId, orderLineVersions.orderLineId))
    .where(and(inFirms(db, orderRevisions.companyId, { poolOf: stockId }), itemId ? eq(orderLineVersions.itemId, itemId) : undefined, isCurrentOrder(db)))
    .groupBy(orderLineVersions.itemId, orderLineVersions.unit);
  return new Map(rows.map((r) => [unitKey(r.itemId, r.unit), toCenti(String(r.owed))]));
}

/** When a count was made, by the server's clock; null if the phone didn't say. */
function countTime(input: StockEntryInput, now: Date): Date | null {
  if (input.kind !== "count" || !input.countedAt) return null;
  const counted = Date.parse(input.countedAt);
  if (Number.isNaN(counted)) throw new LedgerError("INVALID_DATE", `Invalid time: ${input.countedAt}`);
  const sent = input.sentAt ? Date.parse(input.sentAt) : NaN;
  const clockError = Number.isNaN(sent) ? 0 : now.getTime() - sent;
  return new Date(Math.min(counted + clockError, now.getTime()));
}

/** Items (by unitKey) counted after `at`: that newer count already settles their stock. */
async function countedSince(db: Db, stockId: string, itemIds: string[], at: Date): Promise<Set<string>> {
  const rows = await db
    .select({ id: stockMovements.id, itemId: stockMovements.itemId, unit: stockMovements.unit, reversesId: stockMovements.reversesId, kind: stockMovements.kind, at: stockMovements.countedAt, createdAt: stockMovements.createdAt })
    .from(stockMovements)
    .where(and(eq(stockMovements.companyId, stockId), inArray(stockMovements.itemId, itemIds)));
  const undone = new Set(rows.map((r) => r.reversesId));
  return new Set(rows.filter((r) => r.kind === "count" && !undone.has(r.id) && (r.at ?? r.createdAt) > at).map((r) => unitKey(r.itemId, r.unit)));
}

export async function recordStock(db: Db, ctx: Ctx, input: StockEntryInput) {
  if (ctx.role !== "owner" && ctx.role !== "staff") throw new LedgerError("FORBIDDEN", "Viewers cannot change stock");
  assertEntryDate(input.date, ctx.now);
  if (!input.lines.length) throw new LedgerError("NO_LINES", "At least one line is required");
  const raw = input.lines.map((l) => ({
    itemId: l.itemId,
    unit: l.unit ?? null,
    q: input.kind === "receipt" ? toPositiveCenti(l.quantity) : input.kind === "count" ? parseCount(l.quantity) : parseSigned(l.quantity),
  }));

  const stockId = stockOf(ctx);
  const countedAt = countTime(input, ctx.now ?? new Date());
  return db.transaction(async (tx) => {
    await lockFirm(tx, ctx);
    const firstId = `${input.captureId}-0`;
    const [dup] = await tx
      .select({ batchId: stockMovements.batchId })
      .from(stockMovements)
      .where(and(eq(stockMovements.companyId, stockId), eq(stockMovements.captureId, firstId)));
    if (dup) return { batchId: dup.batchId, duplicate: true, lines: [] as { itemId: string; unit: string | null; change: number; before: number; after: number }[] };

    await assertItems(tx, stockId, raw.map((p) => p.itemId));
    const parsed = await resolveUnits(tx, stockId, raw);
    const itemIds = [...new Set(parsed.map((p) => p.itemId))];
    const inStock = async (asOf?: Date) => new Map([...(await stockLevels(tx, stockId, itemIds, asOf))].map(([k, v]) => [k, v.inStock]));
    const running = await inStock();
    // A count is compared with the stock at the time it was made.
    const atCount = countedAt ? await inStock(countedAt) : running;
    const newer = countedAt ? await countedSince(tx, stockId, itemIds, countedAt) : new Set<string>();
    const batchId = randomUUID();
    const lines: { itemId: string; unit: string | null; change: number; before: number; after: number }[] = [];

    for (const [i, p] of parsed.entries()) {
      const k = unitKey(p.itemId, p.unit);
      const before = running.get(k) ?? 0;
      const change = input.kind !== "count" ? p.q : newer.has(k) ? 0 : p.q - (atCount.get(k) ?? 0);
      running.set(k, before + change);
      // (The same map when not back-dated; otherwise a repeated line sees this one.)
      if (atCount !== running) atCount.set(k, (atCount.get(k) ?? 0) + change);
      lines.push({ itemId: p.itemId, unit: p.unit, change, before, after: before + change });
      await tx.insert(stockMovements).values({
        companyId: stockId,
        batchId,
        captureId: `${input.captureId}-${i}`,
        itemId: p.itemId,
        unit: p.unit,
        kind: input.kind,
        quantity: centiToDecimal(change),
        counted: input.kind === "count" ? centiToDecimal(p.q) : null,
        countedAt,
        entryDate: input.date,
        reason: input.reason ?? null,
        channel: input.channel,
        inputMethod: input.inputMethod,
        sourceAttachmentId: input.sourceAttachmentId ?? null,
        sourceText: input.sourceText ?? null,
        createdBy: ctx.userId,
        createdAt: ctx.now,
      });
    }
    await audit(tx, ctx, `stock.${input.kind}`, "stock", batchId, {
      date: input.date,
      ...(countedAt ? { countedAt: countedAt.toISOString() } : {}),
      reason: input.reason ?? null,
      inputMethod: input.inputMethod,
      lines: lines.map((l) => ({ itemId: l.itemId, unit: l.unit, change: centiToDecimal(l.change), after: centiToDecimal(l.after) })),
    });
    return { batchId, duplicate: false, lines };
  });
}

/** Undo a stock entry (all its lines) with reversal rows. Owners anytime; staff their own, same day. */
export async function reverseStockEntry(db: Db, ctx: Ctx, batchId: string, reason?: string | null) {
  const stockId = stockOf(ctx);
  return db.transaction(async (tx) => {
    await lockFirm(tx, ctx);
    const rows = await tx.select().from(stockMovements).where(and(eq(stockMovements.companyId, stockId), eq(stockMovements.batchId, batchId)));
    if (!rows.length) throw new LedgerError("NOT_FOUND", "Stock entry not found");
    if (rows.some((r) => r.kind === "reversal")) throw new LedgerError("ALREADY_CANCELLED", "This is itself a reversal");
    const already = await tx
      .select({ id: stockMovements.reversesId })
      .from(stockMovements)
      .where(and(eq(stockMovements.companyId, stockId), inArray(stockMovements.reversesId, rows.map((r) => r.id))));
    if (already.length) throw new LedgerError("ALREADY_CANCELLED", "Already reversed");
    const head = rows[0];
    if (!canChange(ctx, head.createdBy, head.createdAt)) {
      throw new LedgerError(ctx.role === "viewer" ? "FORBIDDEN" : head.createdBy !== ctx.userId ? "NOT_OWN_ENTRY" : "EDIT_WINDOW_CLOSED", "Not allowed");
    }
    const revBatch = randomUUID();
    for (const r of rows) {
      await tx.insert(stockMovements).values({
        companyId: stockId,
        batchId: revBatch,
        captureId: `reverse-${r.id}`,
        itemId: r.itemId,
        unit: r.unit,
        kind: "reversal",
        quantity: centiToDecimal(-signedCenti(r.quantity)),
        entryDate: todayIST(ctx.now),
        reason: reason ?? null,
        reversesId: r.id,
        channel: "app",
        inputMethod: "form",
        createdBy: ctx.userId,
        createdAt: ctx.now,
      });
    }
    await audit(tx, ctx, "stock.reverse", "stock", batchId, { reason: reason ?? null, reversalBatch: revBatch });
    return { batchId: revBatch };
  });
}

const signedCenti = (s: string) => (s.startsWith("-") ? -toCenti(s.slice(1)) : toCenti(s));

export interface StockRow {
  itemId: string;
  /** null = the item's own unit; packing units get their own row. */
  unitCode: string | null;
  name: string;
  product: string;
  variant: string | null;
  unit: string;
  inStock: number;
  owed: number;
  free: number;
  lowLevel: number;
  low: boolean;
}

/**
 * Every item with in stock / owed / free, one row per unit in use (an item
 * with nothing yet shows one row in its own unit). Products stay together.
 */
export async function stockOverview(db: Db, ctx: Ctx, opts: { itemId?: string } = {}): Promise<StockRow[]> {
  const stockId = stockOf(ctx);
  const [all, levels, owed] = await Promise.all([
    firmItems(db, stockId),
    stockLevels(db, stockId, opts.itemId ? [opts.itemId] : undefined),
    owedByUnit(db, stockId, opts.itemId),
  ]);
  const its = all.filter((i) => i.active && (!opts.itemId || i.id === opts.itemId));
  const rows: StockRow[] = [];
  for (const i of its) {
    const units = new Set<string | null>();
    for (const lv of levels.values()) if (lv.itemId === i.id) units.add(lv.unit);
    for (const k of owed.keys()) if (k.startsWith(`${i.id}|`)) units.add(k.slice(i.id.length + 1) || null);
    if (!units.size) units.add(null);
    const lowLevel = toCenti(i.lowStockLevel);
    for (const u of units) {
      const inStock = levels.get(unitKey(i.id, u))?.inStock ?? 0;
      const o = owed.get(unitKey(i.id, u)) ?? 0;
      rows.push({
        itemId: i.id,
        unitCode: u,
        name: i.name,
        product: i.product ?? i.name,
        variant: i.variant,
        unit: unitLabel(u, i.unit),
        inStock,
        owed: o,
        free: inStock - o,
        lowLevel,
        low: inStock - o <= lowLevel,
      });
    }
  }
  return rows.sort((a, b) => a.product.localeCompare(b.product) || (a.variant ?? "").localeCompare(b.variant ?? "") || (a.unitCode ?? "").localeCompare(b.unitCode ?? ""));
}

export interface StockEvent {
  at: Date;
  unit: string;
  date: string;
  kind: StockEntryKind | "reversal" | "dispatch";
  change: number;
  counted?: number | null;
  reason?: string | null;
  by: string;
  batchId?: string;
  dispatchId?: string;
  partyName?: string;
  reversed?: boolean;
  canReverse?: boolean;
}

/** One item's stock card: numbers plus every movement and dispatch, newest first. */
export async function itemStockHistory(db: Db, ctx: Ctx, itemId: string) {
  const stockId = stockOf(ctx);
  const [it] = await db.select().from(items).where(and(eq(items.id, itemId), eq(items.companyId, stockId)));
  if (!it) throw new LedgerError("NOT_FOUND", "Item not found");
  const firms = await poolFirms(db, stockId);
  const [rows, us, unitRows, sent] = await Promise.all([
    db.select().from(stockMovements).where(and(eq(stockMovements.companyId, stockId), eq(stockMovements.itemId, itemId))),
    db.select({ id: users.id, name: users.name }).from(users).where(inArray(users.companyId, firms.map((f) => f.id))),
    stockOverview(db, ctx, { itemId }),
    db
      .select({
        firm: dispatchRevisions.companyId,
        dispatchId: dispatchRevisions.dispatchId,
        partyId: dispatchRevisions.partyId,
        dispatchDate: dispatchRevisions.dispatchDate,
        unit: dispatchLines.unit,
        quantity: dispatchLines.quantity,
        createdAt: dispatches.createdAt,
        createdBy: dispatches.createdBy,
      })
      .from(dispatchRevisions)
      .innerJoin(dispatchLines, eq(dispatchLines.dispatchRevisionId, dispatchRevisions.id))
      .innerJoin(dispatches, eq(dispatches.id, dispatchRevisions.dispatchId))
      .where(and(countingDispatches(db, { poolOf: stockId }), eq(dispatchLines.itemId, itemId)))
      .orderBy(asc(dispatches.createdAt), asc(dispatchLines.id)),
  ]);
  const userName = new Map(us.map((u) => [u.id, u.name]));
  const reversedIds = new Set(rows.map((r) => r.reversesId).filter(Boolean));
  const events: StockEvent[] = rows.map((r) => ({
    at: r.countedAt ?? r.createdAt,
    unit: unitLabel(r.unit, it.unit),
    date: r.entryDate,
    kind: r.kind,
    change: signedCenti(r.quantity),
    counted: r.counted ? toCenti(r.counted) : null,
    reason: r.reason,
    by: userName.get(r.createdBy) ?? "?",
    batchId: r.batchId,
    reversed: reversedIds.has(r.id),
    canReverse: r.kind !== "reversal" && !reversedIds.has(r.id) && canChange(ctx, r.createdBy, r.createdAt),
  }));
  if (sent.length) {
    const partyName = new Map((await firmParties(db, ctx.companyId)).map((p) => [p.id, p.name]));
    const firmName = new Map(firms.map((f) => [f.id, f.name]));
    for (const d of sent) {
      // Another firm's dispatch from the shared godown: show the firm, not its client (and no link into that firm).
      const own = d.firm === ctx.companyId;
      events.push({
        at: d.createdAt,
        unit: unitLabel(d.unit, it.unit),
        date: d.dispatchDate,
        kind: "dispatch",
        change: -toCenti(d.quantity),
        by: userName.get(d.createdBy) ?? "?",
        dispatchId: own ? d.dispatchId : undefined,
        partyName: own ? partyName.get(d.partyId) : `🏢 ${firmName.get(d.firm) ?? "?"}`,
      });
    }
  }
  events.sort((a, b) => b.date.localeCompare(a.date) || b.at.getTime() - a.at.getTime());
  return { item: unitRows.find((o) => o.unitCode === null) ?? unitRows[0], unitRows, events };
}
