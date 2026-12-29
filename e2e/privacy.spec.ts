import { expect, test } from "@playwright/test";

// Meta's app review opens this link with no login, so it must never bounce to /login.
test.use({ storageState: { cookies: [], origins: [] } });

test("privacy policy is public", async ({ page }) => {
  const res = await page.goto("/privacy");
  expect(res?.status()).toBe(200);
  await expect(page).toHaveURL(/\/privacy$/);
  await expect(page.getByRole("heading", { name: "Privacy policy" })).toBeVisible();
  await expect(page.locator("#delete")).toBeVisible();
  await expect(page.getByRole("navigation")).toHaveCount(0); // no app tab bar for strangers
});
