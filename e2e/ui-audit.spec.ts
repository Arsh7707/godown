import { test, expect, stateFile } from "./fixtures";

test.use({ viewport: { width: 360, height: 740 } });

test.describe("sticky Save bar", () => {
  test.use({ storageState: stateFile("owner") });

  test("never covers the Notes field or the last field on order edit", async ({ page, seed }) => {
    await page.goto(`/orders/${seed.orderId}/edit`, { waitUntil: "networkidle" });
    const bar = page.getByRole("button", { name: "Save" }).locator("xpath=ancestor::div[contains(@class,'sticky')][1]");
    for (const field of [page.getByRole("textbox", { name: "Notes" }), page.getByRole("textbox", { name: /Reason/ })]) {
      await field.click();
      await field.fill("call before sending");
      const f = (await field.boundingBox())!;
      const b = (await bar.boundingBox())!;
      expect(f.y + f.height, "field bottom is above the Save bar").toBeLessThanOrEqual(b.y + 1);
    }
    // Scrolled to the very end, the bar sits below the page, not over it.
    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
    const last = (await page.getByRole("textbox", { name: /Reason/ }).boundingBox())!;
    const b = (await bar.boundingBox())!;
    expect(last.y + last.height).toBeLessThanOrEqual(b.y + 1);
  });
});

test.describe("typing in a search box", () => {
  test.use({ storageState: stateFile("owner") });

  test("hides the tab bar and the bottom button, and the Search key brings them back", async ({ page }) => {
    await page.goto("/orders", { waitUntil: "networkidle" });
    const tabs = page.getByRole("navigation", { name: "Main" });
    const newOrder = page.getByRole("link", { name: "New Order" });
    await expect(tabs).toBeVisible();
    await expect(newOrder).toBeVisible();
    const search = page.getByRole("searchbox");
    await search.click();
    await search.fill("Sharma");
    await expect(tabs).toBeHidden();
    await expect(newOrder).toBeHidden();
    await search.press("Enter");
    await expect(search).not.toBeFocused();
    await expect(tabs).toBeVisible();
    await expect(page.getByText("Sharma Textiles").first()).toBeVisible();
  });
});
