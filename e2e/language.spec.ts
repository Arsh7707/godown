import { test, expect, setLanguage, stateFile } from "./fixtures";
import { PHONES } from "./env";

test("login refreshes only the selected dictionary and keeps the phone number", async ({ page }) => {
  const response = await page.goto("/login");
  const hindi = await response!.text();
  expect(hindi).toContain("आवाज़ बहुत लंबी है");
  expect(hindi).not.toContain("Voice note is too long");
  await page.getByRole("textbox", { name: "फ़ोन नंबर" }).fill(PHONES.owner);
  await page.getByRole("button", { name: "EN", exact: true }).click();
  await expect(page.getByRole("textbox", { name: "Phone number" })).toHaveValue(PHONES.owner);
  const english = await (await page.reload())!.text();
  expect(english).toContain("Voice note is too long");
  expect(english).not.toContain("आवाज़ बहुत लंबी है");
});

test.describe("signed in", () => {
  test.use({ storageState: stateFile("owner") });
  test.afterEach(({ page }) => setLanguage(page, "en"));

  test("language changes update the header and tabs and survive reload", async ({ page }) => {
    await page.goto("/");
    await page.getByRole("button", { name: "हिंदी" }).click();
    await expect(page.locator("html")).toHaveAttribute("lang", "hi");
    await expect(page.locator("[data-tabbar]")).toContainText("होम");
    await page.reload();
    await expect(page.getByRole("button", { name: "हिंदी" })).toHaveAttribute("aria-pressed", "true");
    await page.getByRole("button", { name: "EN", exact: true }).click();
    await expect(page.locator("[data-tabbar]")).toContainText("Home");
  });
});
