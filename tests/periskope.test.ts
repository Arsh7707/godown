import { beforeEach, describe, expect, it, vi } from "vitest";
import { eq, like } from "drizzle-orm";
import * as s from "@/db/schema";
import type { Db } from "@/db/types";
import { freshDb, makeCompany } from "./helpers";
import { PeriskopeApi, parsePeriskope, phoneOfChatId, redactPrivateChat, signPeriskope, verifyPeriskope } from "@/whatsapp/periskope";
import { readMessage } from "@/whatsapp/webhook";
import { ingestWebhook } from "@/whatsapp/ingest";
import { MetaError, SimulatorMeta, metaApi, periskopeSecret, whatsappProvider } from "@/whatsapp/meta";
import { processDue, type AgentDeps } from "@/whatsapp/process";
import { periskopeBody, type PeriskopeSimMessage } from "@/whatsapp/simulator";
import { FakeAssistant, FakeClassifier, FakeExtractor, FakeTranscriber } from "@/whatsapp/fake-ai";
import { getPending } from "@/ledger/service";
import { stockLevels } from "@/stock/service";
import { READBACK_MARK } from "@/whatsapp/readback";
import { importHistory } from "@/whatsapp/history";
import { chatHistory } from "@/whatsapp/assistant";

import { parseMemberAnswer } from "@/whatsapp/members";
import { linkOwnMessage } from "@/whatsapp/outbound";

vi.mock("server-only", () => ({}));

const GROUP = "120363111111111111@g.us";
const OWNER = "+919800000001";
const STAFF = "+919800000002";
const BOT = "+919811111111";

describe("Periskope signature", () => {
  const key = "signing-key";
  const body = JSON.stringify({ event_type: "message.created", data: { body: "hi" } });
  it("accepts the HMAC-SHA256 of the body, in hex or base64, with or without sha256=", () => {
    const hex = signPeriskope(body, key);
    expect(verifyPeriskope(body, hex, key)).toBe(true);
    expect(verifyPeriskope(body, `sha256=${hex}`, key)).toBe(true);
    expect(verifyPeriskope(body, Buffer.from(hex, "hex").toString("base64"), key)).toBe(true);
  });
  it("accepts a signature over the re-stringified body (their sample signs it that way)", () => {
    const pretty = JSON.stringify(JSON.parse(body), null, 2);
    expect(verifyPeriskope(pretty, signPeriskope(body, key), key)).toBe(true);
  });
  it("refuses a wrong key, a changed body, a missing or junk header", () => {
    expect(verifyPeriskope(body, signPeriskope(body, "other"), key)).toBe(false);
    expect(verifyPeriskope(body.replace("hi", "ho"), signPeriskope(body, key), key)).toBe(false);
    expect(verifyPeriskope(body, null, key)).toBe(false);
    expect(verifyPeriskope(body, "not-a-signature", key)).toBe(false);
    expect(verifyPeriskope(body, signPeriskope(body, key), "")).toBe(false);
  });
  it("live mode has no key unless set; the simulator has a test one", () => {
    expect(periskopeSecret({ WHATSAPP_MODE: "live" })).toBeNull();
    expect(periskopeSecret({ WHATSAPP_MODE: "live", PERISKOPE_SIGNING_KEY: "k" })).toBe("k");
    expect(periskopeSecret({})).toBeTruthy();
  });
});

describe("Periskope messages", () => {
  it("a group text: group, sender phone, id, quoted message, mention of the bot", () => {
    const { id, body } = periskopeBody({ group: GROUP, from: STAFF, text: "@919811111111 kitna pending?", replyTo: "true_X", mentions: [BOT] });
    const [e] = parsePeriskope(body, BOT);
    expect(e).toMatchObject({ type: "message", dedupeKey: `msg:${id}`, waGroupId: GROUP, waMessageId: id, senderPhone: STAFF });
    expect(readMessage(e.payload)).toMatchObject({ kind: "text", text: "@919811111111 kitna pending?", replyTo: "true_X", mentioned: true });
  });
  it("a mention of someone else is not a mention of the bot", () => {
    const [e] = parsePeriskope(periskopeBody({ group: GROUP, from: STAFF, text: "hi", mentions: [OWNER] }).body, BOT);
    expect(readMessage(e.payload).mentioned).toBe(false);
  });
  it("photos and voice notes carry their download link as the media id", () => {
    const [img] = parsePeriskope(periskopeBody({ group: GROUP, from: STAFF, image: "slip-order.jpg", caption: "Sharma" }).body);
    expect(readMessage(img.payload)).toMatchObject({ kind: "image", mediaId: "slip-order.jpg", text: "Sharma", mimeType: "image/jpeg" });
    const [voice] = parsePeriskope(periskopeBody({ group: GROUP, from: STAFF, audio: "voice-order.ogg" }).body);
    expect(readMessage(voice.payload)).toMatchObject({ kind: "audio", mediaId: "voice-order.ogg" });
  });
  it("a one-to-one chat has no group, and the sender is the chat", () => {
    const [e] = parsePeriskope(periskopeBody({ from: STAFF, text: "hello" }).body);
    expect(e).toMatchObject({ waGroupId: null, senderPhone: STAFF });
  });
  it("the bot's own message is marked, with no sender", () => {
    const [e] = parsePeriskope(periskopeBody({ group: GROUP, from: BOT, text: "📝", fromMe: true, uniqueId: "u-1" }).body);
    expect(e).toMatchObject({ senderPhone: null, payload: expect.objectContaining({ fromMe: true, uniqueId: "u-1" }) });
  });
  it("a hidden member id is kept, but is not a phone", () => {
    const [e] = parsePeriskope(periskopeBody({ group: GROUP, from: STAFF, text: "x", hiddenSender: true }).body);
    expect(e.senderPhone).toBeNull();
    expect(phoneOfChatId("919800000002@c.us")).toBe(STAFF);
    expect(phoneOfChatId("1234567890@lid")).toBeNull();
  });
  it("delivery acks become statuses; other events and junk give nothing", () => {
    expect(parsePeriskope({ event_type: "message.ack.updated", data: { message_id: "m1", chat_id: GROUP, ack: 3 } })[0]).toMatchObject({ type: "status", waMessageId: "m1", payload: { status: { status: "read" } } });
    expect(parsePeriskope({ event_type: "reaction.created", data: {} })).toEqual([]);
    for (const junk of [null, 1, "x", [], { data: 5 }]) expect(parsePeriskope(junk)).toEqual([]);
  });
});

