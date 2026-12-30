/** A long Orders list comes 50 at a time; search and filters still cover every order. */
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import * as s from "../src/db/schema";
import type { Db } from "../src/db/types";
import { createOrder } from "../src/ledger/service";
import { createItem, createParty } from "../src/masters/service";
import { todayIST, addDays } from "../src/lib/dates";
import { ACCESS_CODE, assertLocalDb, DB_URL } from "./env";
import { test, expect } from "./fixtures";

test("Orders shows 50, then more, and searches all of them", async ({ browser, baseURL }) => {
  assertLocalDb();
  const sql = postgres(DB_URL, { max: 1, onnotice: () => {} });
  const phone = "9000000088";
  try {
    const db = drizzle(sql, { schema: s }) as unknown as Db;
    const [co] = await db.insert(s.companies).values({ name: "E2E Busy" }).returning();
    const [u] = await db.insert(s.users).values({ companyId: co.id, phone: `+91${phone}`, name: "Busy Owner", role: "owner", language: "en" }).returning();
    const owner = { companyId: co.id, userId: u.id, role: "owner" as const };
    const many = await createParty(db, owner, { name: "Anand Stores" });
    const old = await createParty(db, owner, { name: "Zaveri Silks" });
    const item = await createItem(db, owner, { name: "Plain Cloth", unit: "pcs" });
    const order = (i: number, partyId: string, daysAgo: number) =>
      createOrder(db, owner, { channel: "app", inputMethod: "form", captureId: `busy-${i}`, partyId, orderDate: addDays(todayIST(), -daysAgo), lines: [{ itemId: item.id, quantity: 1 }] });
    await order(0, old.id, 30);
    for (let i = 1; i <= 60; i++) await order(i, many.id, 1);
  } finally {
    await sql.end();
  }

  const context = await browser.newContext({ baseURL });
  const page = await context.newPage();
  const { devCode } = await (await page.request.post("/api/auth/request", { data: { phone, accessCode: ACCESS_CODE } })).json();
  expect((await (await page.request.post("/api/auth/verify", { data: { phone, code: devCode } })).json()).ok).toBe(true);

  await page.goto("/orders", { waitUntil: "networkidle" });
  const rows = page.getByRole("main").getByRole("listitem");
  const more = page.getByRole("button", { name: "Show more" });
  await expect(rows).toHaveCount(50);
  await expect(page.getByRole("button", { name: "Open · 61" })).toBeVisible();

  await more.click();
  await expect(rows).toHaveCount(61);
  await expect(more).toHaveCount(0);

  // Only the oldest order is this party's: it was not on the first page.
  await page.getByRole("searchbox").fill("zaveri");
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toContainText("Zaveri Silks");

  await page.getByRole("searchbox").fill("");
  await expect(rows).toHaveCount(50);
  await context.close();
});
