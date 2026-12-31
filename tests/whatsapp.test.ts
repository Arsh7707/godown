import { beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import * as s from "@/db/schema";
import type { Db } from "@/db/types";
import { freshDb, makeCompany } from "./helpers";
import { signBody, verifySignature } from "@/whatsapp/signature";
import { parseWebhook, readMessage } from "@/whatsapp/webhook";
import { ingestWebhook } from "@/whatsapp/ingest";
import { obviousChatter, parseDecision } from "@/whatsapp/decide";
import { ClaudeClassifier, type Classifier } from "@/whatsapp/classify";
import { FakeAssistant, FakeClassifier, FakeExtractor, FakeTranscriber } from "@/whatsapp/fake-ai";
import { chatHistory, firmBooks, mentionsAgent, withoutMention, type Assistant, type AssistantInput } from "@/whatsapp/assistant";
import { SimulatorMeta, appSecret, metaApi } from "@/whatsapp/meta";
import { BACKOFF_MS, MAX_ATTEMPTS, processDue, retryEvent, type AgentDeps } from "@/whatsapp/process";
import { confidenceOf, draftEntryCaptureId, draftIdOf, wasEdited, bodyFromDraft, afterDraftSaved, memberAsUser, inboxDrafts } from "@/whatsapp/drafts";
import { pickCandidate } from "@/whatsapp/answer";
import { linkGroup } from "@/whatsapp/admin";
import { groupBody, messageBody, statusBody } from "@/whatsapp/simulator";
import { createParty } from "@/masters/service";
import { createOrder, getPending } from "@/ledger/service";
import { saveEntryWith } from "@/entries/save-core";
import { matchMention } from "@/extraction/matcher";
import type { ClaudeModel } from "@/extraction/claude";
import type { ExtractionResult } from "@/extraction/types";
import { READBACK_MARK } from "@/whatsapp/readback";

vi.mock("server-only", () => ({}));

function orderConfirmation(party: string, item: string, qty: string) {
  return expect.stringMatching(new RegExp(`^✅ \\*Order saved\\* · [^\\n]+\\nParty: \\*${party}\\*\\n• ${item} — ${qty} \\(pending: ${qty}\\)$`));
}

/** The simulator, recording what the agent says: read-backs ("📝 what I read, reply ok") apart from everything else. */
class RecordingMeta extends SimulatorMeta {
  direct: { phone: string; text: string; replyTo: string | null }[] = [];
  readBacks: { to: string; text: string; replyTo: string | null; id: string }[] = [];
  async sendDirectText(phone: string, text: string, replyTo?: string | null) {
    const r = await super.sendDirectText(phone, text, replyTo);
    if (text.startsWith(READBACK_MARK)) this.readBacks.push({ to: phone, text, replyTo: replyTo ?? null, id: r.messageId });
    else this.direct.push({ phone, text, replyTo: replyTo ?? null });
    return r;
  }
  sent: { group: string; text: string; replyTo: string | null; id: string }[] = [];
  failNext = 0;
  async sendGroupText(group: string, text: string, replyTo?: string | null) {
    if (this.failNext > 0) {
      this.failNext--;
      throw new Error("network down");
    }
    const r = await super.sendGroupText(group, text, replyTo);
    if (text.startsWith(READBACK_MARK)) this.readBacks.push({ to: group, text, replyTo: replyTo ?? null, id: r.messageId });
    else this.sent.push({ group, text, replyTo: replyTo ?? null, id: r.messageId });
    return r;
  }
}

let db: Db;
let co: Awaited<ReturnType<typeof makeCompany>>;
let meta: RecordingMeta;
let clock: Date;
let classifier: Classifier;
let assistant: Assistant;
let deps: AgentDeps;
const files = new Map<string, Buffer>();
const GROUP = "120363000000000001@g.us";

async function group(companyId: string, waGroupId = GROUP, language: "hi" | "en" = "en") {
  const [g] = await db.insert(s.whatsappGroups).values({ companyId, waGroupId, language }).returning();
  return g;
}

/**
 * Post a message in the group (as Meta would) and run the agent. In a group the agent only
 * reads what tags it, so a new message tags it ("@Godown …", or in a photo's caption) unless
 * `untagged`; a voice note can't carry a tag, so it is followed by a bare "@Godown" reply to it.
 */
async function post(m: Parameters<typeof messageBody>[0] & { untagged?: boolean }) {
  const { untagged, ...sim } = m;
  const tag = !untagged && !!sim.group && !sim.replyTo;
  if (tag && !sim.image && !sim.audio && !mentionsAgent(sim.text)) sim.text = `@Godown ${sim.text ?? ""}`;
  if (tag && sim.image && !mentionsAgent(sim.caption)) sim.caption = `@Godown ${sim.caption ?? ""}`.trim();
  const { id, body } = messageBody(sim);
  const r = await ingestWebhook(db, body);
  await processDue(deps);
  if (tag && sim.audio) {
    await ingestWebhook(db, messageBody({ group: sim.group, from: sim.from, text: "@Godown", replyTo: id }).body);
    await processDue(deps);
  }
  return { id, ...r };
}

const drafts = (companyId = co.company.id) => db.select().from(s.whatsappDrafts).where(eq(s.whatsappDrafts.companyId, companyId)).orderBy(s.whatsappDrafts.createdAt);
const events = () => db.select().from(s.whatsappEvents).orderBy(s.whatsappEvents.receivedAt);
const OWNER = "+919800000001";
const STAFF = "+919800000002";
const VIEWER = "+919800000003";

beforeEach(async () => {
  db = await freshDb();
  co = await makeCompany(db);
  meta = new RecordingMeta();
  clock = new Date();
  classifier = new FakeClassifier();
  assistant = new FakeAssistant();
  deps = {
    db,
    meta,
    files: { put: async (k, d) => void files.set(k, d) },
    readers: () => ({ reading: { extractor: new FakeExtractor(), transcriber: new FakeTranscriber(), timeoutMs: 5000 }, classifier, assistant }),
    now: () => clock,
  };
});

describe("webhook signature", () => {
  const secret = "app-secret";
  const body = JSON.stringify({ entry: [] });
  it("accepts Meta's sha256 HMAC of the exact body", () => {
    expect(verifySignature(body, signBody(body, secret), secret)).toBe(true);
  });
  it("refuses a wrong secret, a changed body, a missing or malformed header", () => {
    expect(verifySignature(body, signBody(body, "other"), secret)).toBe(false);
    expect(verifySignature(`${body} `, signBody(body, secret), secret)).toBe(false);
    expect(verifySignature(body, null, secret)).toBe(false);
    expect(verifySignature(body, "sha1=abc", secret)).toBe(false);
    expect(verifySignature(body, signBody(body, secret), "")).toBe(false);
  });
  it("live mode has no secret unless set; the simulator signs with a test one", () => {
    expect(appSecret({ WHATSAPP_MODE: "live" })).toBeNull();
    expect(appSecret({ WHATSAPP_MODE: "live", WHATSAPP_APP_SECRET: "x" })).toBe("x");
    expect(appSecret({})).toBeTruthy();
    expect(() => metaApi({ WHATSAPP_MODE: "live" })).toThrow(/WHATSAPP_ACCESS_TOKEN/);
    expect(metaApi({}).mode).toBe("simulator");
  });
});

describe("webhook parsing", () => {
  it("reads a group text message: group, sender phone, id, quoted message", () => {
    const { body } = messageBody({ group: GROUP, from: "+919800000002", text: "hi", replyTo: "wamid.X", id: "wamid.A" });
    const [e] = parseWebhook(body);
    expect(e).toMatchObject({ type: "message", dedupeKey: "msg:wamid.A", waGroupId: GROUP, waMessageId: "wamid.A", senderPhone: "+919800000002" });
    expect(readMessage(e.payload)).toMatchObject({ kind: "text", text: "hi", replyTo: "wamid.X" });
  });
  it("reads photos and voice notes as media", () => {
    const [img] = parseWebhook(messageBody({ group: GROUP, from: STAFF, image: "slip-order.jpg", caption: "Sharma" }).body);
    expect(readMessage(img.payload)).toMatchObject({ kind: "image", mediaId: "slip-order.jpg", text: "Sharma", mimeType: "image/jpeg" });
    const [voice] = parseWebhook(messageBody({ group: GROUP, from: STAFF, audio: "voice-order.ogg" }).body);
    expect(readMessage(voice.payload)).toMatchObject({ kind: "audio", mediaId: "voice-order.ogg" });
  });
  it("reads statuses and all four group update fields", () => {
    expect(parseWebhook(statusBody("wamid.S", GROUP, "delivered", "+919800000001"))[0]).toMatchObject({ type: "status", waMessageId: "wamid.S", waGroupId: GROUP });
    for (const [field, type] of [
      ["group_lifecycle_update", "group_lifecycle"],
      ["group_participants_update", "group_participants"],
      ["group_settings_update", "group_settings"],
      ["group_status_update", "group_status"],
    ] as const) {
      expect(parseWebhook(groupBody(field, GROUP, { type: "x" }))[0]).toMatchObject({ type, waGroupId: GROUP });
    }
  });
  it("never throws on junk", () => {
    for (const junk of [null, 1, "x", [], { entry: "no" }, { entry: [{ changes: [{ field: "messages", value: { messages: [{}] } }] }] }]) expect(() => parseWebhook(junk)).not.toThrow();
  });
});

describe("storing webhooks", () => {
  it("keeps every body, and a message delivered twice once", async () => {
    await group(co.company.id);
    const { body } = messageBody({ group: GROUP, from: STAFF, text: "@Godown Gupta Traders ko Cotton Poplin 30 meter bhejna hai", id: "wamid.dup" });
    const a = await ingestWebhook(db, body);
    const b = await ingestWebhook(db, body);
    expect(a.newEventIds).toHaveLength(1);
    expect(b).toMatchObject({ newEventIds: [], duplicates: 1 });
    expect(await db.select().from(s.whatsappWebhooks)).toHaveLength(2);
    await processDue(deps);
    expect(await drafts()).toHaveLength(1);
  });
  it("webhook bodies can't be changed or deleted", async () => {
    const { webhookId } = await ingestWebhook(db, { entry: [] });
    await expect(db.update(s.whatsappWebhooks).set({ body: {} }).where(eq(s.whatsappWebhooks.id, webhookId))).rejects.toThrow();
    await expect(db.delete(s.whatsappWebhooks).where(eq(s.whatsappWebhooks.id, webhookId))).rejects.toThrow();
  });
});

describe("approval replies", () => {
  it("approve only when the whole reply is an approval", () => {
    for (const t of ["ok", "OK", "Ok ji", "theek hai", "haan", "हाँ जी", "ठीक है", "👍", "✅", "done", "haan bhai ok"]) expect(parseDecision(t), t).toEqual({ action: "approve" });
    for (const t of ["ok but 40 not 30", "ok kal bhejna", "20 pcs", "", "kya?", "sharma ka kitna hua", "ok ok ok ok ok ok"]) expect(parseDecision(t), t).toBeNull();
  });
  it("a no word rejects, with the reply as the reason", () => {
    expect(parseDecision("nahi, ye galat hai")).toEqual({ action: "reject", reason: "nahi, ye galat hai" });
    expect(parseDecision("❌")).toMatchObject({ action: "reject" });
  });
  it("approve in Punjabi: romanised and Gurmukhi", () => {
    for (const t of ["hanji", "Hanji 👍", "theek aa", "thik aa", "theek aa ji", "sahi aa", "aaho", "ਹਾਂ ਜੀ", "ਹਾਂਜੀ", "ਠੀਕ ਆ", "ਠੀਕ ਹੈ", "ਠੀਕ ਹੈ ਜੀ", "ਸਹੀ ਆ"]) expect(parseDecision(t), t).toEqual({ action: "approve" });
    for (const t of ["aa", "aa jao", "theek nahi", "theek aa par 6 pcs", "hanji kal bhejna", "ਠੀਕ ਨਹੀਂ"]) expect(parseDecision(t), t).toBeNull();
  });
  it("only a bare no rejects", () => {
    for (const t of ["nahi", "No", "cancel", "galat hai", "mat karo", "rehne do", "nahi chahiye", "don't save", "do not save", "nahi nahi", "cancel kar do", "order cancel karo", "wrong party", "ਨਹੀਂ", "रहने दो", "👎"])
      expect(parseDecision(t), t).toEqual({ action: "reject", reason: t });
  });
  it("a no that says what is right instead is a correction, not a rejection", () => {
    for (const t of ["nahi, party Mehta hai", "nahi Mehta hai", "nahi Sharma nahi Mehta", "galat, poplin hai", "no, Gupta", "nahi, do", "nahi do chahiye", "not ok", "do"])
      expect(parseDecision(t), t).toBeNull();
  });
  it("picks from a which-party question by number or name", () => {
    const c = [
      { id: "a", name: "Sharma Textiles" },
      { id: "b", name: "Sharma Fabrics" },
    ];
    expect(pickCandidate("2", c)?.id).toBe("b");
    expect(pickCandidate("Sharma Textiles", c)?.id).toBe("a");
    expect(pickCandidate("9", c)).toBeNull();
  });
});

describe("classification", () => {
  it("greetings, thanks and emoji are chatter without asking the AI", () => {
    for (const t of ["Good morning ji 🙏", "ok", "thank you", "🙏🙏", "जय श्री राम", "hmm"]) expect(obviousChatter(t), t).toBe(true);
    for (const t of ["Sharma ko 20 pcs", "kitna pending hai Sharma ka?", "ok 20 aur bhejo"]) expect(obviousChatter(t), t).toBe(false);
  });
  it("Punjabi greetings are chatter, but the words alone in business talk are not", () => {
    for (const t of ["sat sri akal", "Sat Sri Akal ji 🙏", "ssa", "ssa ji", "ਸਤਿ ਸ੍ਰੀ ਅਕਾਲ", "ਸਤਿ ਸ਼੍ਰੀ ਅਕਾਲ ਜੀ"]) expect(obviousChatter(t), t).toBe(true);
    for (const t of ["sat", "sat sri akal Sharma ka maal bhejo"]) expect(obviousChatter(t), t).toBe(false);
  });
  it("the fake sorts the fixture kinds", async () => {
    const c = new FakeClassifier();
    const k = async (text: string) => (await c.classify({ text, fromVoice: false })).kind;
    expect(await k("Sharma ko D-4012 20 pcs bhejna hai")).toBe("order");
    expect(await k("Sharma ka maal gaya, D-4012 10 pcs")).toBe("dispatch");
    expect(await k("kitna pending hai Sharma ka?")).toBe("pending_question");
    expect(await k("aaj bahut garmi hai")).toBe("chatter");
    expect(await k("Sharma 20")).toBe("unclear");
  });
  it("the Claude classifier sends photos to the photo model only", async () => {
    const calls: string[] = [];
    const model = (name: string) => ({ json: async () => (calls.push(name), { kind: "order", confidence: 1, party: null, item: null }) }) as unknown as ClaudeModel;
    const c = new ClaudeClassifier({ simple: model("simple"), complex: model("complex") });
    await c.classify({ text: "x", fromVoice: false }, AbortSignal.timeout(1000));
    await c.classify({ text: null, image: { data: Buffer.from("x"), mimeType: "image/jpeg" }, fromVoice: false }, AbortSignal.timeout(1000));
    expect(calls).toEqual(["simple", "complex"]);
  });
});

describe("names and confidence", () => {
  it("an exact name or extra name is certain; a near one is only a suggestion; a new one is proposed", async () => {
    const parties = [{ id: "s", name: "Sharma Textiles", aliases: ["Sharma"] }];
    expect(matchMention({ asWritten: "Sharma" }, parties).status).toBe("matched");
    const near = matchMention({ asWritten: "Sharmaa" }, parties);
    expect(near.status).toBe("choose");
    expect(near.candidates[0].score).toBeGreaterThanOrEqual(0.75);
    const none = matchMention({ asWritten: "Verma Cloth" }, parties);
    expect(none).toMatchObject({ status: "choose", candidates: [] });
  });
  it("per-field confidence: the weakest field is the overall", () => {
    const entry = {
      draft: { party: { status: "choose", mention: "Sharmaa", candidates: [{ id: "s", name: "Sharma", score: 0.95 }] }, lines: [{ item: { status: "matched", id: "i", name: "D", mention: "D", candidates: [] }, quantity: "20" }] },
      issues: [],
      readyToConfirm: false,
    } as unknown as Parameters<typeof confidenceOf>[0];
    expect(confidenceOf(entry, 0.9)).toEqual({ overall: 0.9, kind: 0.9, party: 0.95, lines: [{ item: 1, quantity: 1 }] });
    expect(confidenceOf(null, 0.5).overall).toBe(0);
  });
  it("a draft's save id names the draft, and nothing else does", () => {
    const id = "123e4567-e89b-42d3-a456-426614174000";
    expect(draftIdOf(draftEntryCaptureId(id))).toBe(id);
    expect(draftIdOf("capture-1-0")).toBeNull();
    expect(draftIdOf(`wa-${id}-1`)).toBeNull();
  });
});

describe("messages into drafts", () => {
  beforeEach(async () => {
    await group(co.company.id);
  });

  it("a Hinglish order becomes a draft, nothing is saved, and the agent says once what it read", async () => {
    await post({ group: GROUP, from: STAFF, text: "Sharma ko D-4012 20 pcs bhejna hai, Cotton Poplin 15 meter" });
    const [d] = await drafts();
    expect(d).toMatchObject({ kind: "order", state: "pending", flag: null, inputMethod: "text", senderPhone: STAFF });
    const r = d.result as Extract<ExtractionResult, { ok: true }>;
    expect(r.entries[0].draft.party).toMatchObject({ status: "matched", id: co.sharma.id });
    expect(r.entries[0].draft.lines.map((l) => [l.item.status === "matched" && l.item.id, l.quantity])).toEqual([
      [co.d4012.id, "20"],
      [co.cotton.id, "15"],
    ]);
    expect(r.entries[0].readyToConfirm).toBe(true);
    expect(await db.select().from(s.orders)).toHaveLength(0);
    expect(meta.sent).toHaveLength(0);
    expect(meta.readBacks).toHaveLength(1);
    expect(meta.readBacks[0].text).toContain("Sharma Textiles");
    expect(meta.readBacks[0].text).toContain("• D-4012 — 20 pcs");
    expect(meta.readBacks[0].text).toContain("Reply *ok* to this message");
    expect(meta.readBacks[0].replyTo).toBe(d.waMessageId);
  });

  it("a voice note is kept, heard and read", async () => {
    await post({ group: GROUP, from: STAFF, audio: "voice-order.ogg" });
    const [d] = await drafts();
    expect(d).toMatchObject({ kind: "order", inputMethod: "voice" });
    expect(d.audioAttachmentId).toBeTruthy();
    expect(d.sourceText).toContain("Gupta Traders");
    const [att] = await db.select().from(s.attachments).where(eq(s.attachments.id, d.audioAttachmentId!));
    expect(att).toMatchObject({ kind: "voice_note", companyId: co.company.id });
    expect(files.has(att.storageKey)).toBe(true);
  });

  it("a slip photo is kept and read", async () => {
    await post({ group: GROUP, from: OWNER, image: "slip-order.jpg" });
    const [d] = await drafts();
    expect(d).toMatchObject({ kind: "order", inputMethod: "photo" });
    expect(d.imageAttachmentId).toBeTruthy();
    const r = d.result as Extract<ExtractionResult, { ok: true }>;
    expect(r.entries[0].draft.lines).toHaveLength(2);
  });

  it("in a group, nothing untagged is read or answered, and it costs no AI call", async () => {
    let calls = 0;
    classifier = { classify: async (i) => (calls++, new FakeClassifier().classify(i)) };
    await post({ group: GROUP, from: STAFF, text: "Good morning ji 🙏", untagged: true });
    await post({ group: GROUP, from: STAFF, text: "aaj bahut garmi hai", untagged: true });
    await post({ group: GROUP, from: STAFF, text: "Gupta Traders ko D-4012 5 pcs bhejna hai", untagged: true });
    await post({ group: GROUP, from: "+919899999999", text: "Sharma ko 10 pcs", untagged: true });
    expect(calls).toBe(0);
    expect(await drafts()).toHaveLength(0);
    expect(meta.sent).toHaveLength(0);
    expect(meta.readBacks).toHaveLength(0);
    expect((await events()).map((e) => e.outcome)).toEqual(["not_tagged", "not_tagged", "not_tagged", "not_tagged"]);
  });

  it("a tagged message reaches the AI even when it reads like chatter", async () => {
    let calls = 0;
    classifier = { classify: async (i) => (calls++, new FakeClassifier().classify(i)) };
    await post({ group: GROUP, from: STAFF, text: "aaj bahut garmi hai" });
    expect(calls).toBe(1);
    expect(await drafts()).toHaveLength(0);
  });

  it("an order passed over for having no tag is read when someone replies to it with just @Godown", async () => {
    const order = await post({ group: GROUP, from: STAFF, text: "Gupta Traders ko D-4012 5 pcs bhejna hai", untagged: true });
    expect(meta.readBacks).toHaveLength(0);
    await post({ group: GROUP, from: OWNER, text: "@Godown", replyTo: order.id });
    const [d] = await drafts();
    expect(d).toMatchObject({ kind: "order", state: "pending", waMessageId: order.id, senderPhone: STAFF });
    expect(meta.readBacks).toHaveLength(1);
    expect(meta.readBacks[0].replyTo).toBe(order.id);
    // Then "ok" under the order (or the read-back) saves it, untagged.
    await post({ group: GROUP, from: OWNER, text: "ok", replyTo: meta.readBacks[0].id });
    expect(await db.select().from(s.orders)).toHaveLength(1);
  });

  it("a photo is read when its caption tags the agent", async () => {
    await post({ group: GROUP, from: STAFF, image: "slip-order.jpg", untagged: true });
    expect(await drafts()).toHaveLength(0);
    await post({ group: GROUP, from: STAFF, image: "slip-order.jpg", caption: "@Godown" , untagged: true });
    expect(await drafts()).toHaveLength(1);
  });

  it("an unclear business message becomes a needs-review draft, never dropped", async () => {
    await post({ group: GROUP, from: STAFF, text: "Sharma 20" });
    expect(await drafts()).toMatchObject([{ kind: "unclear", flag: "needs_review", sourceText: "Sharma 20" }]);
  });

  it("a party the firm doesn't have is proposed for a person to confirm", async () => {
    await post({ group: GROUP, from: STAFF, text: "Verma Cloth ko D-4012 8 pcs bhejna hai" });
    const [d] = await drafts();
    const r = d.result as Extract<ExtractionResult, { ok: true }>;
    expect(r.entries[0].draft.party).toMatchObject({ status: "choose", mention: "Verma Cloth", candidates: [] });
    expect(r.entries[0].readyToConfirm).toBe(false);
    expect((d.confidence as { party: number }).party).toBe(0);
  });

  it("an unknown group is kept and nothing else happens", async () => {
    await post({ group: "other@g.us", from: STAFF, text: "Sharma ko D-4012 20 pcs bhejna hai" });
    expect(await events()).toMatchObject([{ state: "unrouted", outcome: "unknown_group", companyId: null }]);
    expect(await drafts()).toHaveLength(0);
    expect(meta.sent).toHaveLength(0);
  });

  it("a number that isn't in the firm: not read, not answered, shown for review", async () => {
    let calls = 0;
    classifier = { classify: async (i) => (calls++, new FakeClassifier().classify(i)) };
    await post({ group: GROUP, from: "+919999999999", text: "kitna pending hai Sharma ka?" });
    expect(calls).toBe(0);
    // Only the one question to the owners about this person; nothing from the books.
    expect(meta.sent.map((m) => m.text)).toEqual([expect.stringMatching(/^👋 New member: \*\+91 99999 99999\*/)]);
    expect(await drafts()).toMatchObject([{ flag: "unknown_sender", senderUserId: null }]);
  });
});

describe("approving", () => {
  beforeEach(async () => {
    await group(co.company.id);
  });

  it("e2e: order → draft → owner replies ok → order saved, one confirmation with the pending balance", async () => {
    const order = await post({ group: GROUP, from: STAFF, text: "Gupta Traders ko D-4012 5 pcs bhejna hai" });
    const reply = await post({ group: GROUP, from: OWNER, text: "theek hai", replyTo: order.id });
    const [d] = await drafts();
    expect(d).toMatchObject({ state: "approved", decidedVia: "reply", decidedBy: co.owner.userId });
    const [o] = await db.select().from(s.orders);
    expect(o).toMatchObject({ id: d.entityId, captureId: draftEntryCaptureId(d.id) });
    const [rev] = await db.select().from(s.orderRevisions).where(eq(s.orderRevisions.orderId, o.id));
    expect(rev).toMatchObject({ channel: "whatsapp", partyId: co.gupta.id });
    const pending = await getPending(db, co.owner, { partyId: co.gupta.id });
    expect(pending.byParty[0].balance).toBe(500);
    expect(meta.sent).toEqual([{ group: GROUP, text: orderConfirmation("Gupta Traders", "D-4012", "5 pcs"), replyTo: order.id, id: expect.any(String) }]);
    expect((await events()).find((e) => e.waMessageId === reply.id)?.outcome).toBe("reply:approved");
    const audit = await db.select().from(s.auditLog).where(eq(s.auditLog.action, "whatsapp.approve"));
    expect(audit).toHaveLength(1);
  });

  it("e2e: partial dispatch → confirmation omits the balance retained in the ledger", async () => {
    const order = await post({ group: GROUP, from: STAFF, text: "Gupta Traders ko Cotton Poplin 30 meter bhejna hai" });
    await post({ group: GROUP, from: OWNER, text: "ok", replyTo: order.id });
    const sent = await post({ group: GROUP, from: STAFF, text: "Gupta Traders ka maal gaya, Cotton Poplin 12 meter" });
    await post({ group: GROUP, from: OWNER, text: "👍", replyTo: sent.id });
    const ds = await drafts();
    expect(ds.map((d) => [d.kind, d.state])).toEqual([
      ["order", "approved"],
      ["dispatch", "approved"],
    ]);
    expect(await db.select().from(s.dispatches)).toHaveLength(1);
    expect(meta.sent.map((m) => m.text)).toEqual([orderConfirmation("Gupta Traders", "Cotton Poplin", "30 meter"), expect.stringMatching(/^✅ \*Dispatch saved\* · .+\nParty: \*Gupta Traders\*\n• Cotton Poplin — 12 meter$/)]);
    expect((await getPending(db, co.owner, { partyId: co.gupta.id })).byParty[0].balance).toBe(1800);
  });

  it("a stray ok approves nothing", async () => {
    await post({ group: GROUP, from: STAFF, text: "Gupta Traders ko D-4012 5 pcs bhejna hai" });
    await post({ group: GROUP, from: OWNER, text: "ok" });
    await post({ group: GROUP, from: OWNER, text: "ok", replyTo: "wamid.some-other-message" });
    expect((await drafts())[0].state).toBe("pending");
    expect(await db.select().from(s.orders)).toHaveLength(0);
  });

  it("staff who aren't supervisors and viewers can't approve by reply; the try is recorded", async () => {
    const order = await post({ group: GROUP, from: STAFF, text: "Gupta Traders ko D-4012 7 pcs bhejna hai" });
    await post({ group: GROUP, from: STAFF, text: "ok", replyTo: order.id });
    await post({ group: GROUP, from: VIEWER, text: "ok", replyTo: order.id });
    expect((await drafts())[0].state).toBe("pending");
    expect(await db.select().from(s.orders)).toHaveLength(0);
    expect(meta.sent).toHaveLength(0);
    expect(await db.select().from(s.auditLog).where(eq(s.auditLog.action, "whatsapp.denied"))).toHaveLength(2);
    // A supervisor may.
    await db.update(s.users).set({ supervisor: true }).where(eq(s.users.id, co.staff.userId));
    await post({ group: GROUP, from: STAFF, text: "haan", replyTo: order.id });
    expect((await drafts())[0].state).toBe("approved");
  });

  it("a new party is shown as new, and \"ok\" creates it and saves the order: no app needed", async () => {
    const order = await post({ group: GROUP, from: STAFF, text: "Verma Cloth ko D-4012 8 pcs bhejna hai" });
    expect(meta.readBacks[0].text).toContain("Party: *Verma Cloth* _(new party)_");
    // "ok" to the agent's read-back works the same as "ok" to the order message.
    await post({ group: GROUP, from: OWNER, text: "ok", replyTo: meta.readBacks[0].id });
    expect((await drafts())[0].state).toBe("approved");
    const [p] = await db.select().from(s.parties).where(eq(s.parties.name, "Verma Cloth"));
    expect(p).toBeTruthy();
    const [o] = await db.select().from(s.orders);
    const [rev] = await db.select().from(s.orderRevisions).where(eq(s.orderRevisions.orderId, o.id));
    expect(rev.partyId).toBe(p.id);
    expect(meta.sent.map((m) => m.text)).toEqual([orderConfirmation("Verma Cloth", "D-4012", "8 pcs")]);
    expect(order.id).toBe(meta.sent[0].replyTo);
  });

  it("a new item is created with the unit said", async () => {
    await post({ group: GROUP, from: STAFF, text: "Gupta Traders ko Silk Saree 4 pcs bhejna hai" });
    expect(meta.readBacks[0].text).toContain("• Silk Saree — 4 pcs _(new item)_");
    await post({ group: GROUP, from: OWNER, text: "ok", replyTo: meta.readBacks[0].id });
    const [it] = await db.select().from(s.items).where(eq(s.items.name, "Silk Saree"));
    expect(it).toMatchObject({ unit: "pcs" });
    expect(meta.sent.map((m) => m.text)).toEqual([orderConfirmation("Gupta Traders", "Silk Saree", "4 pcs")]);
  });

  it("a reply that isn't ok or no is a correction: read again, shown again, saved only on ok", async () => {
    const order = await post({ group: GROUP, from: STAFF, text: "Gupta Traders ko D-4012 5 pcs bhejna hai" });
    await post({ group: GROUP, from: OWNER, text: "nahi, 6 pcs", replyTo: meta.readBacks[0].id });
    const ds = await drafts();
    expect(ds.map((d) => [d.state, d.reason?.startsWith("corrected") ?? false])).toEqual([
      ["rejected", true],
      ["pending", false],
    ]);
    expect(meta.readBacks).toHaveLength(2);
    expect(meta.readBacks[1].text).toContain("• D-4012 — 6 pcs");
    expect(await db.select().from(s.orders)).toHaveLength(0);
    await post({ group: GROUP, from: OWNER, text: "ok", replyTo: meta.readBacks[1].id });
    expect((await drafts())[1].state).toBe("approved");
    expect(meta.sent.map((m) => m.text)).toEqual([orderConfirmation("Gupta Traders", "D-4012", "6 pcs")]);
    // The first message has nothing pending any more.
    await post({ group: GROUP, from: OWNER, text: "ok", replyTo: order.id });
    expect(await db.select().from(s.orders)).toHaveLength(1);
  });

  it("only the sender or an approver may correct", async () => {
    await post({ group: GROUP, from: OWNER, text: "Gupta Traders ko D-4012 5 pcs bhejna hai" });
    await post({ group: GROUP, from: VIEWER, text: "9 pcs", replyTo: meta.readBacks[0].id });
    expect((await drafts()).map((d) => d.state)).toEqual(["pending"]);
    expect(meta.readBacks).toHaveLength(1);
  });

  it("missing details are asked for in the chat, and a correction fills them", async () => {
    await post({ group: GROUP, from: STAFF, text: "Gupta Traders ko D-4012 bhejna hai" });
    expect(meta.readBacks[0].text).toContain("Not clear: how many");
    await post({ group: GROUP, from: OWNER, text: "ok", replyTo: meta.readBacks[0].id });
    expect((await drafts())[0].state).toBe("pending");
    expect(await db.select().from(s.orders)).toHaveLength(0);
    await post({ group: GROUP, from: OWNER, text: "3 pcs", replyTo: meta.readBacks[0].id });
    const last = meta.readBacks.at(-1)!;
    expect(last.text).toContain("• D-4012 — 3 pcs");
    await post({ group: GROUP, from: OWNER, text: "ok", replyTo: last.id });
    expect(await db.select().from(s.orders)).toHaveLength(1);
  });

  it("auto-approve (off by default): an owner's order with every name known is saved at once", async () => {
    await post({ group: GROUP, from: OWNER, text: "Gupta Traders ko D-4012 2 pcs bhejna hai" });
    expect(await db.select().from(s.orders)).toHaveLength(0);
    await db.update(s.whatsappGroups).set({ autoApprove: true });
    await post({ group: GROUP, from: OWNER, text: "Gupta Traders ko D-4012 3 pcs bhejna hai" });
    expect(await db.select().from(s.orders)).toHaveLength(1);
    expect((await drafts())[1]).toMatchObject({ state: "approved", decidedVia: "auto" });
    expect(meta.sent.map((m) => m.text)).toEqual([orderConfirmation("Gupta Traders", "D-4012", "3 pcs")]);
    // Not from staff, and not with a new name: those still wait for "ok".
    await post({ group: GROUP, from: STAFF, text: "Gupta Traders ko D-4012 4 pcs bhejna hai" });
    await post({ group: GROUP, from: OWNER, text: "Verma Cloth ko D-4012 1 pcs bhejna hai" });
    expect(await db.select().from(s.orders)).toHaveLength(1);
    expect(meta.readBacks).toHaveLength(3);
  });

  it("\"nahi, party … hai\" corrects the draft instead of throwing it away", async () => {
    const order = await post({ group: GROUP, from: STAFF, text: "Gupta Traders ko D-4012 5 pcs bhejna hai" });
    await post({ group: GROUP, from: OWNER, text: "nahi, party Sharma Textiles hai", replyTo: order.id });
    expect((await events()).at(-1)!.outcome).toBe("corrected:1");
    expect((await drafts()).map((d) => d.state)).toEqual(["rejected", "pending"]);
  });

  it("rejecting by reply says nothing and records who and why", async () => {
    const order = await post({ group: GROUP, from: STAFF, text: "Gupta Traders ko D-4012 5 pcs bhejna hai" });
    await post({ group: GROUP, from: OWNER, text: "nahi, galat party", replyTo: order.id });
    expect(await drafts()).toMatchObject([{ state: "rejected", decidedBy: co.owner.userId, reason: "nahi, galat party", decidedVia: "reply" }]);
    expect(meta.sent).toHaveLength(0);
  });

  it("approving in the app goes through the same save, once, and is marked edited when changed", async () => {
    await post({ group: GROUP, from: STAFF, text: "Gupta Traders ko D-4012 5 pcs bhejna hai" });
    const [d] = await drafts();
    const owner = (await memberAsUser(db, co.owner.userId))!;
    const body = { ...bodyFromDraft(d)!, lines: [{ itemId: co.d4012.id, quantity: "6", unit: null }] };
    expect(wasEdited(d, body)).toBe(true);
    expect(wasEdited(d, bodyFromDraft(d)!)).toBe(false);
    const first = await saveEntryWith(db, owner, "order", body, { channel: "whatsapp" });
    const again = await saveEntryWith(db, owner, "order", body, { channel: "whatsapp" });
    expect(again.result.duplicate).toBe(true);
    expect(await afterDraftSaved(db, d, owner, { body, entityId: "orderId" in first.result ? first.result.orderId : null, via: "app" })).toBe(true);
    expect(await afterDraftSaved(db, d, owner, { body, entityId: null, via: "app" })).toBe(false);
    expect((await drafts())[0].state).toBe("edited");
    // A late "ok" in the group changes nothing.
    await post({ group: GROUP, from: OWNER, text: "ok", replyTo: d.waMessageId });
    expect(await db.select().from(s.orders)).toHaveLength(1);
    await processDue(deps);
    expect(meta.sent).toHaveLength(1);
  });

  it("several approvals at once go out as one message", async () => {
    const a = await post({ group: GROUP, from: STAFF, text: "Gupta Traders ko D-4012 1 pcs bhejna hai" });
    const b = await post({ group: GROUP, from: STAFF, text: "Sharma ko D-4012 2 pcs bhejna hai" });
    for (const [id, m] of [
      [a.id, "wamid.r1"],
      [b.id, "wamid.r2"],
    ])
      await ingestWebhook(db, messageBody({ group: GROUP, from: OWNER, text: "ok", replyTo: id, id: m }).body);
    await processDue(deps);
    expect(meta.sent).toHaveLength(1);
    expect(meta.sent[0].text.match(/^✅ \*Order saved\* · /gm)).toHaveLength(2);
    expect(meta.sent[0].text).toContain("Party: *Gupta Traders*\n• D-4012 — 1 pcs");
    expect(meta.sent[0].text).toContain("Party: *Sharma Textiles*\n• D-4012 — 2 pcs");
    expect(meta.sent[0].replyTo).toBeNull();
  });
});

describe("pending questions", () => {
  beforeEach(async () => {
    await group(co.company.id);
    await createOrder(db, co.staff, { captureId: "o1", channel: "app", inputMethod: "form", partyId: co.sharma.id, orderDate: "2026-10-01", lines: [{ itemId: co.d4012.id, quantity: 20 }] });
  });

  it("answers from the ledger, quoting the question, once", async () => {
    const q = await post({ group: GROUP, from: STAFF, text: "kitna pending hai Sharma ka?" });
    expect(meta.sent).toEqual([{ group: GROUP, text: "*Sharma Textiles* pending\n• D-4012 — 20 pcs", replyTo: q.id, id: expect.any(String) }]);
    await processDue(deps);
    expect(meta.sent).toHaveLength(1);
    expect(await drafts()).toHaveLength(0);
  });

  it("asks one short question when the party could be several, and answers the pick", async () => {
    await createParty(db, co.owner, { name: "Sharma Fabrics" });
    classifier = { classify: async () => ({ kind: "pending_question", confidence: 0.9, party: "Sharmaa", item: null }) };
    await post({ group: GROUP, from: STAFF, text: "sharmaa ka kitna baaki?" });
    expect(meta.sent[0].text).toMatch(/^Which party\?\n1\. Sharma/);
    await post({ group: GROUP, from: STAFF, text: meta.sent[0].text.includes("1. Sharma Textiles") ? "1" : "2", replyTo: meta.sent[0].id });
    expect(meta.sent[1].text).toBe("*Sharma Textiles* pending\n• D-4012 — 20 pcs");
  });

  it("answers in Hinglish in a Hindi group", async () => {
    await db.update(s.whatsappGroups).set({ language: "hi" });
    await post({ group: GROUP, from: STAFF, text: "kitna pending hai Sharma ka?" });
    expect(meta.sent[0].text).toBe("*Sharma Textiles* ka baaki\n• D-4012 — 20 pcs");
  });

  it("a Hindi group gets Hinglish read-backs and confirmations, never Devanagari", async () => {
    await db.update(s.whatsappGroups).set({ language: "hi" });
    await post({ group: GROUP, from: STAFF, text: "Sharma Textiles ko D-4012 5 pcs bhejna hai" });
    const rb = meta.readBacks[0];
    expect(rb.text).toBe("📝 *Naya order*\nParty: *Sharma Textiles*\n• D-4012 — 5 pcs\n\nSahi hai? Is message pe *ok* reply karo.\nGalat hai? Sahi detail reply karo.");
    await post({ group: GROUP, from: OWNER, text: "ok", replyTo: rb.id });
    const confirmation = meta.sent.find((m) => m.text.startsWith("✅"));
    expect(confirmation?.text).toMatch(/^✅ \*Order save ho gaya\* · [^\n]+\nParty: \*Sharma Textiles\*\n• D-4012 — 5 pcs \(baaki: 25 pcs\)$/);
    for (const m of [...meta.readBacks, ...meta.sent]) expect(m.text).not.toMatch(/[\u0900-\u097F]/);
  });
});

describe("tenant isolation", () => {
  it("a message only ever reaches the firm whose group it was posted in", async () => {
    const other = await makeCompany(db, "Other Firm");
    await group(co.company.id, GROUP);
    await group(other.company.id, "other-group@g.us");
    const [otherOwner] = await db.insert(s.users).values({ companyId: other.company.id, phone: "+919700000001", name: "Other owner", role: "owner" }).returning();

    const order = await post({ group: GROUP, from: STAFF, text: "Gupta Traders ko D-4012 5 pcs bhejna hai" });
    // The other firm's owner, posting in our group, is a stranger here.
    await post({ group: GROUP, from: otherOwner.phone, text: "ok", replyTo: order.id });
    // And replying in their own group to our message id does nothing to our draft.
    await post({ group: "other-group@g.us", from: otherOwner.phone, text: "ok", replyTo: order.id });
    // Asking in their group answers from their ledger, with their parties.
    await post({ group: "other-group@g.us", from: otherOwner.phone, text: "kitna pending hai Gupta Traders ka?" });

    const ours = await drafts(co.company.id);
    expect(ours.map((d) => d.state)).toEqual(["pending"]);
    expect(ours[0].result).toMatchObject({ entries: [{ draft: { party: { id: co.gupta.id } } }] });
    expect((await inboxDrafts(db, other.company.id)).pending.every((d) => d.companyId === other.company.id)).toBe(true);
    expect(await db.select().from(s.orders)).toHaveLength(0);
    // In our group the other firm's owner is a new face (asked about once); in theirs, answered from their books.
    expect(meta.sent.map((m) => [m.group, m.text.slice(0, 2)])).toEqual([[GROUP, "👋"], ["other-group@g.us", "*G"]]);
    expect(meta.sent[1].text).toBe("*Gupta Traders*: nothing pending");
  });
});

describe("never losing a message", () => {
  beforeEach(async () => {
    await group(co.company.id);
  });

  it("a failing read is tried again with backoff, then lands in the Inbox to type in, with the photo", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    classifier = {
      classify: async () => {
        throw new Error("AI busy: Sharma order");
      },
    };
    await post({ group: GROUP, from: STAFF, image: "slip-order.jpg" });
    let [ev] = await events();
    expect(ev).toMatchObject({ state: "failed", attempts: 1 });
    expect(ev.nextAttemptAt.getTime() - clock.getTime()).toBe(BACKOFF_MS[0]);
    for (let i = 1; i < MAX_ATTEMPTS; i++) {
      clock = new Date(clock.getTime() + BACKOFF_MS[BACKOFF_MS.length - 1] + 1);
      await processDue(deps);
    }
    [ev] = await events();
    expect(warn).toHaveBeenCalled();
    expect(JSON.stringify(warn.mock.calls)).not.toContain("Sharma order");
    warn.mockRestore();
    expect(ev).toMatchObject({ state: "needs_manual", attempts: MAX_ATTEMPTS });
    const [d] = await drafts();
    expect(d).toMatchObject({ flag: "needs_manual", state: "pending", inputMethod: "photo" });
    expect(d.imageAttachmentId).toBeTruthy();

    // The admin's Retry, once the AI works again, replaces it with the real draft.
    classifier = new FakeClassifier();
    await retryEvent(deps, ev.id);
    expect((await drafts()).map((x) => [x.kind, x.flag])).toEqual([["order", null]]);
  });

  it("over the firm's daily AI limit: no AI call, a draft to type in", async () => {
    let calls = 0;
    classifier = { classify: async (i) => (calls++, new FakeClassifier().classify(i)) };
    deps.overAiLimit = async () => true;
    await post({ group: GROUP, from: STAFF, text: "Sharma ko D-4012 20 pcs bhejna hai" });
    expect(calls).toBe(0);
    expect(await drafts()).toMatchObject([{ flag: "needs_manual", sourceText: "Sharma ko D-4012 20 pcs bhejna hai" }]);
  });

  it("a send that fails is sent on the next run", async () => {
    await createOrder(db, co.staff, { captureId: "o1", channel: "app", inputMethod: "form", partyId: co.sharma.id, orderDate: "2026-10-01", lines: [{ itemId: co.d4012.id, quantity: 20 }] });
    meta.failNext = 1;
    await post({ group: GROUP, from: STAFF, text: "kitna pending hai Sharma ka?" });
    expect(meta.sent).toHaveLength(0);
    // Not at once (another delivery arriving must not use up the tries), but a minute later.
    await processDue(deps);
    expect(meta.sent).toHaveLength(0);
    deps.now = () => new Date(Date.now() + 61_000);
    await processDue(deps);
    expect(meta.sent).toHaveLength(1);
  });

  it("a run that starts while a reply is still being sent doesn't send it again", async () => {
    await createOrder(db, co.staff, { captureId: "o1", channel: "app", inputMethod: "form", partyId: co.sharma.id, orderDate: "2026-10-01", lines: [{ itemId: co.d4012.id, quantity: 20 }] });
    const send = meta.sendGroupText.bind(meta);
    let calls = 0;
    meta.sendGroupText = async (...a) => {
      if (++calls === 1) await processDue(deps);
      return send(...a);
    };
    await post({ group: GROUP, from: STAFF, text: "kitna pending hai Sharma ka?" });
    expect(calls).toBe(1);
  });
});