describe("Periskope sending", () => {
  function fake(responses: { status: number; body: unknown }[]) {
    const calls: { url: string; init: RequestInit }[] = [];
    const f = (async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      const r = responses.shift()!;
      return new Response(JSON.stringify(r.body), { status: r.status, headers: { "content-type": "application/json" } });
    }) as unknown as typeof fetch;
    return { calls, f };
  }

  it("sends to the chat, quoting the message, and returns the id replies will quote", async () => {
    const { calls, f } = fake([{ status: 200, body: { status: "sent", unique_id: "u1", message: { message_id: "true_G_ABC" } } }]);
    const api = new PeriskopeApi({ apiKey: "key", phone: "+91 98111 11111", fetch: f });
    expect(await api.sendGroupText(GROUP, "hello", "true_Q")).toEqual({ messageId: "true_G_ABC" });
    expect(calls[0].url).toBe("https://api.periskope.app/v1/message/send-sync");
    expect(calls[0].init.headers).toMatchObject({ authorization: "Bearer key", "x-phone": "919811111111" });
    expect(JSON.parse(String(calls[0].init.body))).toEqual({ chat_id: GROUP, message: "hello", reply_to: "true_Q" });
  });
  it("a queued send gives Periskope's provisional id; one-to-one goes to the phone's chat", async () => {
    const { calls, f } = fake([{ status: 200, body: { status: "queued", unique_id: "u2" } }]);
    const api = new PeriskopeApi({ apiKey: "k", phone: "919811111111", fetch: f });
    expect(await api.sendDirectText(STAFF, "hi")).toEqual({ messageId: "u2" });
    expect(JSON.parse(String(calls[0].init.body))).toEqual({ chat_id: "919800000002@c.us", message: "hi" });
  });
  it("busy or down is tried again; a refusal is not; groups are made on the phone", async () => {
    const api = (status: number) => new PeriskopeApi({ apiKey: "k", phone: "9", fetch: fake([{ status, body: { message: "nope" } }]).f });
    await expect(api(503).sendGroupText(GROUP, "x")).rejects.toMatchObject({ retryable: true });
    await expect(api(401).sendGroupText(GROUP, "x")).rejects.toMatchObject({ retryable: false });
    await expect(api(200).createGroup()).rejects.toBeInstanceOf(MetaError);
  });
  it("chosen by WHATSAPP_PROVIDER when live, and needs its key and number", () => {
    expect(whatsappProvider({})).toBe("meta");
    expect(metaApi({ WHATSAPP_PROVIDER: "periskope" }).mode).toBe("simulator");
    expect(() => metaApi({ WHATSAPP_MODE: "live", WHATSAPP_PROVIDER: "periskope" })).toThrow(/PERISKOPE_API_KEY/);
    expect(metaApi({ WHATSAPP_MODE: "live", WHATSAPP_PROVIDER: "periskope", PERISKOPE_API_KEY: "k", PERISKOPE_PHONE: "9" })).toBeInstanceOf(PeriskopeApi);
  });
});

