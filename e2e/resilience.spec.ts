/**
 * Bad-signal behaviour, checked in a real browser against a production build:
 * a server error while the outbox syncs is retried (not "needs fix"), a hanging
 * network falls back to the page's saved copy, logout forgets saved pages, and
 * a malformed save gets a 400 that names the bad fields.
 *
 * Uses Probe Cloth / Gupta Traders so the numbers other specs check never move.
 * Server errors here are faked on purpose, so these tests use the plain
 * Playwright `test` rather than the watchdog fixture that fails on any 5xx.
 */
import { test, expect, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import { PHONES, SEED_FILE } from "./env";
import { stateFile } from "./fixtures";

test.describe.configure({ mode: "serial" });

const seed = () => JSON.parse(readFileSync(SEED_FILE, "utf8")) as { gupta: string; probe: string };

const startsWith = (name: string) => new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}( |$)`);

async function fillOrder(page: Page, party: string, item: string, qty: string) {
  await page.goto("/order/new", { waitUntil: "networkidle" });
  await page.getByRole("button", { name: /Type/ }).click();
  await page.getByRole("button", { name: "Fill the form instead" }).click();
  await page.getByRole("button", { name: "Pick party" }).click();
  await page.getByRole("dialog").getByRole("textbox").fill(party.split(" ")[0]);
  await page.getByRole("dialog").getByRole("button", { name: startsWith(party) }).first().click();
  await page.getByRole("button", { name: "Pick item" }).first().click();
  await page.getByRole("dialog").getByRole("textbox").fill(item.split(" ")[0]);
  await page.getByRole("dialog").getByRole("button", { name: startsWith(item) }).first().click();
  await page.getByRole("textbox", { name: /Qty/ }).first().fill(qty);
}

/** Every outbox entry's state, read straight from the phone's IndexedDB. */
const outboxStates = (page: Page) =>
  page.evaluate(
    () =>
      new Promise<string[]>((resolve, reject) => {
        const open = indexedDB.open("order-book", 1);
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const all = open.result.transaction("outbox").objectStore("outbox").getAll();
          all.onsuccess = () => resolve((all.result as { state: string }[]).map((i) => i.state));
        };
      }),
  );

/** Wait until the service worker controls the page (production builds only). */
async function controlled(page: Page) {
  await page.evaluate(() => navigator.serviceWorker.ready);
  if (!(await page.evaluate(() => !!navigator.serviceWorker.controller))) await page.reload({ waitUntil: "networkidle" });
  await expect.poll(() => page.evaluate(() => !!navigator.serviceWorker.controller), { timeout: 15_000 }).toBe(true);
}

test.describe("staff on bad signal", () => {
  test.use({ storageState: stateFile("staff") });

  test("a 503 while the outbox syncs is retried within seconds, not marked 'needs fix'", async ({ page, context }) => {
    await page.goto("/", { waitUntil: "networkidle" });
    await fillOrder(page, "Gupta Traders", "Probe Cloth", "3");
    await context.setOffline(true);
    await page.getByRole("button", { name: "Save" }).click();
    await expect.poll(() => outboxStates(page)).toContain("queued");

    // The first two sends hit a gateway error page (HTML, not JSON), like a Vercel 503 would.
    let refused = 0;
    await context.route("**/api/orders", async (route) => {
      if (route.request().method() === "POST" && refused < 2) {
        refused++;
        return route.fulfill({ status: 503, contentType: "text/html", body: "<html>Service Unavailable</html>" });
      }
      return route.continue();
    });
    await context.setOffline(false); // fires "online": the outbox sends at once and hits the first 503

    // Backoff after two server errors is a few seconds (2 s, then 4 s, with jitter), not the 30 s
    // background timer: the entry must reach the server well within that.
    await expect.poll(() => refused, { timeout: 15_000 }).toBe(2);
    expect(await outboxStates(page)).not.toContain("failed");
    await expect.poll(() => outboxStates(page), { timeout: 15_000 }).toEqual(expect.arrayContaining(["done"]));
    expect(await outboxStates(page)).not.toContain("queued");
  });

  test("a hanging network shows the page's saved copy within a few seconds", async ({ page, context }) => {
    await page.goto("/pending", { waitUntil: "networkidle" });
    await controlled(page);
    await page.goto("/pending", { waitUntil: "networkidle" }); // fetched through the worker, so a copy is kept
    await expect.poll(() => page.evaluate(async () => !!(await caches.match("/pending")))).toBe(true);

    // From now on the server never answers page loads (lie-fi). Needs PW_EXPERIMENTAL_SERVICE_WORKER_NETWORK_EVENTS=1
    // so the worker's own fetch is caught too; `hung` proves the hang really happened.
    let hung = 0;
    await context.route("**/pending", (route) => {
      const r = route.request();
      // The worker's own network fetch for the page (type "fetch", from the service worker), or a plain page load.
      if (!(r.serviceWorker() || r.resourceType() === "document")) return route.continue();
      hung++;
      return new Promise(() => {});
    });
    const started = Date.now();
    await page.goto("/pending", { waitUntil: "commit", timeout: 20_000 }).catch(() => {});
    await expect(page.getByRole("heading", { level: 1, name: "Pending" })).toBeVisible({ timeout: 8_000 });
    const took = Date.now() - started;
    test.info().annotations.push({ type: "fallback-ms", description: String(took) });
    expect(hung, "the network hang was never applied, so this proves nothing").toBeGreaterThan(0);
    expect(took).toBeLessThan(8_000);
  });
});

test.describe("api boundary", () => {
  test.use({ storageState: stateFile("staff") });

  test("a malformed order gets a 400 naming the bad fields; a missing one says INCOMPLETE", async ({ request }) => {
    const s = seed();
    const bad = await request.post("/api/orders", {
      data: { partyId: s.gupta, date: "2026-12-15", inputMethod: "form", captureId: crypto.randomUUID(), lines: [{ itemId: s.probe, quantity: { x: 1 }, unit: "pcs" }] },
    });
    expect(bad.status()).toBe(400);
    const b = await bad.json();
    expect(b.code).toBe("INVALID_INPUT");
    expect(Object.keys(b.fields).join(",")).toContain("lines.0.quantity");

    const missing = await request.post("/api/orders", { data: { date: "2026-12-15" } });
    expect(missing.status()).toBe(400);
    expect((await missing.json()).code).toBe("INCOMPLETE");
  });
});

test.describe("shared phone", () => {
  test("logging out forgets the saved page copies", async ({ page }) => {
    // Its own login, so logging out doesn't end the session other specs share.
    const phone = PHONES.viewer;
    const { devCode } = await (await page.request.post("/api/auth/request", { data: { phone } })).json();
    const v = await (await page.request.post("/api/auth/verify", { data: { phone, code: devCode } })).json();
    expect(v.ok, JSON.stringify(v)).toBe(true);

    await page.goto("/", { waitUntil: "networkidle" });
    await controlled(page);
    await page.goto("/pending", { waitUntil: "networkidle" });
    const pageCaches = () => page.evaluate(async () => (await caches.keys()).filter((k) => k.startsWith("ob-pages-")));
    await expect.poll(async () => (await pageCaches()).length).toBeGreaterThan(0);

    await page.goto("/", { waitUntil: "networkidle" });
    await page.getByRole("button", { name: /menu/i }).first().click();
    await page.getByRole("button", { name: "Log out" }).click();
    await expect(page).toHaveURL(/\/login/, { timeout: 15_000 });
    // The worker may re-create an empty cache on the next navigation; what matters is that no page is kept.
    const kept = await page.evaluate(async () => {
      let n = 0;
      for (const k of await caches.keys()) if (k.startsWith("ob-pages-")) n += (await (await caches.open(k)).keys()).filter((r) => !new URL(r.url).pathname.startsWith("/login")).length;
      return n;
    });
    expect(kept).toBe(0);
  });
});
