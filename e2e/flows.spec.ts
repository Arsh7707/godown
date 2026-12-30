/**
 * Real work done through the screens, like a person would, checking the
 * numbers every screen shows after each step: login, order, dispatch,
 * sending more than is in stock, a stock count, offline saving, and the
 * owner's reports. Runs in order on one database, so each step builds on the last.
 */
import { readFileSync } from "node:fs";
import type { Page } from "@playwright/test";
import { test, expect, expectHealthy, stateFile } from "./fixtures";
import { ACCESS_CODE, PHONES, SEED_FILE } from "./env";
import { todayIST } from "../src/lib/dates";

test.describe.configure({ mode: "serial" });

/** In stock, owed and free for one item, as the Stock screen shows them. */
async function stockRow(page: Page, item: string) {
  await page.goto("/stock", { waitUntil: "networkidle" });
  const row = page.locator(`[data-stock-item="${item}"]`);
  const text = (await row.innerText()).replace(/\s+/g, " ");
  const num = async (k: string) => Number((await row.locator(`[data-stock="${k}"]`).innerText()).trim().replace("−", "-"));
  return { inStock: await num("in"), owed: await num("owed"), free: await num("free"), low: /Low|below zero/.test(text), text };
}

/** A picker row: the name, then maybe its unit or town. */
const startsWith = (name: string) => new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}( |$)`);

async function fillEntry(page: Page, path: string, party: string | null, lines: [string, string][]) {
  await page.goto(path, { waitUntil: "networkidle" });
  await page.getByRole("button", { name: /Type/ }).click();
  await page.getByRole("button", { name: "Fill the form instead" }).click();
  if (party) {
    await page.getByRole("button", { name: "Pick party" }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("textbox").fill(party.split(" ")[0]);
    await dialog.getByRole("button", { name: startsWith(party) }).first().click();
  }
  for (const [i, [item, qty]] of lines.entries()) {
    if (i > 0) await page.getByRole("button", { name: "Add item", exact: true }).click();
    await page.getByRole("button", { name: "Pick item" }).first().click();
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("textbox").fill(item.split(" ")[0]);
    await dialog.getByRole("button", { name: startsWith(item) }).first().click();
    await page.getByRole("textbox", { name: /Qty|Counted/ }).nth(i).fill(qty);
  }
}

/** Saving goes through the phone's send queue, so screens catch up a moment later. */
const POLL = { timeout: 30_000 };

const saved = (page: Page) => expect(page.getByText("Saved", { exact: false }).first()).toBeVisible();

test("log in through the screens with the code", async ({ page }) => {
  await page.goto("/login");
  await page.getByRole("button", { name: "EN" }).click();
  await page.getByRole("textbox", { name: "Phone number" }).fill(PHONES.viewer);
  await page.getByRole("textbox", { name: /Access code/ }).fill(ACCESS_CODE);
  await page.getByRole("button", { name: "Continue" }).click();
  // No SMS in tests: the code is shown on screen.
  const code = (await page.locator(".font-mono").first().innerText()).trim();
  expect(code).toMatch(/^\d{6}$/);
  await page.getByRole("textbox", { name: "Enter the 6-digit code" }).fill(code);
  await page.getByRole("button", { name: "Log in" }).click();
  await expect(page).toHaveURL(/\/$/);
  await expectHealthy(page);
});

test.describe("staff at work", () => {
  test.use({ storageState: stateFile("staff") });

  test("the seeded numbers show right on the stock screen", async ({ page }) => {
    await expect.poll(() => stockRow(page, "D-4012"), POLL).toMatchObject({ inStock: 75, owed: 45, free: 30 }); // 100 in − 25 sent; 35 + 10 owed by the two firms
    await expect.poll(() => stockRow(page, "Cotton Poplin"), POLL).toMatchObject({ inStock: 245.5, owed: 20.25, free: 225.25 });
    await expect.poll(() => stockRow(page, "Rayon Plain"), POLL).toMatchObject({ inStock: 40, owed: 0, free: 40, low: false });
  });

  test("an order makes stock owed, not gone", async ({ page }) => {
    await fillEntry(page, "/order/new", "Gupta Traders", [["Rayon Plain", "7"]]);
    await page.getByRole("button", { name: "Save" }).click();
    await saved(page);
    await expect.poll(() => stockRow(page, "Rayon Plain"), POLL).toMatchObject({ inStock: 40, owed: 7, free: 33 });
  });

  test("a dispatch takes from stock and from what is owed", async ({ page }) => {
    await fillEntry(page, "/dispatch/new", "Gupta Traders", [["Rayon Plain", "4"]]);
    await page.getByRole("button", { name: "Save" }).click();
    await saved(page);
    // Straight from the saved screen to the list of what was sent: it's there.
    await page.getByRole("link", { name: "Dispatched" }).first().click();
    await expect(page).toHaveURL(/\/dispatches$/);
    await expect(page.getByText("Gupta Traders").first()).toBeVisible();
    await expectHealthy(page);
    await expect.poll(() => stockRow(page, "Rayon Plain"), POLL).toMatchObject({ inStock: 36, owed: 3, free: 33 });
  });

  test("the Dispatched tab lists what was sent; the menu's button is for a new dispatch", async ({ page }) => {
    await page.goto("/", { waitUntil: "networkidle" });
    await page.getByRole("navigation").getByRole("link", { name: "Dispatched" }).click();
    await expect(page).toHaveURL(/\/dispatches$/);
    await expect(page.getByText("Sharma Textiles").first()).toBeVisible();
    await page.goto("/", { waitUntil: "networkidle" });
    await page.getByRole("link", { name: "New dispatch" }).click();
    await expect(page).toHaveURL(/\/dispatch\/new$/);
  });

  test("sending more than is in stock asks first, then goes negative", async ({ page }) => {
    // Hold both the debounced preview and the immediate Save check until Save is waiting.
    let release!: () => void;
    const pending = new Promise<void>((resolve) => { release = resolve; });
    await page.route("**/api/dispatches/preview", async (route) => {
      await pending;
      await route.continue();
    });
    try {
      await fillEntry(page, "/dispatch/new", "Gupta Traders", [["Rayon Plain", "50"]]);
      await page.getByRole("button", { name: "Save" }).click();
      await expect(page.getByRole("button", { name: "Saving…" })).toBeDisabled();
    } finally {
      release();
    }
    await expect(page.getByRole("alert").filter({ hasText: "Rayon Plain" })).toBeVisible();
    await page.getByRole("button", { name: "Send anyway" }).click();
    await saved(page);
    // 36 − 50; the 3 owed were sent, the other 47 have no order.
    await expect.poll(() => stockRow(page, "Rayon Plain"), POLL).toMatchObject({ inStock: -14, owed: 0, free: -14, low: true });
    await page.goto("/unmatched", { waitUntil: "networkidle" });
    await expect(page.getByText("Gupta Traders").first()).toBeVisible();
    await expectHealthy(page);
  });

  test("a stock count sets what is really there", async ({ page }) => {
    await fillEntry(page, "/stock/in?mode=count", null, [["Rayon Plain", "20"]]);
    await page.getByRole("button", { name: "Save" }).click();
    await saved(page);
    await expect.poll(() => stockRow(page, "Rayon Plain"), POLL).toMatchObject({ inStock: 20, owed: 0, free: 20 });
  });

  test("an order saved with no signal is kept on the phone and sent when back online", async ({ page, context }) => {
    await fillEntry(page, "/order/new", "Sharma Textiles", [["Rayon Plain", "5"]]);
    await context.setOffline(true);
    await page.getByRole("button", { name: "Save" }).click();
    await expect(page.getByText(/Saved|phone|offline|internet/i).first()).toBeVisible();
    await context.setOffline(false);
    await expect.poll(async () => (await stockRow(page, "Rayon Plain")).owed, POLL).toBe(5);
  });

  test("a count saved with no signal does not undo goods that came in before it was sent", async ({ page, context }) => {
    const { probe } = JSON.parse(readFileSync(SEED_FILE, "utf8")) as { probe: string };
    await fillEntry(page, "/stock/in?mode=count", null, [["Probe Cloth", "30"]]);
    await context.setOffline(true);
    await page.getByRole("button", { name: "Save" }).click();
    await expect(page.getByText(/Saved|phone|offline|internet/i).first()).toBeVisible();
    // Someone else, with signal, receives 3 more after the count.
    const res = await page.request.post("/api/stock", { data: { entryCaptureId: `count-${Date.now()}`, inputMethod: "form", kind: "receipt", date: todayIST(), lines: [{ itemId: probe, quantity: "3" }] } });
    expect((await res.json()).ok).toBe(true);
    await context.setOffline(false);
    await expect.poll(async () => (await stockRow(page, "Probe Cloth")).inStock, POLL).toBe(33);
  });
});

test.describe("reading fails", () => {
  test.use({ storageState: stateFile("staff") });

  // The test server has no AI keys, so every reading fails the way a real outage would.
  test("says why it couldn't read, keeps what was typed, and offers Try again", async ({ page }) => {
    await page.goto("/order/new", { waitUntil: "networkidle" });
    await page.getByRole("button", { name: /Type/ }).click();
    await page.getByRole("textbox", { name: "Type" }).fill("Sharma ji 5 piece D-4012");
    await page.getByRole("button", { name: "Read it" }).click();
    await expect(page.getByRole("alert").filter({ hasText: "isn't working right now" })).toBeVisible();
    const again = page.getByRole("button", { name: "Try again" });
    await expect(again).toBeVisible();
    await again.click();
    await expect(page.getByRole("alert").filter({ hasText: "isn't working right now" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Pick party" })).toBeVisible();
    await expectHealthy(page);
  });
});

test.describe("owner checks", () => {
  test.use({ storageState: stateFile("owner") });

  test("reports add up to what was sent", async ({ page }) => {
    await page.goto("/reports", { waitUntil: "networkidle" });
    await expectHealthy(page);
    // Rayon: 4 + 50 sent today; D-4012: 25; Cotton: 5.
    const text = await page.locator("main").innerText();
    expect(text).toContain("Rayon Plain");
    expect(text).toMatch(/54/);
  });

  test("the activity log shows what staff did", async ({ page }) => {
    await page.goto("/activity", { waitUntil: "networkidle" });
    await expectHealthy(page);
    await expect(page.getByText("Staff Kumar").filter({ visible: true }).first()).toBeVisible();
    // The count is logged as the change it made: −14 counted to 20.
    await expect(page.getByText("Rayon Plain 34 pcs").first()).toBeVisible();
  });

  test("a bill from a dispatch: GST worked out, saved, numbered", async ({ page, seed }) => {
    await page.goto(`/dispatches/${seed.looseDispatchId}`, { waitUntil: "networkidle" });
    await page.getByRole("link", { name: "Make bill" }).click();
    await expect(page).toHaveURL(/\/bills\/new/);
    await expectHealthy(page);
    // 5 m Cotton Poplin at 5% GST; no earlier rate, so it has to be typed.
    await expect(page.getByRole("button", { name: "Save bill" })).toBeDisabled();
    await page.getByLabel("Rate ₹").fill("120");
    await expect(page.getByText("₹630.00").first()).toBeVisible();
    await page.getByLabel("LR / bilty no.").fill("LR 9001");
    // A different delivery address needs a name.
    await page.getByLabel("Goods go to a different address").check();
    await expect(page.getByRole("button", { name: "Save bill" })).toBeDisabled();
    await page.getByLabel("Ship to: name").fill("Gupta Godown");
    await page.getByLabel("Ship to: address").fill("Plot 9, Grain Market");
    await page.getByRole("button", { name: "Save bill" }).click();
    await expect(page).toHaveURL(/\/bills\/[0-9a-f-]{36}$/);
    await expect(page.getByText("Tax Invoice", { exact: true })).toBeVisible();
    await expect(page.getByText(/^E2E\/\d\d-\d\d\/\d{4}$/).first()).toBeVisible();
    await expect(page.getByText("LR 9001")).toBeVisible();
    await expect(page.getByText("Gupta Godown")).toBeVisible();
    // Same state: CGST + SGST, each 2.5%, in the goods table and the HSN table.
    await expect(page.getByText("CGST", { exact: true }).first()).toBeVisible();
    await expect(page.getByText("SGST", { exact: true }).first()).toBeVisible();
    await expect(page.getByText("Rupees Six Hundred Thirty Only")).toBeVisible();
    await expectHealthy(page);
    // The dispatch now links to its bill instead of offering a new one.
    await page.goto(`/dispatches/${seed.looseDispatchId}`, { waitUntil: "networkidle" });
    await expect(page.getByRole("link", { name: /Bill E2E\// })).toBeVisible();
    await expect(page.getByRole("link", { name: "Make bill" })).toHaveCount(0);
  });
});

test("the party opens the bill link without logging in", async ({ page, seed }) => {
  await page.goto(`/b/${seed.billToken}`, { waitUntil: "networkidle" });
  await expect(page.getByText("Tax Invoice", { exact: true })).toBeVisible();
  await expect(page.getByText("Sharma Textiles").first()).toBeVisible();
  await expect(page.getByText("GSTIN/UIN : 03AAPFU0939F1ZV").first()).toBeVisible();
  // Like the Tally bill: transport details, IGST to another state, HSN-wise tax.
  for (const text of ["Shree Roadways", "LR 5521", "Mainpuri", "30 days", "Place of Supply : Uttar Pradesh", "State Name : Punjab, Code : 03", "6204"]) await expect(page.getByText(text, { exact: true }).first()).toBeVisible();
  await expect(page.getByText("IGST", { exact: true }).first()).toBeVisible();
  await expect(page.getByText("CGST", { exact: true })).toHaveCount(0);
  // The whole A4 page fits the phone's width.
  const box = await page.locator("article").boundingBox();
  expect(box!.width).toBeLessThanOrEqual(page.viewportSize()!.width);
  if (process.env.E2E_SHOTS) await page.screenshot({ path: `${process.env.E2E_SHOTS}/bill-phone.png`, fullPage: true });
  await expectHealthy(page);
  // A made-up link shows nothing.
  const res = await page.goto(`/b/${"x".repeat(24)}`, { waitUntil: "networkidle" });
  expect(res?.status()).toBeLessThan(500);
  await expect(page.getByText("Tax Invoice", { exact: true })).toHaveCount(0);
});
