/**
 * Hindi everywhere: no English dates, English-only button names or raw codes
 * on any screen, and a name is found however it is typed.
 */
import { test, expect, setLanguage, stateFile } from "./fixtures";
import { SCREENS } from "./screens";

test.use({ storageState: stateFile("owner") });
test.beforeEach(({ page }) => setLanguage(page, "hi"));
test.afterEach(({ page }) => setLanguage(page, "en"));

const ENGLISH_DATE = /\b\d{1,2} (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sept?|Oct|Nov|Dec)\b|\b(Sun|Mon|Tue|Wed|Thu|Fri|Sat),|\d:\d\d ?(am|pm)\b/i;
/** What the code calls things: "bill.create", "bankIfsc". */
const RAW_CODE = /^(?:[a-z]+(?:\.[a-z]+)+|[a-z]+[A-Z]\w*):?$/;
/** Firms, people, parties, items and units of the test data, and example values: not translated. */
const NAMES = /E2E|Sharma|Gupta|Mehta|Owner Singh|Staff Kumar|Viewer Devi|D-4012|Cotton|Rayon|Probe|^(GSTIN|HSN|UPI ID|SGT|[A-Z0-9]{11,15}|\w+@\w+)$/;

test("every screen: no English dates, button names or raw codes", async ({ page, seed }) => {
  const found: string[] = [];
  for (const screen of SCREENS) {
    const path = screen.path(seed);
    // The bill itself is an English document, like the printed ones.
    const isBill = path === `/bills/${seed.billId}`;
    await page.goto(path, { waitUntil: "networkidle" });
    await expect(page.locator('[aria-busy="true"]')).toHaveCount(0);
    const { pieces, labels } = await page.evaluate(() => ({
      pieces: [...document.querySelectorAll("body *:not(script):not(style)")].filter((el) => [...el.childNodes].some((n) => n.nodeType === 3 && n.textContent?.trim())).map((el) => (el.textContent ?? "").trim()),
      labels: [...document.querySelectorAll("[aria-label], [placeholder]")].flatMap((el) => [el.getAttribute("aria-label"), el.getAttribute("placeholder")]).filter((l): l is string => !!l),
    }));
    for (const p of isBill ? [] : pieces) {
      const date = p.match(ENGLISH_DATE);
      if (date) found.push(`${path}: date "${date[0]}"`);
      if (RAW_CODE.test(p)) found.push(`${path}: code "${p}"`);
    }
    for (const l of labels) if (/[a-z]{3,}/i.test(l) && !/\p{Script=Devanagari}/u.test(l) && !NAMES.test(l)) found.push(`${path}: label "${l}"`);
  }
  expect([...new Set(found)]).toEqual([]);
});

test("lists find a party or item typed in Hindi, English or Hinglish", async ({ page }) => {
  for (const [path, queries, there, gone] of [
    ["/pending", ["शर्मा", "शर्", "Sharma", "sarma"], "Sharma Textiles", "Gupta Traders"],
    ["/orders", ["शर्मा टेक्सटाइल", "Sharmaa", "कॉटन"], "Sharma Textiles", "Gupta Traders"],
    ["/dispatches", ["शर्मा", "sharmaa"], "Sharma Textiles", "Gupta Traders"],
    ["/stock", ["कॉटन", "coton", "Cotton"], "Cotton Poplin", "D-4012"],
    ["/manage/clients", ["गुप्ता", "gupta"], "Gupta Traders", "Sharma Textiles"],
    ["/manage/items", ["४०१२", "4012"], "D-4012", "Cotton Poplin"],
  ] as const) {
    await page.goto(path, { waitUntil: "networkidle" });
    const main = page.getByRole("main");
    for (const q of queries) {
      await page.getByRole("searchbox").first().fill(q);
      await expect(main.getByText(there, { exact: true }).first(), `${path}: ${q}`).toBeVisible();
      await expect(main.getByText(gone, { exact: true }), `${path}: ${q}`).toHaveCount(0);
    }
    if (process.env.E2E_SHOTS && path === "/pending") await page.screenshot({ path: `${process.env.E2E_SHOTS}/hindi-pending.png` });
  }
  if (process.env.E2E_SHOTS) {
    await page.goto("/history", { waitUntil: "networkidle" });
    await page.screenshot({ path: `${process.env.E2E_SHOTS}/hindi-history.png` });
  }
});