describe("delivery and group updates", () => {
  it("tracks delivery of what the agent sent", async () => {
    await group(co.company.id);
    await createOrder(db, co.staff, { captureId: "o1", channel: "app", inputMethod: "form", partyId: co.sharma.id, orderDate: "2026-10-01", lines: [{ itemId: co.d4012.id, quantity: 20 }] });
    await post({ group: GROUP, from: STAFF, text: "kitna pending hai Sharma ka?" });
    const id = meta.sent[0].id;
    for (const st of ["delivered", "sent", "read"] as const) await ingestWebhook(db, statusBody(id, GROUP, st, OWNER));
    await processDue(deps);
    const [out] = await db.select().from(s.whatsappOutbound);
    expect(out.state).toBe("read");
  });

  it("a group made by the API gets its id from the group_create webhook; suspension stops replies", async () => {
    const [g] = await db.insert(s.whatsappGroups).values({ companyId: co.company.id, requestId: "req-1" }).returning();
    await ingestWebhook(db, groupBody("group_lifecycle_update", "new@g.us", { type: "group_create", request_id: "req-1", subject: "Test Textiles · Godown", invite_link: "https://chat.whatsapp.com/abc" }));
    await processDue(deps);
    const [after] = await db.select().from(s.whatsappGroups).where(eq(s.whatsappGroups.id, g.id));
    expect(after).toMatchObject({ waGroupId: "new@g.us", inviteLink: "https://chat.whatsapp.com/abc", status: "active" });

    await ingestWebhook(db, groupBody("group_status_update", "new@g.us", { type: "group_suspend" }));
    await processDue(deps);
    await post({ group: "new@g.us", from: STAFF, text: "Gupta Traders ko D-4012 5 pcs bhejna hai" });
    expect(await drafts()).toHaveLength(0);
    expect((await db.select().from(s.whatsappGroups).where(and(eq(s.whatsappGroups.id, g.id))))[0].status).toBe("suspended");

    await ingestWebhook(db, groupBody("group_participants_update", "new@g.us", { type: "group_participants_add", reason: "invite_link", added_participants: [{ wa_id: "919800000002" }] }));
    await processDue(deps);
    expect((await events()).at(-1)).toMatchObject({ state: "done", outcome: "group_participants_add" });
  });
});

