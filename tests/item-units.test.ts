/**
 * An item's own unit is a short word as people say it ("pcs", "नग", "ਬੋਰਾ"),
 * never an id, a number or a sentence. Anything else used to be saved as-is and
 * then shown on every stock screen (it is what kept failing the nightly design audit).
 */
import { beforeEach, describe, expect, it } from "vitest";
import type { Db } from "@/db/types";
import { createItem, createProduct } from "@/masters/service";
import { updateItem } from "@/masters/manage";
import { planItems } from "@/import/plan";
import type { Row } from "@/import/columns";
import { isItemUnit } from "@/lib/units";
import { freshDb, makeCompany } from "./helpers";

describe("isItemUnit", () => {
  it.each(["pcs", "meter", "kg", "thaan", "dabba", "Pcs.", "set", "roll", "नग", "डिब्बा", "ਬੋਰਾ", "ਮੀਟਰ", "  mtr  "])("accepts %s", (u) => {
    expect(isItemUnit(u)).toBe(true);
  });
  it.each(["", "   ", "7359743e-ab12-4c1d", "12", "pcs2", "a very long unit", "<b>", "pcs; drop", "😀"])("rejects %j", (u) => {
    expect(isItemUnit(u)).toBe(false);
  });
});

describe("saving an item's unit", () => {
  let db: Db;
  let co: Awaited<ReturnType<typeof makeCompany>>;
  beforeEach(async () => {
    db = await freshDb();
    co = await makeCompany(db);
  });

  it("new items refuse an id-like unit and keep a real one", async () => {
    await expect(createItem(db, co.owner, { name: "Probe A", unit: "7359743e-ab12-4c1d" })).rejects.toMatchObject({ code: "INVALID_UNIT" });
    await expect(createProduct(db, co.owner, { name: "Probe B", unit: "12" })).rejects.toMatchObject({ code: "INVALID_UNIT" });
    const ok = await createItem(db, co.owner, { name: "Probe C", unit: " ਬੋਰਾ " });
    expect(ok.unit).toBe("ਬੋਰਾ");
  });

  it("changing an unused item's unit refuses junk", async () => {
    const it0 = await createItem(db, co.owner, { name: "Probe D", unit: "pcs" });
    await expect(updateItem(db, co.owner, it0.id, { unit: "a8f3e9c1" })).rejects.toMatchObject({ code: "INVALID_UNIT" });
  });

  it("an imported row with a junk unit is an error row, not a new item", async () => {
    const rows: Row[] = [
      { rowNo: 2, item: "Probe E", unit: "9f86d081884c", qty: "1" },
      { rowNo: 3, item: "Probe F", unit: "dabba", qty: "1" },
    ] as Row[];
    const plan = await planItems(db, co.owner, rows, { stockMode: "none" });
    expect(plan.rows.find((r) => r.rows.includes(2))).toMatchObject({ status: "error", error: "INVALID_UNIT" });
    expect(plan.rows.find((r) => r.rows.includes(3))?.status).toBe("new");
  });
});
