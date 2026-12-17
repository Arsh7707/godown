/**
 * Nobody waits for a reading, and nothing typed is lost: reading goes on in
 * the background and lands in the Inbox; an unsaved form survives back and
 * refresh; the phone's Back closes the picker, not the form.
 *
 * Readings are faked (the test server has no AI keys). Uses Probe Cloth /
 * Gupta Traders so the numbers other specs check never move.
 */
import type { BrowserContext, Page } from "@playwright/test";
import { test, expect, expectHealthy, stateFile, type Seed } from "./fixtures";

test.use({ storageState: stateFile("staff") });

const openForm = async (page: Page, path = "/order/new") => {
  await page.goto(path, { waitUntil: "networkidle" });
  await page.getByRole("button", { name: /Type/ }).click();
  await page.getByRole("button", { name: "Fill the form instead" }).click();
};
const pick = async (page: Page, button: string, name: string) => {
  await page.getByRole("button", { name: button }).first().click();
  await page.getByRole("dialog").getByRole("textbox").fill(name.split(" ")[0]);
  await page.getByRole("dialog").getByRole("button", { name: new RegExp(`^${name}( |$)`) }).first().click();
};
const unsaved = (page: Page) => page.getByRole("region", { name: "Not saved yet" });
const saved = (page: Page) => expect(page.getByText("Saved", { exact: true }).first()).toBeVisible();

/** Answers readings with one order per quantity, once `release` is called. */
async function fakeReading(context: BrowserContext, seed: Seed, quantities: string[]) {
  let release = () => {};
  const gate = new Promise<void>((r) => (release = r));
  let asked = 0;
  await context.route("**/api/extract", async (route) => {
    asked++;
    await gate;
    const entries = quantities.map((quantity) => ({
      draft: {
        kind: "order",
        party: { status: "matched", id: seed.gupta, name: "Gupta Traders", score: 1, mention: "Gupta", candidates: [] },
        lines: [{ item: { status: "matched", id: seed.probe, name: "Probe Cloth", score: 1, mention: "Probe", candidates: [] }, quantity, unitSaid: null, unit: null }],
        entryDate: new Date(Date.now() + 5.5 * 3600_000).toISOString().slice(0, 10),
        entryDateStated: false, promisedDate: null, takenBy: null, transport: null, lrNumber: null, notes: null, sourceText: null, language: null, summary: null,
      },
      issues: [],
      readyToConfirm: true,
    }));
    await route.fulfill({ json: { ok: true, result: { ok: true, entries, issues: [], language: "en", summary: null, summaryEn: null, sourceText: "Gupta Probe", durationMs: 1 } } }).catch(() => {});
  });
  return { release: () => release(), asked: () => asked };
}
const say = async (page: Page, text: string) => {
  await page.goto("/order/new", { waitUntil: "networkidle" });
  await page.getByRole("button", { name: /Type/ }).click();
  await page.getByRole("textbox", { name: "Type" }).fill(text);
  await page.getByRole("button", { name: "Read it" }).click();
  await expect(page.getByText("No need to wait", { exact: false })).toBeVisible();
};