describe("one-to-one test mode (Meta's test number)", () => {
  it("off: a one-to-one message is kept and nothing else happens", async () => {
    await post({ group: "", from: STAFF, text: "Gupta Traders ko D-4012 5 pcs bhejna hai" });
    expect(await events()).toMatchObject([{ state: "unrouted", outcome: "not_a_group" }]);
    expect(await drafts()).toHaveLength(0);
  });

  it("on: handled as the sender's firm's chat; approved by replying; confirmed in that chat", async () => {
    deps.directTest = true;
    await db.update(s.users).set({ language: "en" }).where(eq(s.users.id, co.owner.userId));
    const order = await post({ group: "", from: OWNER, text: "Gupta Traders ko D-4012 5 pcs bhejna hai" });
    const [d] = await drafts();
    expect(d).toMatchObject({ kind: "order", state: "pending" });
    const [chat] = await db.select().from(s.whatsappGroups);
    expect(chat).toMatchObject({ companyId: co.company.id, waGroupId: `direct:${OWNER}`, language: "en" });

    await post({ group: "", from: OWNER, text: "ok", replyTo: order.id });
    expect((await drafts())[0].state).toBe("approved");
    expect(meta.direct).toEqual([{ phone: OWNER, text: orderConfirmation("Gupta Traders", "D-4012", "5 pcs"), replyTo: order.id }]);
    expect(meta.sent).toHaveLength(0);
  });

  it("on: staff still can't approve by reply", async () => {
    deps.directTest = true;
    const order = await post({ group: "", from: STAFF, text: "Gupta Traders ko D-4012 5 pcs bhejna hai" });
    await post({ group: "", from: STAFF, text: "ok", replyTo: order.id });
    expect((await drafts())[0].state).toBe("pending");
    expect(meta.direct).toHaveLength(0);
  });

  it("on: questions are answered to the person who asked", async () => {
    deps.directTest = true;
    await createOrder(db, co.staff, { captureId: "o1", channel: "app", inputMethod: "form", partyId: co.sharma.id, orderDate: "2026-10-01", lines: [{ itemId: co.d4012.id, quantity: 20 }] });
    await post({ group: "", from: STAFF, text: "kitna pending hai Sharma ka?" });
    // The chat speaks the member's app language (Hindi here, written as Hinglish).
    expect(meta.direct.map((m) => [m.phone, m.text])).toEqual([[STAFF, "*Sharma Textiles* ka baaki\n• D-4012 — 20 pcs"]]);
  });

  it("a test chat can be moved to another firm of the same phone (a test firm), never to a stranger's firm", async () => {
    deps.directTest = true;
    await post({ group: "", from: OWNER, text: "Good morning" });
    const [stranger] = await db.insert(s.companies).values({ name: "Not mine" }).returning();
    await db.insert(s.users).values({ companyId: stranger.id, phone: "+919811100009", name: "x", role: "owner" });
    await expect(linkGroup(db, { companyId: stranger.id, waGroupId: `direct:${OWNER}` })).rejects.toThrow(/not a member/);
    const [other] = await db.insert(s.companies).values({ name: "Mine too" }).returning();
    await db.insert(s.users).values({ companyId: other.id, phone: OWNER, name: "Me", role: "owner" });
    const moved = await linkGroup(db, { companyId: other.id, waGroupId: `direct:${OWNER}` });
    expect(moved.companyId).toBe(other.id);
    await expect(linkGroup(db, { companyId: stranger.id, waGroupId: GROUP })).resolves.toBeTruthy();
    await expect(linkGroup(db, { companyId: other.id, waGroupId: GROUP })).rejects.toThrow(/another firm/);
  });

  /** OWNER's own firm (the earlier membership) plus a demo firm. */
  async function secondFirm() {
    const [demo] = await db.insert(s.companies).values({ name: "Demo" }).returning();
    await db.insert(s.users).values({ companyId: demo.id, phone: OWNER, name: "Me", role: "owner" });
    return demo;
  }

  it("on: a phone in several firms is not bound to any until the admin links its chat", async () => {
    deps.directTest = true;
    const demo = await secondFirm();
    await post({ group: "", from: OWNER, text: "Gupta Traders ko D-4012 5 pcs bhejna hai" });
    expect(await db.select().from(s.whatsappGroups)).toHaveLength(0);
    expect(await events()).toMatchObject([{ state: "unrouted", outcome: "unknown_group", waGroupId: `direct:${OWNER}` }]);
    expect(await drafts()).toHaveLength(0);
    expect(meta.readBacks).toHaveLength(0);

    // Linking it reads the waiting message, in the chosen firm only.
    await linkGroup(db, { companyId: demo.id, waGroupId: `direct:${OWNER}` });
    await processDue(deps);
    expect(await drafts(demo.id)).toHaveLength(1);
    expect(await drafts()).toHaveLength(0);
  });

  it("on: a phone in several firms uses the firm its chat was linked to", async () => {
    deps.directTest = true;
    const demo = await secondFirm();
    await linkGroup(db, { companyId: demo.id, waGroupId: `direct:${OWNER}` });
    await post({ group: "", from: OWNER, text: "Gupta Traders ko D-4012 5 pcs bhejna hai" });
    expect(await drafts(demo.id)).toHaveLength(1);
    expect(await drafts()).toHaveLength(0);
  });

  it("on: a phone in no firm is still ignored", async () => {
    deps.directTest = true;
    await post({ group: "", from: "+919999999999", text: "Gupta Traders ko D-4012 5 pcs bhejna hai" });
    expect(await events()).toMatchObject([{ state: "unrouted", outcome: "not_a_group" }]);
    expect(await db.select().from(s.whatsappGroups)).toHaveLength(0);
    expect(meta.direct).toHaveLength(0);
  });
});