describe("private chats Godown won't read", () => {
  it("a one-to-one message from someone not using Godown keeps who and when, never the words or media", () => {
    const { body } = periskopeBody({ group: "", from: "+919899999999", text: "personal stuff", image: "https://x/y.jpg", caption: "pic" });
    const r = redactPrivateChat(body, () => false);
    expect(r.redacted).toBe(true);
    expect(JSON.stringify(r.body)).not.toMatch(/personal stuff|https:\/\/x|pic/);
    expect((r.body as { data: Record<string, unknown> }).data).toMatchObject({ redacted: true, sender_phone: "919899999999@c.us", message_type: "image" });
    // Still a message event: counted for the admin, never read.
    expect(parsePeriskope(r.body, BOT)[0]).toMatchObject({ type: "message", waGroupId: null, senderPhone: "+919899999999" });
  });

  it("groups, the bot's own messages, and a member's test chat are kept whole", () => {
    const group = periskopeBody({ group: GROUP, from: STAFF, text: "Gupta ko 5 pcs" }).body;
    expect(redactPrivateChat(group, () => false)).toEqual({ body: group, redacted: false });
    const own = periskopeBody({ group: "", from: BOT, text: "hi", fromMe: true }).body;
    expect(redactPrivateChat(own, () => false).redacted).toBe(false);
    const member = periskopeBody({ group: "", from: STAFF, text: "kitna pending hai" }).body;
    expect(redactPrivateChat(member, (p) => p === STAFF).redacted).toBe(false);
  });

  it("a delivery update carries the whole message: a private one loses its words too, and still counts as delivered", () => {
    const ack = { event_type: "message.ack.updated", data: { message_id: "m", chat_id: "919899999999@c.us", from_me: false, ack: 3, body: "personal stuff", media: { path: "https://x/y.jpg" } } };
    const r = redactPrivateChat(ack, () => false);
    expect(JSON.stringify(r.body)).not.toMatch(/personal stuff|https:\/\/x/);
    expect(parsePeriskope(r.body, BOT)[0]).toMatchObject({ type: "status", waMessageId: "m", payload: { status: { status: "read" } } });
    // The bot's own messages, and reactions (a group's may not name the chat), are left as they are.
    const ours = { event_type: "message.ack.updated", data: { ...ack.data, from_me: true } };
    expect(redactPrivateChat(ours, () => false).redacted).toBe(false);
    expect(redactPrivateChat({ event_type: "reaction.created", data: { reaction: "👍", message_id: "m" } }, () => false).redacted).toBe(false);
  });
});

/** The simulator, recording what the agent says, with ids like Periskope's (or only provisional ones, when queued). */
class RecordingMeta extends SimulatorMeta {
  sent: { to: string; text: string; replyTo: string | null; id: string }[] = [];
  queued = false;
  /** The next read-back's id core, like a real WhatsApp one. */
  core: string | null = null;
  /** Every send answers with this id (one nobody's reply will quote). */
  fixedId: string | null = null;
  private n = 0;
  async sendGroupText(to: string, text: string, replyTo?: string | null) {
    const core = this.core;
    this.core = null;
    const id = this.fixedId ?? (this.queued ? `unique-${++this.n}` : core ? `true_${to}_${core}` : `true_${to}_BOT${++this.n}`);
    this.sent.push({ to, text, replyTo: replyTo ?? null, id });
    return { messageId: id };
  }
}

