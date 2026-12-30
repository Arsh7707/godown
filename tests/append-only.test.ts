/**
 * What the database itself refuses: changing or removing ledger and bill rows,
 * and giving one bill number to two bills. Drizzle's schema doesn't describe
 * triggers, so only these tests notice if one goes missing.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import * as s from "@/db/schema";
import type { Db } from "@/db/types";
import { createBill, reviseBill, type BillInput } from "@/billing/service";
import { createDispatch, createOrder } from "@/ledger/service";
import { ingestWebhook } from "@/whatsapp/ingest";
import { cid, freshDb, makeCompany, TODAY } from "./helpers";

const APPEND_ONLY = [
  "orders",
  "order_revisions",
  "order_lines",
  "order_line_versions",
  "dispatches",
  "dispatch_revisions",
  "dispatch_lines",
  "allocations",
  "stock_movements",
  "audit_log",
  "whatsapp_webhooks",
  "bills",
  "bill_revisions",
  "bill_lines",
];

const rowsOf = async <T>(db: Db, query: ReturnType<typeof sql>) => ((await db.execute(query)) as unknown as { rows: T[] }).rows;

/** Why the database refused, or "succeeded". */
const refusal = (p: Promise<unknown>) =>
  p.then(
    () => "succeeded",
    (e: { cause?: { message?: string }; message: string }) => e.cause?.message ?? e.message,
  );

const bill: BillInput = { kind: "gst", billDate: TODAY, lines: [{ itemId: null, name: "D-4012", quantity: "5", unit: "pcs", rate: "450", gstRate: "5" }] };

let db: Db;
let co: Awaited<ReturnType<typeof makeCompany>>;
let billId: string;
let number: string;

const send = async () =>
  (await createDispatch(db, co.staff, { captureId: cid(), partyId: co.sharma.id, dispatchDate: TODAY, lines: [{ itemId: co.d4012.id, quantity: "5" }], channel: "app", inputMethod: "form" })).dispatchId;

beforeAll(async () => {
  db = await freshDb();
  co = await makeCompany(db);
  await createOrder(db, co.staff, { captureId: cid(), partyId: co.sharma.id, orderDate: TODAY, lines: [{ itemId: co.d4012.id, quantity: "20" }], channel: "app", inputMethod: "form" });
  ({ billId, number } = await createBill(db, co.owner, await send(), bill));
  await db.insert(s.stockMovements).values({ companyId: co.company.id, batchId: crypto.randomUUID(), captureId: cid(), itemId: co.d4012.id, kind: "receipt", quantity: "10", entryDate: TODAY, channel: "app", inputMethod: "form", createdBy: co.owner.userId });
  await ingestWebhook(db, { entry: [] });
});

describe("append-only tables", () => {
  it.each(APPEND_ONLY)("%s refuses UPDATE, DELETE and TRUNCATE", async (name) => {
    const t = sql.identifier(name);
    // Row triggers only fire on rows, so an empty table would prove nothing.
    const [{ n }] = await rowsOf<{ n: number }>(db, sql`select count(*)::int as n from ${t}`);
    expect(n).toBeGreaterThan(0);
    expect(await refusal(db.execute(sql`update ${t} set id = id`))).toContain(`${name} is append-only (UPDATE rejected)`);
    expect(await refusal(db.execute(sql`delete from ${t}`))).toContain(`${name} is append-only (DELETE rejected)`);
    // CASCADE, or a foreign key refuses before the trigger is asked.
    expect(await refusal(db.execute(sql`truncate ${t} cascade`))).toMatch(/is append-only \(TRUNCATE rejected\)/);
  });

  it("every table with the trigger is in the list above", async () => {
    const rows = await rowsOf<{ name: string }>(
      db,
      sql`select distinct c.relname as name from pg_trigger t join pg_class c on c.oid = t.tgrelid join pg_proc p on p.oid = t.tgfoid
          where p.proname = 'reject_ledger_mutation' and t.tgname = c.relname || '_append_only'`,
    );
    expect(rows.map((r) => r.name).sort()).toEqual([...APPEND_ONLY].sort());
  });
});

describe("bill counters", () => {
  it("count up, but can't be removed", async () => {
    await createBill(db, co.owner, await send(), bill);
    expect(await refusal(db.execute(sql`delete from bill_counters`))).toContain("bill_counters is append-only (DELETE rejected)");
    expect(await refusal(db.execute(sql`truncate bill_counters`))).toContain("bill_counters is append-only (TRUNCATE rejected)");
  });
});

describe("bill numbers", () => {
  const copy = async (to: { billId: string; companyId: string; rev: number }) => {
    const [r] = await db.select().from(s.billRevisions).limit(1);
    return db.insert(s.billRevisions).values({ ...r, ...to, number, id: undefined });
  };

  it("a bill keeps its number over revisions, and no other bill in the firm can take it", async () => {
    await expect(reviseBill(db, co.owner, billId, { ...bill, baseRev: 1 })).resolves.toMatchObject({ rev: 2, number });
    const [other] = await db.insert(s.bills).values({ companyId: co.company.id, dispatchId: await send(), shareToken: cid(), createdBy: co.owner.userId }).returning();
    expect(await refusal(copy({ billId: other.id, companyId: co.company.id, rev: 1 }))).toContain(`bill number ${number} is already used`);
  });

  it("another firm can use the same number", async () => {
    const b = await makeCompany(db, "Test Textiles");
    const d = await createDispatch(db, b.staff, { captureId: cid(), partyId: b.sharma.id, dispatchDate: TODAY, lines: [{ itemId: b.d4012.id, quantity: "5" }], channel: "app", inputMethod: "form" });
    expect((await createBill(db, b.owner, d.dispatchId, bill)).number).toBe(number);
  });
});