describe("@Godown: talking to the agent", () => {
  beforeEach(async () => {
    await group(co.company.id);
  });
  const approved = async () => {
    const order = await post({ group: GROUP, from: STAFF, text: "Gupta Traders ko D-4012 5 pcs bhejna hai" });
    await post({ group: GROUP, from: OWNER, text: "ok", replyTo: order.id });
    meta.sent.length = 0;
  };

  it("knows a tag: @Godown, its number written any way, never an email", () => {
    expect(mentionsAgent("@Godown kitna bacha hai?")).toBe(true);
    expect(mentionsAgent("bhai @godown ai bata")).toBe(true);
    expect(mentionsAgent("@गोदाम बताओ")).toBe(true);
    expect(mentionsAgent("@+1 431-446-2716 kya haal", "+14314462716")).toBe(true);
    expect(mentionsAgent("@14314462716", "+14314462716")).toBe(true);
    expect(mentionsAgent("mail me at sales@godown.in")).toBe(false);
    expect(mentionsAgent("Godown wale ko bolo")).toBe(false);
    expect(withoutMention("@Godown, Gupta ka kya haal hai?")).toBe("Gupta ka kya haal hai?");
    expect(withoutMention("@+1 431-446-2716 hi", "+14314462716")).toBe("hi");
  });

  it("tagged: answers once, from the firm's books, quoting the question", async () => {
    await approved();
    const q = await post({ group: GROUP, from: STAFF, text: "@Godown Gupta Traders ka kya haal hai?" });
    expect(meta.sent).toEqual([{ group: GROUP, text: "Gupta Traders: D-4012 5 pcs", replyTo: q.id, id: expect.any(String) }]);
    expect((await events()).find((e) => e.waMessageId === q.id)?.outcome).toBe("assistant");
  });

  it("not tagged: the same talk gets no answer (quiet in groups)", async () => {
    await approved();
    await post({ group: GROUP, from: STAFF, text: "Gupta Traders ka kya haal hai?", untagged: true });
    await post({ group: GROUP, from: STAFF, text: "aaj bahut garmi hai", untagged: true });
    expect(meta.sent).toHaveLength(0);
  });

  it("a reply to something the agent said is talking to it", async () => {
    await approved();
    const q = await post({ group: GROUP, from: STAFF, text: "@Godown Gupta Traders ka kya haal hai?" });
    const answer = meta.sent[0];
    const follow = await post({ group: GROUP, from: OWNER, text: "isse pehle kisne kya bola?", replyTo: answer.id });
    expect(meta.sent).toHaveLength(2);
    expect(meta.sent[1]).toMatchObject({ replyTo: follow.id, text: `staff ${STAFF}: @Godown Gupta Traders ka kya haal hai?` });
    expect(q.id).toBeTruthy();
  });

  it("it gets the chat: who said what, members by name, itself as Godown", async () => {
    await approved();
    await post({ group: GROUP, from: STAFF, text: "Sharma ji kal aayenge", untagged: true });
    let seen: AssistantInput | null = null;
    assistant = { reply: async (i) => ((seen = i), "theek") };
    await post({ group: GROUP, from: OWNER, text: "@Godown Sharma kab aayenge?" });
    const h = seen!.history;
    expect(h.at(-1)).toMatchObject({ from: `staff ${STAFF}`, text: "Sharma ji kal aayenge" });
    expect(h.some((l) => l.from === "Godown" && l.text.startsWith("✅"))).toBe(true);
    expect(seen!.asker).toEqual({ name: `owner ${OWNER}`, role: "owner" });
    expect(seen!.question).toBe("Sharma kab aayenge?");
  });

  it("a tagged order is still an order: drafted and read back, never saved by the answer", async () => {
    await post({ group: GROUP, from: STAFF, text: "@Godown Gupta Traders ko D-4012 5 pcs bhejna hai" });
    const [d] = await drafts();
    expect(d).toMatchObject({ kind: "order", state: "pending", sourceText: "Gupta Traders ko D-4012 5 pcs bhejna hai" });
    expect(meta.readBacks).toHaveLength(1);
    expect(meta.sent).toHaveLength(0);
    expect(await db.select().from(s.orders)).toHaveLength(0);
  });

  it("strangers are never answered, tagged or not", async () => {
    await post({ group: GROUP, from: "+919999999999", text: "@Godown Gupta ka kitna pending hai?" });
    expect(meta.sent.filter((m) => !m.text.startsWith("👋"))).toHaveLength(0);
  });

  it("only its own firm: the books and the chat never hold another firm's data", async () => {
    await approved();
    const other = await makeCompany(db, "Other Firm");
    await group(other.company.id, "other-group@g.us");
    const [otherOwner] = await db.insert(s.users).values({ companyId: other.company.id, phone: "+919700000001", name: "Other owner", role: "owner" }).returning();
    await post({ group: "other-group@g.us", from: otherOwner.phone, text: "Gupta Traders secret note 999" });
    const owner = (await memberAsUser(db, otherOwner.id))!;
    const books = await firmBooks(db, { companyId: owner.companyId, userId: owner.userId, role: owner.role, stockId: owner.stockId });
    expect(books).not.toContain("D-4012 5 pcs");
    const [ours] = await db.select().from(s.whatsappGroups).where(eq(s.whatsappGroups.waGroupId, GROUP));
    const chat = await chatHistory(db, ours, new Date(Date.now() + 60_000));
    expect(chat.some((l) => l.text.includes("secret note"))).toBe(false);
  });

  it("over the daily AI limit, it doesn't answer", async () => {
    deps.overAiLimit = async () => true;
    await post({ group: GROUP, from: STAFF, text: "@Godown hi" });
    expect(meta.sent).toHaveLength(0);
  });
});

describe("fake reader (CI and simulator)", () => {
  it("picks the longest item name and ignores one- and two-letter names", async () => {
    const out = await new FakeExtractor().extract({
      kind: "order",
      catalog: {
        parties: [{ id: "g", name: "Gupta Traders", aliases: [] }],
        items: [
          { id: "p", name: "p", aliases: [] },
          { id: "pr", name: "Probe", aliases: [] },
          { id: "pc", name: "Probe Cloth", aliases: [] },
        ],
      },
      text: "Gupta Traders ko Probe Cloth 6 pcs bhejna hai",
      fromVoice: false,
      today: "2026-12-29",
      weekday: "Tuesday",
      lang: "en",
    });
    expect(out.entries[0].lines).toEqual([expect.objectContaining({ item: expect.objectContaining({ as_written: "Probe Cloth" }), quantity: 6, unit: "pcs" })]);
  });
});
