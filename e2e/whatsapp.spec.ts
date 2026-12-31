/**
 * The WhatsApp group agent through the real app, with the simulator (no
 * Meta) and the fake AI: a group message becomes an Inbox draft, saving it
 * makes the order and posts one confirmation; a dispatch approved by an
 * owner's "ok" reply is saved and confirmed with what is still pending.
 *
 * Uses Probe Cloth for Gupta Traders, like the API tests, so the numbers
 * the screen tests check never move.
 */
import { createHmac } from "node:crypto";
import { test, expect, stateFile } from "./fixtures";
import { BASE } from "./env";

test.use({ storageState: stateFile("owner") });

type Chat = { chat: { text: string; agent: boolean; id: string | null; outcome: string | null; replyTo: string | null }[] };

test("a group order becomes an Inbox draft; saving it posts one confirmation", async ({ page, seed }) => {
  const tag = String(Date.now()).slice(-3);
  const qty = 3 + (Number(tag) % 5);
  const sim = await page.request.post("/api/whatsapp/simulate", { data: { companyId: seed.companyId, message: { from: "{staff}", text: `@Godown Gupta Traders ko Probe Cloth ${qty} pcs bhejna hai #${tag}` } } });
  expect(sim.status()).toBe(200);
  const [msgId] = ((await sim.json()) as { ids: string[] }).ids;

  await page.goto("/inbox");
  const card = page.getByTestId("wa-draft").filter({ hasText: `Probe Cloth ${qty}` }).first();
  await expect(card).toBeVisible();
  await expect(card).toContainText("Staff Kumar");
  await card.getByRole("link", { name: "Review" }).click();
  await page.getByRole("button", { name: "Confirm" }).click();
  await expect(page.getByText("Saved", { exact: false }).first()).toBeVisible();

  // The draft is done, and the group got exactly one confirmation for it.
  await expect
    .poll(async () => {
      const r = (await (await page.request.get(`/api/whatsapp/simulate?companyId=${seed.companyId}`)).json()) as Chat;
      // Replies to this message only: an earlier run can have the same quantity.
      return r.chat.filter((m) => m.agent && m.replyTo === msgId && m.text.startsWith("✅")).length;
    })
    .toBe(1);
  await page.goto("/inbox");
  await expect(page.getByTestId("wa-draft").filter({ hasText: `#${tag}` })).toHaveCount(0);
});

test("a dispatch approved by the owner's reply is saved and confirmed with the balance", async ({ page, seed }) => {
  const order = await page.request.post("/api/whatsapp/simulate", { data: { companyId: seed.companyId, message: { from: "{staff}", text: "@Godown Gupta Traders ko Probe Cloth 9 pcs bhejna hai" } } });
  const [orderId] = ((await order.json()) as { ids: string[] }).ids;
  await page.request.post("/api/whatsapp/simulate", { data: { companyId: seed.companyId, message: { from: "{owner}", text: "theek hai", replyTo: orderId } } });
  const sent = await page.request.post("/api/whatsapp/simulate", { data: { companyId: seed.companyId, message: { from: "{staff}", text: "@Godown Gupta Traders ka maal gaya, Probe Cloth 4 pcs" } } });
  const [sentId] = ((await sent.json()) as { ids: string[] }).ids;
  // A staff member's ok approves nothing.
  await page.request.post("/api/whatsapp/simulate", { data: { companyId: seed.companyId, message: { from: "{staff}", text: "ok", replyTo: sentId } } });
  let chat = ((await (await page.request.get(`/api/whatsapp/simulate?companyId=${seed.companyId}`)).json()) as Chat).chat;
  expect(chat.find((m) => m.id === sentId)?.outcome).toMatch(/^draft/);
  // Count only the agent's replies to this dispatch: the first test's order can also say "Probe Cloth 4 pcs".
  expect(chat.filter((m) => m.agent && m.replyTo === sentId && m.text.startsWith("✅"))).toHaveLength(0);
  // What the agent read is shown once, for an "ok" or a correction.
  expect(chat.filter((m) => m.agent && m.replyTo === sentId && m.text.startsWith("📝"))).toHaveLength(1);

  await page.request.post("/api/whatsapp/simulate", { data: { companyId: seed.companyId, message: { from: "{owner}", text: "👍", replyTo: sentId } } });
  chat = ((await (await page.request.get(`/api/whatsapp/simulate?companyId=${seed.companyId}`)).json()) as Chat).chat;
  const confirmations = chat.filter((m) => m.agent && m.replyTo === sentId && m.text.startsWith("✅"));
  expect(confirmations).toHaveLength(1);
  expect(confirmations[0].text).toMatch(/^✅ \*Dispatch save ho gaya\* · .+\nParty: \*Gupta Traders\*\n• Probe Cloth — 4 pcs$/);
});