test.describe("reading in the background", () => {
  test("waiting on the screen still shows the reading when it is ready", async ({ page, context, seed }) => {
    const ai = await fakeReading(context, seed, ["2"]);
    await say(page, "Gupta 2 probe");
    await expectHealthy(page);
    ai.release();
    await page.getByRole("button", { name: "Confirm" }).click();
    await saved(page);
    // Done with it: nothing left to review.
    await page.goto("/inbox", { waitUntil: "networkidle" });
    await expect(page.getByRole("link", { name: "Review" })).toHaveCount(0);
  });

  test("leave while it reads: it waits in the Inbox, and entries already dealt with stay so", async ({ page, context, seed }) => {
    const ai = await fakeReading(context, seed, ["2", "3"]);
    await say(page, "Gupta 2 probe, 3 probe");
    await page.getByRole("button", { name: "Add another" }).click();
    await expect(page.getByRole("button", { name: "Take photo" })).toBeVisible();
    ai.release();
    await page.getByRole("link", { name: "Back" }).first().click();
    await page.getByRole("link", { name: /Inbox.*ready to review/ }).click();
    await page.getByRole("link", { name: "Review" }).click();
    await page.getByRole("button", { name: "Confirm" }).first().click();
    await saved(page);
    await expect(page.getByRole("button", { name: "Confirm" })).toHaveCount(1);

    await page.goto("/inbox", { waitUntil: "networkidle" });
    await page.getByRole("link", { name: "Review" }).click();
    await expect(page.getByRole("button", { name: "Confirm" })).toHaveCount(1);
    await page.getByRole("button", { name: "Confirm" }).click();
    await saved(page);
    expect(ai.asked(), "read once, not again each time it is opened").toBe(1);
  });

  test("type while it reads, then use the reading", async ({ page, context, seed }) => {
    const ai = await fakeReading(context, seed, ["4"]);
    await say(page, "Gupta 4 probe");
    await page.getByRole("button", { name: "Fill the form instead" }).click();
    await expect(page.getByText("Still reading", { exact: false })).toBeVisible();
    await pick(page, "Pick party", "Gupta Traders");
    ai.release();
    await page.getByRole("button", { name: "Show what was read" }).click();
    await page.getByRole("button", { name: "Confirm" }).click();
    await saved(page);
    await page.getByRole("button", { name: "Add another" }).click();
    await expect(unsaved(page), "the half-typed copy goes with it").toHaveCount(0);
  });

  test("several photos: go on to the next while the first is read; the first waits in the Inbox", async ({ page, context, seed }) => {
    const ai = await fakeReading(context, seed, ["1"]);
    let uploads = 0;
    page.on("response", (r) => {
      if (r.url().endsWith("/api/uploads") && r.ok()) uploads++;
    });
    await page.goto("/order/new", { waitUntil: "networkidle" });
    const photo = (name: string) => ({ name, mimeType: "image/png", buffer: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64") });
    await page.locator('input[type="file"][multiple]').last().setInputFiles([photo("a.png"), photo("b.png")]);
    await page.getByRole("button", { name: "Next photo (2/2)" }).click();
    await expect(page.getByText("Photo 2/2")).toBeVisible();
    ai.release();
    await page.getByRole("button", { name: "Confirm" }).click();
    await saved(page);
    expect(uploads).toBe(2);
    await page.goto("/inbox", { waitUntil: "networkidle" });
    await page.getByRole("link", { name: "Review" }).click();
    await page.getByRole("button", { name: "Confirm" }).click();
    await saved(page);
  });

  test("a save is sent even while a reading is stuck", async ({ page, context, seed }) => {
    const ai = await fakeReading(context, seed, ["1"]);
    await say(page, "Gupta 1 probe");
    await page.getByRole("button", { name: "Add another" }).click();
    await page.getByRole("button", { name: /Type/ }).click();
    await page.getByRole("button", { name: "Fill the form instead" }).click();
    await pick(page, "Pick party", "Gupta Traders");
    await pick(page, "Pick item", "Probe Cloth");
    await page.getByRole("textbox", { name: /Qty/ }).fill("6");
    await page.getByRole("button", { name: "Save" }).click();
    await saved(page);
    ai.release();
  });
});

test.describe("unsaved typing", () => {
  for (const way of ["back", "refresh"] as const) {
    test(`survives ${way}, and is gone once saved`, async ({ page }) => {
      await page.goto("/", { waitUntil: "networkidle" });
      await openForm(page);
      await pick(page, "Pick party", "Gupta Traders");
      await pick(page, "Pick item", "Probe Cloth");
      await page.getByRole("textbox", { name: /Qty/ }).fill("7");
      await page.getByRole("combobox", { name: "Unit" }).selectOption("dabba");
      if (way === "refresh") await page.reload({ waitUntil: "networkidle" });
      else {
        await page.goBack();
        await expect(page).toHaveURL(/\/$/);
        await page.goto("/order/new", { waitUntil: "networkidle" });
      }
      await expect(unsaved(page)).toContainText("Gupta Traders");
      await expect(unsaved(page)).toContainText("Probe Cloth 7 dabba");
      await expectHealthy(page);
      await unsaved(page).getByRole("button", { name: "Continue" }).click();
      await expect(page.getByRole("textbox", { name: /Qty/ })).toHaveValue("7");
      await expect(page.getByRole("combobox", { name: "Unit" })).toHaveValue("dabba");
      await page.getByRole("button", { name: "Save" }).click();
      await saved(page);
      await page.goto("/order/new", { waitUntil: "networkidle" });
      await expect(page.getByRole("button", { name: "Take photo" })).toBeVisible();
      await expect(unsaved(page)).toHaveCount(0);
    });
  }

  test("a correction is offered again too, and can be removed", async ({ page, seed }) => {
    await page.goto(`/orders/${seed.orderId}/edit`, { waitUntil: "networkidle" });
    await page.getByRole("textbox", { name: "Notes" }).fill("call before sending");
    await page.reload({ waitUntil: "networkidle" });
    await expect(page.getByRole("textbox", { name: "Notes" })).not.toHaveValue("call before sending");
    await unsaved(page).getByRole("button", { name: "Continue" }).click();
    await expect(page.getByRole("textbox", { name: "Notes" })).toHaveValue("call before sending");
    await page.reload({ waitUntil: "networkidle" });
    await unsaved(page).getByRole("button", { name: "Remove" }).click();
    await expect(unsaved(page)).toHaveCount(0);
  });

  test("the phone's Back closes the picker and keeps the form; a second Back leaves", async ({ page }) => {
    await page.goto("/", { waitUntil: "networkidle" });
    await openForm(page);
    await pick(page, "Pick party", "Gupta Traders");
    await page.getByRole("textbox", { name: /Qty/ }).fill("8");
    await page.getByRole("button", { name: "Pick item" }).click();
    await expect(page.getByRole("dialog")).toBeVisible();
    await page.goBack();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(page).toHaveURL(/\/order\/new$/);
    await expect(page.getByRole("button", { name: "Gupta Traders" })).toBeVisible();
    await expect(page.getByRole("textbox", { name: /Qty/ })).toHaveValue("8");
    // Choosing and Cancel leave no extra step behind.
    await page.getByRole("button", { name: "Pick item" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Cancel" }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await page.goBack();
    await expect(page).toHaveURL(/\/$/);
  });
});

test.describe("fixing a refused entry", () => {
  test("keeps its unit, and with no signal is kept again instead of lost", async ({ page, context }) => {
    await openForm(page);
    await pick(page, "Pick party", "Gupta Traders");
    await pick(page, "Pick item", "Probe Cloth");
    await page.getByRole("textbox", { name: /Qty/ }).fill("9");
    await page.getByRole("combobox", { name: "Unit" }).selectOption("dabba");
    await context.setOffline(true);
    await page.getByRole("button", { name: "Save" }).click();
    await saved(page);
    await context.route("**/api/orders", (r) => r.fulfill({ status: 400, json: { ok: false, code: "INCOMPLETE" } }));
    await context.setOffline(false);
    await page.goto("/inbox", { waitUntil: "networkidle" });
    await page.getByRole("link", { name: "Fix" }).click();
    await expect(page.getByRole("combobox", { name: "Unit" })).toHaveValue("dabba");
    await context.unroute("**/api/orders");
    let body: { lines: { unit: string | null }[] } | null = null;
    page.on("request", (r) => {
      if (r.url().endsWith("/api/orders")) body = r.postDataJSON();
    });
    await context.setOffline(true);
    await page.getByRole("button", { name: "Save" }).click();
    await saved(page);
    body = null;
    await context.setOffline(false);
    await expect.poll(() => body?.lines[0].unit, { timeout: 15_000 }).toBe("dabba");
  });
});
