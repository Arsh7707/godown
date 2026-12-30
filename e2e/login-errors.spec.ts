// Use Playwright directly because the app watchdog treats the deliberate 5xx as a failure.
import { test, expect } from "@playwright/test";
import { ACCESS_CODE, PHONES } from "./env";

test("login distinguishes server replies from a lost connection", async ({ page }) => {
  await page.goto("/login");
  await page.getByRole("button", { name: "EN" }).click();
  await page.getByRole("textbox", { name: "Phone number" }).fill(PHONES.viewer);
  await page.getByRole("textbox", { name: /Access code/ }).fill(ACCESS_CODE);
  const submit = page.getByRole("button", { name: "Continue" });
  const alert = page.getByRole("main").getByRole("alert");
  for (const status of [502, 200]) {
    await page.route("**/api/auth/request", (route) => route.fulfill({ status, contentType: "text/html", body: "<html>Unavailable</html>" }), { times: 1 });
    await submit.click();
    await expect(alert).toContainText("Something went wrong");
    await expect(alert).toContainText(`(${status})`);
  }
  await page.route("**/api/auth/request", (route) => route.fulfill({ status: 503, json: { ok: false, code: "SEND_FAILED" } }), { times: 1 });
  await submit.click();
  await expect(alert).toContainText("Couldn't send the code");
  await page.route("**/api/auth/request", (route) => route.abort());
  await submit.click();
  await expect(alert).toContainText("No connection");
});