test("a new party is approved from the chat alone: ok to the agent's read-back creates it and saves", async ({ page, seed }) => {
  // Letters only, two words: how the test reader finds a party it doesn't know.
  const name = `Chat ${Array.from({ length: 6 }, () => "abcdefghijklmnopqrstuvwxyz"[Math.floor(Math.random() * 26)]).join("").replace(/^./, (c) => c.toUpperCase())}`;
  const msg = await page.request.post("/api/whatsapp/simulate", { data: { companyId: seed.companyId, message: { from: "{staff}", text: `@Godown ${name} ko Probe Cloth 2 pcs bhejna hai` } } });
  const [msgId] = ((await msg.json()) as { ids: string[] }).ids;
  let chat = ((await (await page.request.get(`/api/whatsapp/simulate?companyId=${seed.companyId}`)).json()) as Chat).chat;
  const readBack = chat.find((m) => m.agent && m.replyTo === msgId && m.text.startsWith("📝"));
  expect(readBack?.text).toContain(name);
  await page.request.post("/api/whatsapp/simulate", { data: { companyId: seed.companyId, message: { from: "{owner}", text: "ok", replyTo: readBack!.id } } });
  chat = ((await (await page.request.get(`/api/whatsapp/simulate?companyId=${seed.companyId}`)).json()) as Chat).chat;
  expect(chat.filter((m) => m.agent && m.replyTo === msgId && m.text.startsWith("✅"))).toHaveLength(1);
  await page.goto("/orders");
  await expect(page.getByText(name).first()).toBeVisible();
});

test("@Godown: a tagged question gets one answer; the same words untagged get none", async ({ page, seed }) => {
  const ask = async (text: string) => {
    const r = await page.request.post("/api/whatsapp/simulate", { data: { companyId: seed.companyId, message: { from: "{staff}", text } } });
    return ((await r.json()) as { ids: string[] }).ids[0];
  };
  const quiet = await ask("Gupta Traders ka kya haal hai?");
  const tagged = await ask("@Godown Gupta Traders ka kya haal hai?");
  const chat = ((await (await page.request.get(`/api/whatsapp/simulate?companyId=${seed.companyId}`)).json()) as Chat).chat;
  expect(chat.filter((m) => m.agent && m.replyTo === quiet)).toHaveLength(0);
  const answers = chat.filter((m) => m.agent && m.replyTo === tagged);
  expect(answers).toHaveLength(1);
  expect(chat.find((m) => m.id === tagged)?.outcome).toBe("assistant");
});

test("the webhook: Meta's handshake, and anything unsigned is refused and not stored", async ({ request }) => {
  const ok = await request.get(`${BASE}/api/whatsapp/webhook?hub.mode=subscribe&hub.verify_token=e2e-verify-token&hub.challenge=12345`);
  expect(ok.status()).toBe(200);
  expect(await ok.text()).toBe("12345");
  expect((await request.get(`${BASE}/api/whatsapp/webhook?hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=1`)).status()).toBe(403);

  const body = JSON.stringify({ object: "whatsapp_business_account", entry: [] });
  expect((await request.post(`${BASE}/api/whatsapp/webhook`, { data: body, headers: { "content-type": "application/json" } })).status()).toBe(401);
  const wrong = `sha256=${createHmac("sha256", "not-the-secret").update(body).digest("hex")}`;
  expect((await request.post(`${BASE}/api/whatsapp/webhook`, { data: body, headers: { "content-type": "application/json", "x-hub-signature-256": wrong } })).status()).toBe(401);
  const right = `sha256=${createHmac("sha256", "e2e-whatsapp-secret").update(body).digest("hex")}`;
  expect((await request.post(`${BASE}/api/whatsapp/webhook`, { data: body, headers: { "content-type": "application/json", "x-hub-signature-256": right } })).status()).toBe(200);
});

test("the Periskope webhook: reachable without a login, and anything unsigned is refused", async ({ playwright }) => {
  // A fresh client with no session: Periskope never logs in.
  const anon = await playwright.request.newContext();
  const body = JSON.stringify({ event_type: "reaction.created", data: {} });
  const post = (headers: Record<string, string>) => anon.post(`${BASE}/api/whatsapp/periskope`, { data: body, headers: { "content-type": "application/json", ...headers }, maxRedirects: 0 });
  expect((await post({})).status()).toBe(401);
  expect((await post({ "x-periskope-signature": createHmac("sha256", "not-the-key").update(body).digest("hex") })).status()).toBe(401);
  expect((await post({ "x-periskope-signature": createHmac("sha256", "godown-periskope-simulator").update(body).digest("hex") })).status()).toBe(200);
  await anon.dispose();
});

test("the admin page and simulator are for platform admins only", async ({ page, browser }) => {
  await page.goto("/admin/whatsapp");
  await expect(page.getByText("Mode:")).toBeVisible();
  await expect(page.getByRole("heading", { name: "Simulator" })).toBeVisible();
  const staff = await browser.newContext({ storageState: stateFile("staff") });
  const p = await staff.newPage();
  expect((await p.request.get(`${BASE}/api/admin/whatsapp`)).status()).toBe(403);
  expect((await p.request.post(`${BASE}/api/whatsapp/simulate`, { data: {} })).status()).toBe(403);
  await staff.close();
});
