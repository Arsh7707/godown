/**
 * No dead ends: whatever goes wrong or is empty, the screen offers a next step.
 *
 * Crashes are real: a database table is renamed for a moment. These tests
 * cause server errors on purpose, so they use the plain Playwright `test`
 * rather than the watchdog fixture that fails on any 5xx.
 */
import { test, expect, type Page } from "@playwright/test";
import postgres from "postgres";
import { ACCESS_CODE, assertLocalDb, DB_URL } from "./env";
import { expectHealthy, stateFile } from "./fixtures";

const db = () => {
  assertLocalDb();
  return postgres(DB_URL, { max: 1, onnotice: () => {} });
};

/** Runs `during` while a table is missing, and always puts it back. */
async function without(table: string, during: (putBack: () => Promise<void>) => Promise<void>) {
  const sql = db();
  let away = false;
  const putBack = async () => {
    if (away) await sql.unsafe(`alter table ${table}_away rename to ${table}`);
    away = false;
  };
  try {
    await sql.unsafe(`alter table ${table} rename to ${table}_away`);
    away = true;
    await during(putBack);
  } finally {
    await putBack();
    await sql.end();
  }
}

const button = (page: Page, name: string | RegExp) => page.getByRole("main").getByRole("button", { name });
const link = (page: Page, name: string | RegExp) => page.getByRole("main").getByRole("link", { name });

test.describe("something breaks", () => {
  test.use({ storageState: stateFile("owner") });

  test("a screen that can't load offers Try again and Home, and Try again recovers", async ({ page }) => {
    await without("stock_movements", async (putBack) => {
      await page.goto("/stock");
      await expect(page.getByText("This screen couldn't open")).toBeVisible();
      await expect(link(page, "Home")).toHaveAttribute("href", "/");
      await expect(page.getByRole("navigation").getByRole("link", { name: "Orders" })).toBeVisible();
      await expectHealthy(page);
      await putBack();
      await button(page, "Try again").click();
      await expect(page.locator('[data-stock-item="D-4012"]')).toBeVisible();
    });
  });

  test("the whole app failing says so in both languages, and recovers", async ({ page }) => {
    // The root layout reads the activity log on every screen.
    await without("audit_log", async (putBack) => {
      await page.goto("/orders");
      await expect(page.getByText("This screen couldn't open")).toBeVisible();
      await expect(page.getByText("यह स्क्रीन नहीं खुली")).toBeVisible();
      await expect(link(page, /Home/)).toBeVisible();
      await expectHealthy(page);
      if (process.env.E2E_SHOTS) await page.screenshot({ path: `${process.env.E2E_SHOTS}/global-error.png` });
      await putBack();
      await button(page, /Try again/).click();
      await expect(page.getByRole("heading", { level: 1, name: "Orders" })).toBeVisible();
    });
  });

  test("a report that can't load can be tried again", async ({ page }) => {
    let fail = true;
    await page.route("**/api/reports?*", (r) => (fail ? r.fulfill({ status: 500, json: { ok: false, code: "UNKNOWN" } }) : r.continue()));
    await page.goto("/reports", { waitUntil: "networkidle" });
    await expect(page.getByRole("alert").filter({ hasText: "Something went wrong" })).toBeVisible();
    fail = false;
    await button(page, "Try again").click();
    await expect(page.getByText("Something went wrong")).toHaveCount(0);
  });
});

test.describe("nothing to show", () => {
  test.use({ storageState: stateFile("owner") });

  for (const path of ["/pending", "/orders", "/stock", "/dispatches", "/manage/clients", "/manage/items"])
    test(`${path}: a search that finds nothing says so and can be cleared`, async ({ page }) => {
      await page.goto(path, { waitUntil: "networkidle" });
      const search = page.getByRole("searchbox").first();
      await search.fill("zzqqxx");
      await expect(page.getByText("Nothing found.")).toBeVisible();
      await button(page, "Show all").click();
      await expect(search).toHaveValue("");
      await expect(page.getByText("Nothing found.")).toHaveCount(0);
    });

  test("a brand-new firm: every empty list has one next step", async ({ browser, baseURL }) => {
    const sql = db();
    const phone = "9000000077";
    try {
      const [co] = await sql`insert into companies (name) values ('E2E Empty') returning id`;
      await sql`insert into users (company_id, phone, name, role, language) values (${co.id}, ${`+91${phone}`}, 'New Owner', 'owner', 'en')`;
    } finally {
      await sql.end();
    }
    const context = await browser.newContext({ baseURL });
    const page = await context.newPage();
    const { devCode } = await (await page.request.post("/api/auth/request", { data: { phone, accessCode: ACCESS_CODE } })).json();
    expect((await (await page.request.post("/api/auth/verify", { data: { phone, code: devCode } })).json()).ok).toBe(true);
    for (const [path, name, href] of [
      ["/pending", "New Order", "/order/new"],
      ["/orders", "New Order", "/order/new"],
      ["/stock", "New product", "/stock/new-product"],
      ["/dispatches", "New dispatch", "/dispatch/new"],
      ["/bills", "Dispatched", "/dispatches"],
      ["/inbox", "New Order", "/order/new"],
    ]) {
      await page.goto(path, { waitUntil: "networkidle" });
      await expect(link(page, name), path).toHaveCount(1);
      await expect(link(page, name), path).toHaveAttribute("href", href);
      await expectHealthy(page);
      if (process.env.E2E_SHOTS) await page.screenshot({ path: `${process.env.E2E_SHOTS}/empty${path.replace("/", "-")}.png` });
    }
    await context.close();
  });
});

test.describe("no internet", () => {
  test.use({ storageState: stateFile("staff") });

  test("every kind of screen says so, and stops saying so", async ({ page, context }) => {
    for (const path of ["/", "/pending", "/stock", "/orders", "/inbox", "/stock/in"]) {
      await page.goto(path, { waitUntil: "networkidle" });
      const note = page.getByRole("status").filter({ hasText: /No internet|Offline/ });
      await expect(note).toHaveCount(0);
      await context.setOffline(true);
      await expect(note, path).toHaveCount(1);
      if (process.env.E2E_SHOTS && path === "/pending") await page.screenshot({ path: `${process.env.E2E_SHOTS}/offline.png` });
      await context.setOffline(false);
      await expect(note, path).toHaveCount(0);
    }
  });
});