describe("a firm's existing group through Periskope", () => {
  let db: Db;
  let co: Awaited<ReturnType<typeof makeCompany>>;
  let meta: RecordingMeta;
  let deps: AgentDeps;

  /** Post in the group and run the agent. A new message @mentions the bot (as WhatsApp writes it) unless `untagged`. */
  async function post(m: PeriskopeSimMessage & { untagged?: boolean }) {
    const { untagged, ...sim } = m;
    if (!untagged && sim.group && !sim.replyTo && !sim.fromMe && !sim.mentions?.includes(BOT)) {
      sim.mentions = [...(sim.mentions ?? []), BOT];
      sim.text = `@${BOT.replace(/\D/g, "")} ${sim.text ?? ""}`;
    }
    const { id, body } = periskopeBody(sim);
    const r = await ingestWebhook(db, body, (b) => parsePeriskope(b, BOT));
    await processDue(deps);
    return { id, ...r };
  }
  async function receive(body: unknown) {
    await ingestWebhook(db, body, (b) => parsePeriskope(b, BOT));
    await processDue(deps);
  }
  const outcome = async (waMessageId: string) => (await db.select().from(s.whatsappEvents).where(eq(s.whatsappEvents.waMessageId, waMessageId)))[0]?.outcome;

  beforeEach(async () => {
    db = await freshDb();
    co = await makeCompany(db);
    meta = new RecordingMeta();
    deps = {
      db,
      meta,
      files: { put: async () => {} },
      readers: () => ({ reading: { extractor: new FakeExtractor(), transcriber: new FakeTranscriber(), timeoutMs: 5000 }, classifier: new FakeClassifier(), assistant: new FakeAssistant() }),
    };
    await db.insert(s.whatsappGroups).values({ companyId: co.company.id, waGroupId: GROUP, language: "en" });
  });

  it("e2e: order → read-back → owner replies ok to it → order saved, one confirmation", async () => {
    const order = await post({ group: GROUP, from: STAFF, text: "Gupta Traders ko D-4012 5 pcs bhejna hai" });
    const readBack = meta.sent.find((m) => m.text.startsWith(READBACK_MARK))!;
    expect(readBack).toMatchObject({ to: GROUP, replyTo: order.id });
    // Periskope echoes the bot's own message: nothing is read or answered.
    const echo = await post({ group: GROUP, from: BOT, text: readBack.text, fromMe: true, id: readBack.id });
    expect(await outcome(echo.id)).toBe("own_message");
    await post({ group: GROUP, from: OWNER, text: "ok", replyTo: readBack.id });
    const [d] = await db.select().from(s.whatsappDrafts);
    expect(d).toMatchObject({ state: "approved", decidedVia: "reply" });
    const pending = await getPending(db, co.owner, { partyId: co.gupta.id });
    expect(pending.byParty[0].balance).toBe(500);
    expect(meta.sent.filter((m) => !m.text.startsWith(READBACK_MARK))).toEqual([{ to: GROUP, text: expect.stringMatching(/^✅ \*Order saved\*/), replyTo: order.id, id: expect.any(String) }]);
  });

  it("a saved order is cancelled from the chat: \"cancel karo\" to its confirmation, then ok", async () => {
    const order = await post({ group: GROUP, from: STAFF, text: "Gupta Traders ko D-4012 5 pcs bhejna hai" });
    const readBack = meta.sent.find((m) => m.text.startsWith(READBACK_MARK))!;
    await post({ group: GROUP, from: OWNER, text: "ok", replyTo: readBack.id });
    const confirmation = meta.sent.find((m) => m.text.startsWith("✅"))!;
    // Asked first: nothing changes yet.
    await post({ group: GROUP, from: OWNER, text: "cancel karo", replyTo: confirmation.id });
    const ask = meta.sent.find((m) => m.text.startsWith("❌"))!;
    expect(ask.text).toMatch(/^❌ Cancel this order\?\nParty: \*Gupta Traders\*\n• D-4012 — 5 pcs[\s\S]*Reply \*ok\* to this message\.$/);
    // "cancel karo" to the question is not yet the "ok": said plainly, not silently kept.
    await post({ group: GROUP, from: OWNER, text: "cancel karo", replyTo: ask.id });
    expect(meta.sent.at(-1)!.text).toMatch(/^Not cancelled yet/);
    expect((await getPending(db, co.owner, { partyId: co.gupta.id })).byParty[0].balance).toBe(500);
    // A stray "ok" that isn't a reply to the question cancels nothing.
    await post({ group: GROUP, from: OWNER, text: "ok" });
    expect((await getPending(db, co.owner, { partyId: co.gupta.id })).byParty[0]?.balance).toBe(500);
    await post({ group: GROUP, from: OWNER, text: "ok", replyTo: ask.id });
    expect((await getPending(db, co.owner, { partyId: co.gupta.id })).byParty[0]?.balance ?? 0).toBe(0);
    expect(meta.sent.at(-1)!.text).toBe("✅ Order cancelled.");
    // Again: already cancelled, said plainly.
    await post({ group: GROUP, from: OWNER, text: "ok", replyTo: ask.id });
    expect(meta.sent.at(-1)!.text).toBe("This was already cancelled.");
    void order;
  });

  it("a message holding two confirmations is never guessed at: nothing is asked or cancelled", async () => {
    await post({ group: GROUP, from: STAFF, text: "Gupta Traders ko D-4012 5 pcs bhejna hai" });
    await post({ group: GROUP, from: STAFF, text: "Gupta Traders ko D-4012 7 pcs bhejna hai" });
    for (const rb of meta.sent.filter((m) => m.text.startsWith(READBACK_MARK))) await post({ group: GROUP, from: OWNER, text: "ok", replyTo: rb.id });
    // As when both confirmations go out in one message.
    await db.update(s.whatsappOutbound).set({ waMessageId: "joined-confirmation" }).where(like(s.whatsappOutbound.causeKey, "approval:%"));
    await post({ group: GROUP, from: OWNER, text: "cancel karo", replyTo: "joined-confirmation" });
    expect(meta.sent.at(-1)!.text).toMatch(/more than one entry/);
    expect((await getPending(db, co.owner, { partyId: co.gupta.id })).byParty[0].balance).toBe(1200);
  });

  it("staff can't cancel someone else's saved order from the chat", async () => {
    await post({ group: GROUP, from: OWNER, text: "Gupta Traders ko D-4012 5 pcs bhejna hai" });
    const readBack = meta.sent.find((m) => m.text.startsWith(READBACK_MARK))!;
    await post({ group: GROUP, from: OWNER, text: "ok", replyTo: readBack.id });
    const confirmation = meta.sent.find((m) => m.text.startsWith("✅"))!;
    await post({ group: GROUP, from: STAFF, text: "galat tha", replyTo: confirmation.id });
    const ask = meta.sent.find((m) => m.text.startsWith("❌"))!;
    await post({ group: GROUP, from: STAFF, text: "ok", replyTo: ask.id });
    expect(meta.sent.at(-1)!.text).toMatch(/^Only an owner/);
    expect((await getPending(db, co.owner, { partyId: co.gupta.id })).byParty[0].balance).toBe(500);
  });

  it("a 👍 on the read-back approves it, like replying ok; other emojis and a stranger's 👍 do nothing", async () => {
    const order = await post({ group: GROUP, from: STAFF, text: "Gupta Traders ko D-4012 5 pcs bhejna hai" });
    const readBack = meta.sent.find((m) => m.text.startsWith(READBACK_MARK))!;
    const react = (from: string, emoji: string, n: number) =>
      receive({ event_type: "reaction.created", org_id: "org", data: { reaction_id: `true_${GROUP}_R${n}_${from.slice(1)}@c.us`, message_id: readBack.id, chat_id: GROUP, sender_id: `${from.slice(1)}@c.us`, org_phone: `${BOT.slice(1)}@c.us`, reaction: emoji, id: { fromMe: false } } });
    await react(OWNER, "😂", 1);
    await react("+919899999999", "👍", 2);
    expect((await db.select().from(s.whatsappDrafts))[0].state).toBe("pending");
    await react(OWNER, "👍", 3);
    // Periskope sending it twice changes nothing.
    await react(OWNER, "👍", 3);
    const [d] = await db.select().from(s.whatsappDrafts);
    expect(d).toMatchObject({ state: "approved", decidedVia: "reply" });
    expect((await getPending(db, co.owner, { partyId: co.gupta.id })).byParty[0].balance).toBe(500);
    expect(meta.sent.filter((m) => m.text.startsWith("✅"))).toEqual([expect.objectContaining({ replyTo: order.id })]);
    // A 👎 on the saved ✅ changes nothing and gets no answer.
    const confirmation = meta.sent.find((m) => m.text.startsWith("✅"))!;
    const said = meta.sent.length;
    await receive({ event_type: "reaction.created", org_id: "org", data: { reaction_id: `true_${GROUP}_R9_x@c.us`, message_id: confirmation.id, chat_id: GROUP, sender_id: `${OWNER.slice(1)}@c.us`, reaction: "👎", id: { fromMe: false } } });
    expect(meta.sent).toHaveLength(said);
  });

  it("linking brings in the chat's last week as context only: never read, never answered, never duplicated", async () => {
    const [g] = await db.select().from(s.whatsappGroups).where(eq(s.whatsappGroups.waGroupId, GROUP));
    const old = (text: string, from: string, daysAgo: number, fromMe = false, tagged = false) => {
      const { body } = periskopeBody({ group: GROUP, from, fromMe, ...(tagged ? { text: `@${BOT.replace(/\D/g, "")} ${text}`, mentions: [BOT] } : { text }) });
      return { ...body.data, timestamp: new Date(Date.now() - daysAgo * 86_400_000).toISOString() };
    };
    const seen = await post({ group: GROUP, from: STAFF, text: "Sharma ka maal kal jayega", untagged: true });
    const before = meta.sent.length;
    const list = [old("Gupta Traders ko D-4012 9 pcs bhejna hai", STAFF, 2), old("theek hai", OWNER, 1), old("📝 New order …", BOT, 1, true)];
    const [seenData] = (await db.select().from(s.whatsappEvents).where(eq(s.whatsappEvents.waMessageId, seen.id))).map((e) => (e.payload as { raw: unknown }).raw);
    const asked: unknown[] = [];
    const lister = { ...meta, recentMessages: async (chat: string, since: Date, limit: number) => (asked.push({ chat, days: Math.round((Date.now() - since.getTime()) / 86_400_000), limit }), [...list, seenData]) };
    expect(await importHistory(db, lister as never, g)).toBe(3);
    expect(asked).toEqual([{ chat: GROUP, days: 7, limit: 200 }]);
    // Again (linking twice) adds nothing.
    expect(await importHistory(db, lister as never, g)).toBe(0);
    await processDue(deps);
    expect(meta.sent.length).toBe(before);
    const history = await db.select().from(s.whatsappEvents).where(eq(s.whatsappEvents.outcome, "history"));
    expect(history).toHaveLength(3);
    const drafts = await db.select().from(s.whatsappDrafts);
    expect(drafts.filter((d) => history.some((h) => h.id === d.eventId))).toEqual([]);
    // Its webhook arriving after the import listed it is still read, once (it tags the bot, so it is meant to be read).
    const late = old("Gupta Traders ko D-4012 3 pcs bhejna hai", STAFF, 0, false, true);
    const ancient = old("Gupta Traders ko D-4012 1 pcs", STAFF, 24 * 30);
    expect(await importHistory(db, { ...meta, recentMessages: async () => [late, ancient] } as never, g)).toBe(1);
    const deliver = () => receive({ event_type: "message.created", data: late });
    await deliver();
    await deliver();
    const after = await db.select().from(s.whatsappDrafts);
    expect(after).toHaveLength(drafts.length + 1);
    const chat = await chatHistory(db, g, new Date(Date.now() + 60_000));
    const texts = chat.map((l) => l.text);
    expect(texts.indexOf("Gupta Traders ko D-4012 9 pcs bhejna hai")).toBeLessThan(texts.indexOf("Sharma ka maal kal jayega"));
    expect(texts.some((t) => t.startsWith("📝 New order …"))).toBe(false);
  });

  it("auto-approve never covers goods in: the owner's own \"maal aaya\" still waits for an ok", async () => {
    await db.update(s.whatsappGroups).set({ autoApprove: true });
    await post({ group: GROUP, from: OWNER, text: "Maal aaya D-4012 50 pcs" });
    expect((await db.select().from(s.whatsappDrafts))[0]).toMatchObject({ kind: "stock", state: "pending" });
  });

  it("goods in from the chat: \"maal aaya\" → read-back → ok → stock up, one confirmation; cancel puts it back", async () => {
    const inStock = async () => (await stockLevels(db, co.company.id, [co.d4012.id])).get(`${co.d4012.id}|`)?.inStock ?? 0;
    const before = await inStock();
    const msg = await post({ group: GROUP, from: STAFF, text: "Maal aaya D-4012 50 pcs" });
    const readBack = meta.sent.find((m) => m.text.startsWith(READBACK_MARK))!;
    expect(readBack.text).toContain("*📦 Goods in*");
    expect(readBack.text).toContain("• D-4012 — 50 pcs");
    expect(readBack.text).not.toContain("Party:");
    expect(await inStock()).toBe(before);
    await post({ group: GROUP, from: OWNER, text: "ok", replyTo: readBack.id });
    expect(await inStock()).toBe(before + 5000);
    const [d] = await db.select().from(s.whatsappDrafts);
    expect(d).toMatchObject({ kind: "stock", state: "approved", decidedVia: "reply" });
    const conf = meta.sent.find((m) => m.text.startsWith("✅"))!;
    expect(conf).toMatchObject({ replyTo: msg.id });
    expect(conf.text).toMatch(/^✅ \*Goods in saved\* · .+\n• D-4012 — \+50 pcs \(in stock: [\d.]+ pcs\)$/);
    // Undo from the chat, like an order.
    await post({ group: GROUP, from: OWNER, text: "cancel karo", replyTo: conf.id });
    const ask = meta.sent.find((m) => m.text.startsWith("❌"))!;
    expect(ask.text).toContain("goods-in entry");
    await post({ group: GROUP, from: OWNER, text: "ok", replyTo: ask.id });
    expect(await inStock()).toBe(before);
    expect(meta.sent.at(-1)!.text).toBe("✅ Goods-in entry cancelled.");
  });

  it("a queued send's provisional id is replaced by the real one when the bot's copy comes back", async () => {
    meta.queued = true;
    await post({ group: GROUP, from: STAFF, text: "Gupta Traders ko D-4012 5 pcs bhejna hai" });
    const readBack = meta.sent[0];
    expect(readBack.id).toBe("unique-1");
    const realId = `true_${GROUP}_REAL1`;
    const echo = await post({ group: GROUP, from: BOT, text: readBack.text, fromMe: true, id: realId, uniqueId: "unique-1" });
    expect(await outcome(echo.id)).toBe("own_message:linked");
    await post({ group: GROUP, from: OWNER, text: "ok", replyTo: realId });
    const [d] = await db.select().from(s.whatsappDrafts);
    expect(d.state).toBe("approved");
  });

  it("a reply quoting the read-back in another form of its id still approves (true_/false_, sender suffix, bare core)", async () => {
    meta.core = "3EB0C5A1F2D4B6E8A9C1";
    await post({ group: GROUP, from: STAFF, text: "Gupta Traders ko D-4012 5 pcs bhejna hai" });
    const readBack = meta.sent.find((m) => m.text.startsWith(READBACK_MARK))!;
    expect(readBack.id).toBe(`true_${GROUP}_3EB0C5A1F2D4B6E8A9C1`);
    // As a member's reply quotes it: seen from the other side, with the bot's number on the end.
    await post({ group: GROUP, from: OWNER, text: "ok", replyTo: `false_${GROUP}_3EB0C5A1F2D4B6E8A9C1_${BOT.replace(/\D/g, "")}@c.us` });
    expect((await db.select().from(s.whatsappDrafts))[0]).toMatchObject({ state: "approved", decidedVia: "reply" });
  });

  it("when the send gives back an id nobody quotes, the bot's own copy coming back sets the right one", async () => {
    meta.fixedId = "send-result-nobody-quotes";
    await post({ group: GROUP, from: STAFF, text: "Gupta Traders ko D-4012 5 pcs bhejna hai" });
    const readBack = meta.sent.find((m) => m.text.startsWith(READBACK_MARK))!;
    const realId = `true_${GROUP}_9F8E7D6C5B4A39281706_${BOT.replace(/\D/g, "")}@c.us`;
    // Periskope's copy: a different unique id, so only the text ties it to what was sent.
    const echo = await post({ group: GROUP, from: BOT, text: readBack.text, fromMe: true, id: realId, uniqueId: "other-unique-id" });
    expect(await outcome(echo.id)).toBe("own_message:linked");
    await post({ group: GROUP, from: OWNER, text: "ok", replyTo: `false_${GROUP}_9F8E7D6C5B4A39281706_${BOT.replace(/\D/g, "")}@c.us` });
    expect((await db.select().from(s.whatsappDrafts))[0].state).toBe("approved");
    // Delivery updates written either way reach the same message.
    await ingestWebhook(db, { event_type: "message.ack.updated", data: { message_id: "9F8E7D6C5B4A39281706", chat_id: GROUP, ack: 3 } }, (b) => parsePeriskope(b, BOT));
    await processDue(deps);
    const [rb] = await db.select().from(s.whatsappOutbound).where(eq(s.whatsappOutbound.waMessageId, realId));
    expect(rb.state).toBe("read");
  });

  it("the same text sent twice: the copy coming back never re-keys the earlier one, and does nothing when it can't tell", async () => {
    const [group] = await db.select().from(s.whatsappGroups);
    const row = (causeKey: string, waMessageId: string | null) => ({ companyId: co.company.id, groupId: group.id, causeKey, text: "same words", waMessageId, state: waMessageId ? ("sent" as const) : ("queued" as const) });
    const ids = async () => (await db.select().from(s.whatsappOutbound).orderBy(s.whatsappOutbound.causeKey)).map((r) => r.waMessageId);
    const echo = (id: string) => linkOwnMessage(db, { waMessageId: id, uniqueId: "nobody-knows-this", waGroupId: GROUP, text: "same words" });

    await db.insert(s.whatsappOutbound).values([row("a", `true_${GROUP}_FIRSTSEND1`), row("b", null)]);
    expect(await echo(`true_${GROUP}_SECONDSEND`)).toBe(1);
    expect(await ids()).toEqual([`true_${GROUP}_FIRSTSEND1`, `true_${GROUP}_SECONDSEND`]);

    await db.delete(s.whatsappOutbound);
    await db.insert(s.whatsappOutbound).values([row("a", "unquotable-1"), row("b", "unquotable-2")]);
    expect(await echo(`true_${GROUP}_WHICHONE01`)).toBe(0);
    expect(await ids()).toEqual(["unquotable-1", "unquotable-2"]);
  });

  it("messages sent joined as one all get the id of the copy that comes back", async () => {
    const [group] = await db.select().from(s.whatsappGroups);
    await db.insert(s.whatsappOutbound).values(["first", "second"].map((text) => ({ companyId: co.company.id, groupId: group.id, causeKey: text, text, waMessageId: "send-result", state: "sent" as const })));
    expect(await linkOwnMessage(db, { waMessageId: `true_${GROUP}_JOINEDSEND`, waGroupId: GROUP, text: "first\n\nsecond" })).toBe(2);
  });

  it("a plain ok that quotes nothing still approves nothing", async () => {
    await post({ group: GROUP, from: STAFF, text: "Gupta Traders ko D-4012 5 pcs bhejna hai" });
    await post({ group: GROUP, from: OWNER, text: "ok" });
    expect((await db.select().from(s.whatsappDrafts))[0].state).toBe("pending");
    expect(await db.select().from(s.orders)).toHaveLength(0);
  });

  describe("a new person in the group", () => {
    const NEW = "+919822222222";
    const asks = () => meta.sent.filter((m) => m.text.startsWith("👋"));

    it("is asked about once; an owner's \"staff Ramesh\" adds them, and what they posted is read", async () => {
      const first = await post({ group: GROUP, from: NEW, text: "Gupta Traders ko D-4012 5 pcs bhejna hai" });
      await post({ group: GROUP, from: NEW, text: "jaldi bhejna", untagged: true });
      expect(meta.sent.filter((m) => m.text.startsWith(READBACK_MARK))).toEqual([]);
      expect(asks()).toHaveLength(1);
      expect(asks()[0].text).toContain("+91 98222 22222");
      await post({ group: GROUP, from: OWNER, text: "staff Ramesh", replyTo: asks()[0].id });
      const [u] = await db.select().from(s.users).where(eq(s.users.phone, NEW));
      expect(u).toMatchObject({ name: "Ramesh", role: "staff", supervisor: false, companyId: co.company.id });
      expect(meta.sent.some((m) => m.text === "✅ *Ramesh* is now *staff*.")).toBe(true);
      // Their earlier message is read now, like any member's: a read-back quoting it.
      await processDue(deps);
      expect(meta.sent.find((m) => m.text.startsWith(READBACK_MARK))).toMatchObject({ replyTo: first.id });
    });

    it("only an owner's answer counts; \"nahi\" adds nobody", async () => {
      await post({ group: GROUP, from: NEW, text: "hello sab" });
      const ask = asks()[0];
      await post({ group: GROUP, from: STAFF, text: "supervisor", replyTo: ask.id });
      expect(await db.select().from(s.users).where(eq(s.users.phone, NEW))).toHaveLength(0);
      await post({ group: GROUP, from: OWNER, text: "nahi", replyTo: ask.id });
      expect(await db.select().from(s.users).where(eq(s.users.phone, NEW))).toHaveLength(0);
      expect(asks()).toHaveLength(1);
    });

    it("an \"ok\" they sent before having a role approves nothing once they get one", async () => {
      await post({ group: GROUP, from: STAFF, text: "Gupta Traders ko D-4012 5 pcs bhejna hai" });
      const readBack = meta.sent.find((m) => m.text.startsWith(READBACK_MARK))!;
      await post({ group: GROUP, from: NEW, text: "ok", replyTo: readBack.id });
      await post({ group: GROUP, from: OWNER, text: "supervisor", replyTo: asks()[0].id });
      await processDue(deps);
      expect((await db.select().from(s.whatsappDrafts).where(eq(s.whatsappDrafts.kind, "order")))[0].state).toBe("pending");
      expect(await db.select().from(s.orders)).toHaveLength(0);
    });

    it("someone on the list already is never reported as added", async () => {
      await post({ group: GROUP, from: NEW, text: "hello sab" });
      const ask = asks()[0];
      await post({ group: GROUP, from: OWNER, text: "staff Ramesh", replyTo: ask.id });
      meta.sent = [];
      await post({ group: GROUP, from: OWNER, text: "supervisor", replyTo: ask.id });
      expect(meta.sent.map((m) => m.text)).toEqual([expect.stringContaining("already on a team list")]);
      const [u] = await db.select().from(s.users).where(eq(s.users.phone, NEW));
      expect(u.supervisor).toBe(false);
    });

    it("reads the owner's answer strictly", () => {
      expect(parseMemberAnswer("add supervisor Ramesh")).toEqual({ role: "supervisor", name: "Ramesh" });
      expect(parseMemberAnswer("haan supervisor")).toEqual({ role: "supervisor", name: null });
      expect(parseMemberAnswer("staff bana do")).toEqual({ role: "staff", name: null });
      expect(parseMemberAnswer("haan")).toEqual({ role: "staff", name: null });
      expect(parseMemberAnswer("nahi")).toEqual({ role: "none" });
      for (const unsure of ["staff nahi", "staff mat banao", "add nahi", "ok", "kal dekhte hain"]) expect(parseMemberAnswer(unsure)).toBeNull();
    });
  });

  it("a real @mention of the bot is talking to it: answered once, tag left out of the question", async () => {
    await post({ group: GROUP, from: STAFF, text: "Gupta Traders ko D-4012 5 pcs bhejna hai" });
    await post({ group: GROUP, from: OWNER, text: "ok", replyTo: meta.sent[0].id });
    meta.sent = [];
    const q = await post({ group: GROUP, from: STAFF, text: "@919811111111 Gupta Traders ka kya haal hai?", mentions: [BOT] });
    expect(meta.sent).toEqual([{ to: GROUP, text: "Gupta Traders: D-4012 5 pcs", replyTo: q.id, id: expect.any(String) }]);
    expect(await outcome(q.id)).toBe("assistant");
  });

  it("group chatter gets nothing, and an unknown group is kept untouched", async () => {
    await post({ group: GROUP, from: STAFF, text: "aaj bahut garmi hai", untagged: true });
    const other = await post({ group: "120363999999999999@g.us", from: STAFF, text: "Gupta Traders ko D-4012 5 pcs" });
    expect(meta.sent).toEqual([]);
    expect(await outcome(other.id)).toBe("unknown_group");
  });

  it("a member WhatsApp hides the number of is never read by the AI, but shown for review (never lost)", async () => {
    const m = await post({ group: GROUP, from: STAFF, text: "Gupta Traders ko D-4012 5 pcs bhejna hai", hiddenSender: true });
    expect(await outcome(m.id)).toBe("unknown_sender");
    const [d] = await db.select().from(s.whatsappDrafts);
    expect(d).toMatchObject({ state: "pending", waMessageId: m.id });
    expect(meta.sent).toEqual([]);
  });

  it("the same message delivered twice is kept and handled once", async () => {
    const first = await post({ group: GROUP, from: STAFF, text: "Gupta Traders ko D-4012 5 pcs bhejna hai" });
    const again = await post({ group: GROUP, from: STAFF, text: "Gupta Traders ko D-4012 5 pcs bhejna hai", id: first.id });
    expect(again.duplicates).toBe(1);
    expect(await db.select().from(s.whatsappDrafts)).toHaveLength(1);
  });
});
