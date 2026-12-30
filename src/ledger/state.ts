/**
 * Loads current ledger state from the append-only tables into the pure
 * domain shapes. "Current" = highest revision of each order / dispatch.
 *
 * The sums (sent per order line, allocated per dispatch line) are done in SQL,
 * and every "which rows" condition is a join or a subquery, never a list of
 * ids, so a long history cannot run into Postgres's parameter limit. Callers
 * that need only part of the ledger say so in the filter.
 */
import { and, asc, eq, gt, gte, inArray, lte, ne, notExists, or, sql, type AnyColumn, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { Db } from "@/db/types";
import {
  allocations,
  companies,
  dispatchLines,
  dispatchRevisions,
  dispatches,
  orderLineVersions,
  orderLines,
  orderRevisions,
  orders,
} from "@/db/schema";
import { toCenti } from "@/lib/qty";
import type { DispatchLineState, LineState } from "./domain";

export interface LedgerState {
  lines: LineState[];
  dispatchLines: DispatchLineState[];
}

export interface StateFilter {
  partyId?: string;
  orderId?: string;
  /** Treat this dispatch as if its current revision did not exist (used when correcting it). */
  excludeDispatchId?: string;
}

export interface LineFilter extends StateFilter {
  /** A screenful of orders. */
  orderIds?: string[];
  orderLineIds?: string[];
  itemIds?: string[];
  /** Only lines with something still to send. */
  openOnly?: boolean;
  /** Order date, inclusive. */
  from?: string;
  to?: string;
}

export interface DispatchFilter {
  partyId?: string;
  excludeDispatchId?: string;
  dispatchLineIds?: string[];
  itemIds?: string[];
  /** Only lines with goods that no order covers. */
  unmatchedOnly?: boolean;
  /** Dispatch date, inclusive. */
  from?: string;
  to?: string;
}

/** One firm, or every firm sharing the godown of `stockId`. */
export type Firms = string | { poolOf: string };

export function inFirms(db: Db, column: AnyColumn, firms: Firms): SQL {
  if (typeof firms === "string") return eq(column, firms);
  return inArray(column, db.select({ id: companies.id }).from(companies).where(or(eq(companies.id, firms.poolOf), eq(companies.stockCompanyId, firms.poolOf))));
}

const newerOrder = alias(orderRevisions, "newer_order_revision");
const newerDispatch = alias(dispatchRevisions, "newer_dispatch_revision");

/** This `order_revisions` row is the order's current one. */
export const isCurrentOrder = (db: Db) =>
  notExists(db.select({ one: sql`1` }).from(newerOrder).where(and(eq(newerOrder.orderId, orderRevisions.orderId), gt(newerOrder.rev, orderRevisions.rev))));

/** This `dispatch_revisions` row is the dispatch's current one. */
export const isCurrentDispatch = (db: Db) =>
  notExists(db.select({ one: sql`1` }).from(newerDispatch).where(and(eq(newerDispatch.dispatchId, dispatchRevisions.dispatchId), gt(newerDispatch.rev, dispatchRevisions.rev))));

export async function currentOrderRevisions(db: Db, companyId: string, orderId?: string, orderDate?: string) {
  return db
    .select()
    .from(orderRevisions)
    .where(
      and(
        eq(orderRevisions.companyId, companyId),
        orderId ? eq(orderRevisions.orderId, orderId) : undefined,
        orderDate ? eq(orderRevisions.orderDate, orderDate) : undefined,
        isCurrentOrder(db),
      ),
    )
    .orderBy(asc(orderRevisions.orderId));
}

export async function currentDispatchRevisions(db: Db, companyId: string, dispatchId?: string, dispatchDate?: string) {
  return db
    .select()
    .from(dispatchRevisions)
    .where(
      and(
        eq(dispatchRevisions.companyId, companyId),
        dispatchId ? eq(dispatchRevisions.dispatchId, dispatchId) : undefined,
        dispatchDate ? eq(dispatchRevisions.dispatchDate, dispatchDate) : undefined,
        isCurrentDispatch(db),
      ),
    )
    .orderBy(asc(dispatchRevisions.dispatchId));
}

/** The dispatch revisions that count: current and not cancelled. */
export function countingDispatches(db: Db, firms: Firms, filter: Pick<DispatchFilter, "partyId" | "excludeDispatchId"> = {}) {
  return and(
    inFirms(db, dispatchRevisions.companyId, firms),
    eq(dispatchRevisions.status, "active"),
    filter.partyId ? eq(dispatchRevisions.partyId, filter.partyId) : undefined,
    filter.excludeDispatchId ? ne(dispatchRevisions.dispatchId, filter.excludeDispatchId) : undefined,
    isCurrentDispatch(db),
  );
}

/** Quantity sent against each order line, from the dispatches that count. */
export function sentByOrderLine(db: Db, firms: Firms, filter: LineFilter = {}) {
  // With a narrow filter, only that part of the allocations is added up.
  const only = filter.orderId
    ? inArray(allocations.orderLineId, db.select({ id: orderLines.id }).from(orderLines).where(eq(orderLines.orderId, filter.orderId)))
    : filter.orderIds
      ? inArray(allocations.orderLineId, db.select({ id: orderLines.id }).from(orderLines).where(inArray(orderLines.orderId, filter.orderIds)))
      : filter.orderLineIds
        ? inArray(allocations.orderLineId, filter.orderLineIds)
        : undefined;
  return db
    .select({ orderLineId: allocations.orderLineId, quantity: sql<string>`sum(${allocations.quantity})`.as("sent_quantity") })
    .from(allocations)
    .innerJoin(dispatchLines, eq(dispatchLines.id, allocations.dispatchLineId))
    .innerJoin(dispatchRevisions, eq(dispatchRevisions.id, dispatchLines.dispatchRevisionId))
    .where(and(countingDispatches(db, firms, filter), only))
    .groupBy(allocations.orderLineId)
    .as("sent");
}

/** Order lines of each order's current revision, with what has been sent against them. */
export async function loadLines(db: Db, companyId: string, filter: LineFilter = {}): Promise<LineState[]> {
  const sent = sentByOrderLine(db, companyId, filter);
  const rows = await db
    .select({
      orderLineId: orderLines.id,
      orderId: orderRevisions.orderId,
      lineNo: orderLines.lineNo,
      partyId: orderRevisions.partyId,
      itemId: orderLineVersions.itemId,
      unit: orderLineVersions.unit,
      orderDate: orderRevisions.orderDate,
      promisedDate: orderRevisions.promisedDate,
      orderCreatedAt: orders.createdAt,
      status: orderRevisions.status,
      ordered: orderLineVersions.quantity,
      dispatched: sent.quantity,
    })
    .from(orderRevisions)
    .innerJoin(orderLineVersions, eq(orderLineVersions.orderRevisionId, orderRevisions.id))
    .innerJoin(orderLines, eq(orderLines.id, orderLineVersions.orderLineId))
    .innerJoin(orders, eq(orders.id, orderRevisions.orderId))
    .leftJoin(sent, eq(sent.orderLineId, orderLines.id))
    .where(
      and(
        eq(orderRevisions.companyId, companyId),
        filter.partyId ? eq(orderRevisions.partyId, filter.partyId) : undefined,
        filter.orderId ? eq(orderRevisions.orderId, filter.orderId) : undefined,
        filter.orderIds ? inArray(orderRevisions.orderId, filter.orderIds) : undefined,
        filter.orderLineIds ? inArray(orderLines.id, filter.orderLineIds) : undefined,
        filter.itemIds ? inArray(orderLineVersions.itemId, filter.itemIds) : undefined,
        filter.from ? gte(orderRevisions.orderDate, filter.from) : undefined,
        filter.to ? lte(orderRevisions.orderDate, filter.to) : undefined,
        filter.openOnly ? and(eq(orderRevisions.status, "open"), sql`${orderLineVersions.quantity} > coalesce(${sent.quantity}, 0)`) : undefined,
        isCurrentOrder(db),
      ),
    )
    .orderBy(asc(orders.createdAt), asc(orders.id), asc(orderLines.lineNo));
  return rows.map((r) => ({ ...r, ordered: toCenti(r.ordered), dispatched: r.dispatched ? toCenti(r.dispatched) : 0 }));
}

/** Lines of each dispatch's current, active revision, with how much of each is allocated to orders. */
export async function loadDispatchLines(db: Db, companyId: string, filter: DispatchFilter = {}): Promise<DispatchLineState[]> {
  const allocated = db
    .select({ dispatchLineId: allocations.dispatchLineId, quantity: sql<string>`sum(${allocations.quantity})`.as("allocated_quantity") })
    .from(allocations)
    .innerJoin(dispatchLines, eq(dispatchLines.id, allocations.dispatchLineId))
    .innerJoin(dispatchRevisions, eq(dispatchRevisions.id, dispatchLines.dispatchRevisionId))
    .where(and(countingDispatches(db, companyId, filter), filter.dispatchLineIds ? inArray(allocations.dispatchLineId, filter.dispatchLineIds) : undefined))
    .groupBy(allocations.dispatchLineId)
    .as("allocated");
  const rows = await db
    .select({
      dispatchLineId: dispatchLines.id,
      dispatchId: dispatchRevisions.dispatchId,
      partyId: dispatchRevisions.partyId,
      itemId: dispatchLines.itemId,
      unit: dispatchLines.unit,
      dispatchDate: dispatchRevisions.dispatchDate,
      dispatchCreatedAt: dispatches.createdAt,
      quantity: dispatchLines.quantity,
      allocated: allocated.quantity,
    })
    .from(dispatchRevisions)
    .innerJoin(dispatchLines, eq(dispatchLines.dispatchRevisionId, dispatchRevisions.id))
    .innerJoin(dispatches, eq(dispatches.id, dispatchRevisions.dispatchId))
    .leftJoin(allocated, eq(allocated.dispatchLineId, dispatchLines.id))
    .where(
      and(
        countingDispatches(db, companyId, filter),
        filter.dispatchLineIds ? inArray(dispatchLines.id, filter.dispatchLineIds) : undefined,
        filter.itemIds ? inArray(dispatchLines.itemId, filter.itemIds) : undefined,
        filter.from ? gte(dispatchRevisions.dispatchDate, filter.from) : undefined,
        filter.to ? lte(dispatchRevisions.dispatchDate, filter.to) : undefined,
        filter.unmatchedOnly ? sql`${dispatchLines.quantity} > coalesce(${allocated.quantity}, 0)` : undefined,
      ),
    )
    .orderBy(asc(dispatches.createdAt), asc(dispatches.id), asc(dispatchLines.id));
  return rows.map((r) => ({ ...r, quantity: toCenti(r.quantity), allocated: r.allocated ? toCenti(r.allocated) : 0 }));
}

export async function loadState(db: Db, companyId: string, filter: StateFilter = {}): Promise<LedgerState> {
  const [lines, dispatched] = await Promise.all([
    loadLines(db, companyId, filter),
    loadDispatchLines(db, companyId, { partyId: filter.partyId, excludeDispatchId: filter.excludeDispatchId }),
  ]);
  return { lines, dispatchLines: dispatched };
}
