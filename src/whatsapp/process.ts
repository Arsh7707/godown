/**
 * The WhatsApp agent: turns stored webhook events into drafts, answers and
 * group updates. Runs after the webhook has answered Meta (see the route),
 * and again from the daily cron and the admin's Retry button, so a message
 * that failed once is tried again with backoff and never lost.
 *
 *   message → its firm (by group) → its sender (by phone)
 *     in a group, not tagged and not a reply to the agent → kept, nothing else
 *     reply quoting a draft?      → approve / reject (owners, supervisors)
 *     reply to "which party?"     → answer for the party picked
 *     obvious chatter             → nothing (no AI call)
 *     photo / voice               → downloaded, kept, transcribed
 *     classified (AI)             → order / dispatch → draft(s) in the Inbox
 *                                   pending question → one short answer
 *                                   unclear          → "needs review" draft
 *                                   chatter          → nothing
 *
 * Nothing here writes orders or dispatches except decideByReply, through the
 * same save path the app uses.
 */
import { and, asc, eq, inArray, lte, or, sql } from "drizzle-orm";
import type { Db } from "@/db/types";
import { attachments, users, whatsappDrafts, whatsappEvents, whatsappGroups, whatsappOutbound } from "@/db/schema";
import { loadCatalog, runExtraction, type PipelineDeps } from "@/extraction";
import type { ExtractionResult } from "@/extraction/types";
import { keytermsFor } from "@/extraction/pipeline";
import { displayScript } from "@/lib/script";
import { ctxOf } from "@/entries/save-core";
import type { Classifier, Classification } from "./classify";
import { MetaError, directChatId, type MetaApi } from "./meta";
import { readMessage, type GroupMessage } from "./webhook";
import { obviousChatter, parseDecision } from "./decide";
import { approveInChat, canApproveByReply, decideByReply, draftsFromReading, draftsQuoted, expireDrafts, flaggedDraft, memberAsUser, rejectDraft, type DraftRow, type NewDraftsInput } from "./drafts";
import { planFor, readBackText, unclearText } from "./readback";
import { agentMessage, chatHistory, firmBooks, mentionsAgent, withoutMention, type Assistant } from "./assistant";
import { directPhone } from "./meta";
import { answerPending, partyAnswer, pickCandidate } from "./answer";
import { applyStatus, flushOutbound, linkOwnMessage, queueOutbound } from "./outbound";
import { waIdMatches } from "./ids";
import { askToCancel, asksToCancel, cancelAsked, cancelDoneText, cancelSaved, savedEntryQuoted, cancelNotYetText, whichToCancelText } from "./cancel";
import { answerMemberAsk, askAboutNewMember, memberAddedText, memberExistsText, memberAsked, parseMemberAnswer } from "./members";

export type EventRow = typeof whatsappEvents.$inferSelect;

/** Waits before trying a failed event again: 1 min, 5 min, 30 min, 2 h, 12 h; then a person types it in. */
export const BACKOFF_MS = [60_000, 300_000, 1_800_000, 7_200_000, 43_200_000];
export const MAX_ATTEMPTS = BACKOFF_MS.length + 1;
/** How long one try may hold an event before another run can take it over. */
const LEASE_MS = 5 * 60_000;

export interface Readers {
  reading: PipelineDeps;
  classifier: Classifier;
  /** Answers when spoken to ("@Godown …"). Optional: without it the agent stays quiet. */
  assistant?: Assistant;
}

export interface AgentDeps {
  db: Db;
  meta: MetaApi;
  files: { put(key: string, data: Buffer, contentType: string): Promise<void> };
  /** AI for one message, so its cost is booked to the right firm. */
  readers(who: { companyId: string; userId: string; captureId: string }): Readers;
  /** Handle one-to-one messages from firm members as their firm's chat (Meta's test number; see meta.ts directTestOn). */
  directTest?: boolean;
  /** The firm's daily AI limit (the app's cost safety net) is used up. */
  overAiLimit?(companyId: string): Promise<boolean>;
  now?: () => Date;
}

/** Something that may work later (Meta or the AI busy, network). */
export class RetryLater extends Error {}
/** Will never work by trying again: give it to a person straight away. */
export class GiveUp extends Error {}

// ---------------------------------------------------------------- the queue

export interface RunSummary {
  processed: number;
  failed: number;
  sent: number;
  expired: number;
}

/** Process every event that is due (or just these), then send what was queued. */
export async function processDue(deps: AgentDeps, opts: { ids?: string[]; limit?: number } = {}): Promise<RunSummary> {
  const now = deps.now?.() ?? new Date();
  const due = and(
    opts.ids?.length ? inArray(whatsappEvents.id, opts.ids) : undefined,
    isDue(now),
  );
  const rows = await db(deps).select({ id: whatsappEvents.id }).from(whatsappEvents).where(due).orderBy(asc(whatsappEvents.receivedAt)).limit(opts.limit ?? 50);
  const summary: RunSummary = { processed: 0, failed: 0, sent: 0, expired: 0 };
  const groups = new Set<string>();
  for (const { id } of rows) {
    const r = await processEvent(deps, id);
    if (r === "skipped") continue;
    if (r.ok) summary.processed++;
    else summary.failed++;
    if (r.groupId) groups.add(r.groupId);
  }
  summary.sent = (await flushOutbound(deps.db, deps.meta, [...groups], now)).sent;
  // Sends that failed in an earlier run (not this one: those wait for the next).
  const retrySends = await deps.db.select({ groupId: whatsappOutbound.groupId }).from(whatsappOutbound).where(eq(whatsappOutbound.state, "queued")).limit(20);
  const waiting = [...new Set(retrySends.map((r) => r.groupId))].filter((g) => !groups.has(g));
  if (waiting.length) summary.sent += (await flushOutbound(deps.db, deps.meta, waiting, now)).sent;
  summary.expired = await expireDrafts(deps.db, now);
  return summary;
}

const db = (d: AgentDeps) => d.db;

/** Never tried yet; failed and its wait is over; or taken by a run that died (lease over). */
const isDue = (now: Date) =>
  or(eq(whatsappEvents.state, "pending"), and(inArray(whatsappEvents.state, ["failed", "processing"]), lte(whatsappEvents.nextAttemptAt, now)));

/** Take one event, process it, record the outcome. Another run can't take it meanwhile. */
export async function processEvent(deps: AgentDeps, id: string): Promise<"skipped" | { ok: boolean; groupId: string | null }> {
  const now = deps.now?.() ?? new Date();
  const [ev] = await deps.db
    .update(whatsappEvents)
    .set({ state: "processing", attempts: sql`${whatsappEvents.attempts} + 1`, nextAttemptAt: new Date(now.getTime() + LEASE_MS) })
    .where(
      and(
        eq(whatsappEvents.id, id),
        isDue(now),
      ),
    )
    .returning();
  if (!ev) return "skipped";

  try {
    const r = await handle(deps, ev);
    await deps.db
      .update(whatsappEvents)
      .set({ state: r.state ?? "done", outcome: r.outcome, companyId: r.companyId ?? ev.companyId, processedAt: new Date(), lastError: null })
      .where(eq(whatsappEvents.id, ev.id));
    return { ok: true, groupId: r.groupId ?? null };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    const giveUp = e instanceof GiveUp || (e instanceof MetaError && !e.retryable) || ev.attempts >= MAX_ATTEMPTS;
    console.warn(`[whatsapp] event ${ev.id} (${ev.type}) failed, try ${ev.attempts}${giveUp ? ", giving up" : ""}`);
    if (giveUp) {
      const groupId = await toManualEntry(deps, ev, msg).catch(() => null);
      await deps.db
        .update(whatsappEvents)
        .set({ state: "needs_manual", outcome: "needs_manual", lastError: msg.slice(0, 1000), processedAt: new Date() })
        .where(eq(whatsappEvents.id, ev.id));
      return { ok: false, groupId };
    }
    await deps.db
      .update(whatsappEvents)
      .set({ state: "failed", lastError: msg.slice(0, 1000), nextAttemptAt: new Date(now.getTime() + BACKOFF_MS[Math.min(ev.attempts - 1, BACKOFF_MS.length - 1)]) })
      .where(eq(whatsappEvents.id, ev.id));
    return { ok: false, groupId: null };
  }
}

interface Handled {
  outcome: string;
  state?: "done" | "unrouted";
  companyId?: string | null;
  groupId?: string | null;
}

async function handle(deps: AgentDeps, ev: EventRow): Promise<Handled> {
  const p = ev.payload as Record<string, Record<string, unknown>>;
  switch (ev.type) {
    case "status": {
      const s = p.status ?? {};
      const err = Array.isArray(s.errors) ? (s.errors as { title?: string; code?: number }[]).map((x) => `${x.code ?? ""} ${x.title ?? ""}`.trim()).join("; ") : null;
      const n = ev.waMessageId ? await applyStatus(deps.db, ev.waMessageId, String(s.status ?? ""), err) : 0;
      return { outcome: n ? `status:${s.status}` : "status:unknown_message" };
    }
    case "group_lifecycle":
    case "group_status":
    case "group_settings":
    case "group_participants":
      return groupUpdate(deps, ev, p.group ?? {});
    case "message":
      return message(deps, ev);
  }
}

// ---------------------------------------------------------------- group updates

async function groupUpdate(deps: AgentDeps, ev: EventRow, g: Record<string, unknown>): Promise<Handled> {
  const type = String(g.type ?? "");
  const waGroupId = ev.waGroupId;
  const failed = Array.isArray(g.errors) && g.errors.length > 0;

  // A group made by "create group" (live): its id comes here, matched on the request id.
  if (type === "group_create" && g.request_id && !failed) {
    const [byRequest] = await deps.db
      .update(whatsappGroups)
      .set({ waGroupId, inviteLink: (g.invite_link as string) ?? null, subject: (g.subject as string) ?? undefined, status: "active", updatedAt: new Date() })
      .where(eq(whatsappGroups.requestId, String(g.request_id)))
      .returning();
    if (byRequest) return { outcome: "group_created", companyId: byRequest.companyId, groupId: byRequest.id };
  }

  const [group] = waGroupId ? await deps.db.select().from(whatsappGroups).where(eq(whatsappGroups.waGroupId, waGroupId)) : [];
  if (!group) return { outcome: `${type || ev.type}:unknown_group`, state: "unrouted" };

  const set: Partial<typeof whatsappGroups.$inferInsert> = {};
  if (type === "group_delete" && !failed) set.status = "deleted";
  if (type === "group_suspend") set.status = "suspended";
  if (type === "group_suspend_cleared") set.status = "active";
  const subject = g.group_subject as { text?: string; update_successful?: boolean } | undefined;
  if (subject?.text && subject.update_successful !== false) set.subject = subject.text;
  if (Object.keys(set).length) await deps.db.update(whatsappGroups).set({ ...set, updatedAt: new Date() }).where(eq(whatsappGroups.id, group.id));
  // Members joining or leaving need nothing from the agent: who may do what is the firm's member list in the app.
  return { outcome: failed ? `${type}:failed` : type || ev.type, companyId: group.companyId, groupId: group.id };
}

// ---------------------------------------------------------------- messages

async function message(deps: AgentDeps, ev: EventRow): Promise<Handled> {
  // The agent's own message coming back (Periskope): nothing to read; its real id is kept so replies to it are found.
  const own = ev.payload as { fromMe?: boolean; uniqueId?: string | null };
  if (own.fromMe) {
    const text = readMessage(ev.payload as Record<string, unknown>).text;
    const linked = ev.waMessageId ? await linkOwnMessage(deps.db, { waMessageId: ev.waMessageId, uniqueId: own.uniqueId, waGroupId: ev.waGroupId, text }) : 0;
    return { outcome: linked ? "own_message:linked" : "own_message" };
  }
  if (!ev.waGroupId && deps.directTest && ev.senderPhone) ev = await asDirectChat(deps.db, ev);
  if (!ev.waGroupId) return { outcome: "not_a_group", state: "unrouted" };
  const [group] = await deps.db.select().from(whatsappGroups).where(eq(whatsappGroups.waGroupId, ev.waGroupId));
  // Unknown group: kept as it came, nothing read, nothing said. Shown to the admin.
  if (!group) return { outcome: "unknown_group", state: "unrouted" };
  const routed = { companyId: group.companyId, groupId: group.id };
  if (group.status !== "active") return { ...routed, outcome: `group_${group.status}` };

  const msg = readMessage(ev.payload as Record<string, unknown>);
  const [sender] = ev.senderPhone
    ? await deps.db
        .select()
        .from(users)
        .where(and(eq(users.companyId, group.companyId), eq(users.phone, ev.senderPhone), eq(users.active, true)))
    : [];

  const input: NewDraftsInput = {
    companyId: group.companyId,
    groupId: group.id,
    eventId: ev.id,
    waMessageId: msg.id,
    inputMethod: msg.kind === "image" ? "photo" : msg.kind === "audio" ? "voice" : "text",
    senderUserId: sender?.id ?? null,
    senderPhone: ev.senderPhone,
    sourceText: msg.text ? displayScript(msg.text.trim()) : null,
  };

  // Spoken to: tagged (in the text or a photo's caption), replying to the agent, or in a one-to-one chat.
  const direct = !!directPhone(group.waGroupId ?? "");
  const tagged = mentionsAgent(msg.text) || msg.mentioned;
  const repliesToAgent = !!msg.replyTo && !!(await agentMessage(deps.db, group.companyId, msg.replyTo));

  // In a group the agent only speaks when tagged or replied to. Everything else is kept (and read
  // as chat context for @Godown) but not read by the AI and never answered. Replies to an
  // earlier tagged message (an "ok" or "cancel karo" under the order itself) still count.
  if (!direct && !tagged && !(msg.replyTo && (await quotesAgentWork(deps.db, group.companyId, msg.replyTo))))
    return { ...routed, outcome: "not_tagged" };

  // Not a member of this firm: never read by the AI, never answered. A person sees it in the Inbox.
  if (!sender) {
    // The owners are asked once, in the group, what role this person gets (see members.ts).
    if (ev.senderPhone) await askAboutNewMember(deps.db, group, ev.senderPhone);
    if (msg.kind === "text" && obviousChatter(msg.text)) return { ...routed, outcome: "chatter_unknown_sender" };
    await flaggedDraft(deps.db, input, "unknown_sender");
    return { ...routed, outcome: "unknown_sender" };
  }

  // The tag is not part of what is read.
  const addressed = tagged || direct || repliesToAgent;
  if (tagged && msg.text) {
    // A real @mention is written as "@<number>" (sometimes a hidden id): dropped too.
    msg.text = withoutMention(msg.mentioned ? msg.text.replace(/@\d{8,}\b[,:]?/g, " ") : msg.text);
    input.sourceText = msg.text ? displayScript(msg.text) : null;
  }

  // "@Godown" alone, replying to a message the agent passed over (a voice note can't carry a tag):
  // that message is read now, as if it had been tagged, and this one says nothing itself.
  if (tagged && msg.replyTo && !/\d/.test(msg.text ?? "")) {
    const quotedId = await untaggedEvent(deps.db, group, msg.replyTo);
    if (quotedId) {
      await deps.db
        .update(whatsappEvents)
        .set({ state: "pending", outcome: null, nextAttemptAt: new Date(0), payload: sql`jsonb_set(${whatsappEvents.payload}, '{mentioned}', 'true'::jsonb)` })
        .where(eq(whatsappEvents.id, quotedId));
      await processEvent(deps, quotedId);
      return { ...routed, outcome: "tagged_quoted" };
    }
  }

  // A reply: approve / reject a draft, or pick a party the agent asked about.
  if (msg.replyTo && msg.kind === "text") {
    // An owner answering "what role for this new person?".
    const askedPhone = await memberAsked(deps.db, group.companyId, msg.replyTo);
    const answer = askedPhone ? parseMemberAnswer(msg.text) : null;
    if (askedPhone && answer) {
      if (sender.role !== "owner") return { ...routed, outcome: "member:not_owner" };
      const r = await answerMemberAsk(deps.db, group, sender.id, askedPhone, answer);
      if (answer.role !== "none" && r.outcome !== "member:not_owner") {
        const text = r.outcome === "member:exists" ? memberExistsText(group.language, askedPhone) : memberAddedText(group.language, askedPhone, answer.name, answer.role);
        await queueOutbound(deps.db, { ...routed, causeKey: `event:${ev.id}`, text, replyTo: msg.id });
      }
      return { ...routed, outcome: r.outcome };
    }
    // "ok" to the agent's "cancel this?" question: cancelled through the ledger.
    const toCancel = await cancelAsked(deps.db, group.companyId, msg.replyTo);
    if (toCancel) {
      const d = parseDecision(msg.text);
      if (d?.action === "approve") {
        const [row] = await deps.db.select({ kind: whatsappDrafts.kind }).from(whatsappDrafts).where(eq(whatsappDrafts.id, toCancel));
        const outcome = await cancelSaved(deps.db, sender.id, toCancel, "Cancelled from WhatsApp");
        await queueOutbound(deps.db, { ...routed, causeKey: `event:${ev.id}`, text: cancelDoneText(group.language, outcome, row?.kind ?? "order"), replyTo: msg.id });
        return { ...routed, outcome: `cancel:${outcome}` };
      }
      if (d?.action === "reject") {
        // "cancel karo" reads as a "no": say the entry is still there, so it isn't taken as cancelled.
        if (/cancel|कैंसल|रद्द/i.test(msg.text ?? "") && !/\b(mat|nahi|nahin|no|don'?t)\b|मत|नहीं/i.test(msg.text ?? ""))
          await queueOutbound(deps.db, { ...routed, causeKey: `event:${ev.id}`, text: cancelNotYetText(group.language), replyTo: msg.id });
        return { ...routed, outcome: "cancel:kept" };
      }
    }
    // "cancel karo" / "galat tha" to a saved entry's confirmation (or its message): asked once, nothing changes yet.
    if (asksToCancel(msg.text)) {
      const saved = await savedEntryQuoted(deps.db, group.companyId, msg.replyTo);
      if (saved === "several") {
        await queueOutbound(deps.db, { ...routed, causeKey: `event:${ev.id}`, text: whichToCancelText(group.language), replyTo: msg.id });
        return { ...routed, outcome: "cancel:several" };
      }
      if (saved) {
        await askToCancel(deps.db, group, saved, ev.id, msg.id);
        return { ...routed, outcome: "cancel:asked" };
      }
    }
    const decision = parseDecision(msg.text);
    if (decision) {
      const r = await decideByReply(deps.db, { companyId: group.companyId, quoted: msg.replyTo, senderUserId: sender.id, decision, replyMessageId: msg.id });
      if (r.outcome !== "nothing_pending") {
        // What is still missing, said once, so it can be fixed by replying.
        if (r.outcome === "needs_app") await queueOutbound(deps.db, { ...routed, causeKey: `event:${ev.id}`, text: readBackText(r.blocked, group.language), replyTo: msg.id, meta: { drafts: r.blocked.map((b) => b.draftId) } });
        return { ...routed, outcome: `reply:${r.outcome}` };
      }
    } else if (!obviousChatter(msg.text)) {
      // Anything else in reply to a pending reading is a correction ("nahi, 6 pcs", "party Gupta Cloth hai").
      const quoted = await draftsQuoted(deps.db, group.companyId, msg.replyTo);
      if (quoted.length) return { ...routed, outcome: await correction(deps, ev, group, sender, input, quoted, msg.text ?? "") };
    }
    // A reaction only ever answers something waiting: a 👎 on a saved ✅ is not a question for @Godown.
    if ((ev.payload as { raw?: { reaction?: string } }).raw?.reaction) return { ...routed, outcome: "reaction:nothing_pending" };
    const asked = await whichPartyAsked(deps.db, group.companyId, msg.replyTo);
    if (asked) {
      const pick = pickCandidate(msg.text ?? "", asked);
      if (pick) {
        const user = await memberAsUser(deps.db, sender.id);
        if (user) {
          const catalog = await loadCatalog(deps.db, user.companyId, user.stockId);
          const text = await partyAnswer(deps.db, ctxOf(user), group.language, pick.id, pick.name, catalog.items);
          await queueOutbound(deps.db, { ...routed, causeKey: `event:${ev.id}`, text, replyTo: msg.id });
          return { ...routed, outcome: "answer" };
        }
      }
    }
  }

  // Free filter first: "ok", "🙏", "good morning" never reach the AI (unless it was tagged: "@Godown hi").
  if (msg.kind === "text" && obviousChatter(msg.text) && !tagged) return { ...routed, outcome: "chatter" };
  if (msg.kind === "other") {
    await flaggedDraft(deps.db, input, "needs_review");
    return { ...routed, outcome: "unsupported_type" };
  }

  // Out of AI for today: a person types it in, like the app's form when reading is off.
  if (await deps.overAiLimit?.(group.companyId)) {
    await flaggedDraft(deps.db, input, "needs_manual", "unclear", "order", "daily AI limit reached");
    return { ...routed, outcome: "ai_limit" };
  }

  // Photo or voice note: kept with the draft, like the app keeps them.
  let image: { data: Buffer; mimeType: string } | undefined;
  let audio: { data: Buffer; mimeType: string } | undefined;
  if (msg.mediaId) {
    const media = await deps.meta.downloadMedia(msg.mediaId).catch((e) => {
      throw e instanceof MetaError && !e.retryable ? new GiveUp(e.message) : new RetryLater(e instanceof Error ? e.message : String(e));
    });
    const kind = msg.kind === "image" ? "slip_photo" : "voice_note";
    const attId = await keepMedia(deps, { companyId: group.companyId, userId: sender.id, captureId: `wa-${msg.id}`.slice(0, 80), kind, ...media });
    if (msg.kind === "image") {
      image = media;
      input.imageAttachmentId = attId;
    } else {
      audio = media;
      input.audioAttachmentId = attId;
    }
  }

  const user = await memberAsUser(deps.db, sender.id);
  if (!user) throw new GiveUp("sender not found");
  const readers = deps.readers({ companyId: group.companyId, userId: sender.id, captureId: `wa-${msg.id}`.slice(0, 80) });
  const catalog = await loadCatalog(deps.db, user.companyId, user.stockId);

  // Voice: heard once, then classified and read as text.
  let transcript: string | null = null;
  if (audio) {
    const signal = AbortSignal.timeout(readers.reading.timeoutMs ?? 45_000);
    const t = await readers.reading.transcriber.transcribe(audio, { keyterms: keytermsFor(catalog), signal }).catch((e) => {
      throw new RetryLater(`transcription: ${e instanceof Error ? e.message : String(e)}`);
    });
    transcript = displayScript(t.text.trim()) || null;
    if (!transcript) throw new GiveUp("nothing heard in the voice note");
    input.sourceText = [input.sourceText, transcript].filter(Boolean).join("\n");
  }

  let c: Classification;
  try {
    c = await readers.classifier.classify({ text: input.sourceText, image: image ?? null, fromVoice: !!transcript }, AbortSignal.timeout(readers.reading.timeoutMs ?? 45_000));
  } catch (e) {
    throw new RetryLater(`classify: ${e instanceof Error ? e.message : String(e)}`);
  }

  // Spoken to, and not an order or a dispatch: answered from the books and the chat.
  // An unclear message with numbers in it ("Sharma 20") is business: a needs-review draft, not a chat answer.
  const talk = c.kind === "chatter" || (c.kind === "unclear" && !/\d/.test(input.sourceText ?? ""));
  if (addressed && readers.assistant && talk) {
    const text = await readers.assistant
      .reply(
        { lang: group.language, firm: user.companyName, asker: { name: user.name, role: user.role }, question: input.sourceText || msg.text || "", history: await chatHistory(deps.db, group, ev.receivedAt), books: await firmBooks(deps.db, ctxOf(user)) },
        AbortSignal.timeout(readers.reading.timeoutMs ?? 45_000),
      )
      .catch((e) => {
        throw new RetryLater(`assistant: ${e instanceof Error ? e.message : String(e)}`);
      });
    if (text) await queueOutbound(deps.db, { ...routed, causeKey: `event:${ev.id}`, text, replyTo: msg.id });
    return { ...routed, outcome: "assistant" };
  }

  if (c.kind === "chatter") return { ...routed, outcome: "chatter" };

  if (c.kind === "pending_question") {
    const a = await answerPending(deps.db, ctxOf(user), group.language, { party: c.party, item: c.item });
    await queueOutbound(deps.db, { ...routed, causeKey: `event:${ev.id}`, text: a.text, replyTo: msg.id, meta: a.candidates ? { candidates: a.candidates } : null });
    return { ...routed, outcome: a.candidates ? "answer:which_party" : "answer" };
  }

  if (c.kind === "unclear") {
    await flaggedDraft(deps.db, input, "needs_review");
    await queueOutbound(deps.db, { ...routed, causeKey: `readback:${ev.id}`, text: unclearText(group.language), replyTo: msg.id });
    return { ...routed, outcome: "needs_review" };
  }

  const readKind = c.kind === "stock_in" ? "stock" : c.kind;
  const result = await runExtraction(readers.reading, { kind: readKind, catalog, lang: group.language, text: msg.text, image, transcript });
  if (!result.ok) {
    if (result.reason === "not_configured" || result.reason === "empty_input") throw new GiveUp(`${result.reason}: ${result.message}`);
    throw new RetryLater(`${result.reason}: ${result.message}`);
  }
  const drafts = await draftsFromReading(deps.db, input, readKind, result, c.confidence);
  return { ...routed, outcome: await afterReading(deps, ev, group, sender, drafts, input.waMessageId, "draft") };
}

type Group = typeof whatsappGroups.$inferSelect;
type Member = typeof users.$inferSelect;

/**
 * After a reading: with auto-approve on, an owner's or supervisor's order
 * with every name known is saved at once (and confirmed); otherwise the
 * agent replies once with what it read, for an "ok" or a correction.
 */
async function afterReading(deps: AgentDeps, ev: EventRow, group: Group, sender: Member, drafts: DraftRow[], replyTo: string, label: string): Promise<string> {
  const routed = { companyId: group.companyId, groupId: group.id };
  const user = await memberAsUser(deps.db, sender.id);
  if (!user) throw new GiveUp("sender not found");
  const catalog = await loadCatalog(deps.db, user.companyId, user.stockId);
  const plans = drafts.map((d) => planFor(d, catalog));
  // Never goods-in: a dispatch misread as one would put stock up with nobody looking.
  if (group.autoApprove && canApproveByReply(user) && plans.length && plans.every((p) => p.allKnown) && !drafts.some((d) => d.kind === "stock")) {
    const r = await approveInChat(deps.db, user, drafts, "auto");
    if (!r.blocked.length) return `${label}:${drafts.length}:auto`;
    // Something didn't save after all (e.g. more sent than pending): shown for a person, like any reading.
    await queueOutbound(deps.db, { ...routed, causeKey: `readback:${ev.id}`, text: readBackText(r.blocked, group.language), replyTo, meta: { drafts: r.blocked.map((b) => b.draftId) } });
    return `${label}:${drafts.length}`;
  }
  await queueOutbound(deps.db, { ...routed, causeKey: `readback:${ev.id}`, text: readBackText(plans, group.language), replyTo, meta: { drafts: drafts.map((d) => d.id) } });
  return `${label}:${drafts.length}`;
}

/**
 * A correction to a reading, by the person who sent it or an approver:
 * the message is read again with the correction, the old reading is set
 * aside (rejected, "corrected"), and the agent shows the new one.
 */
async function correction(deps: AgentDeps, ev: EventRow, group: Group, sender: Member, input: NewDraftsInput, quoted: DraftRow[], said: string): Promise<string> {
  const user = await memberAsUser(deps.db, sender.id);
  if (!user) throw new GiveUp("sender not found");
  if (!canApproveByReply(user) && !quoted.every((d) => d.senderUserId === user.userId)) return "reply:correction_not_allowed";
  const first = quoted[0];
  const before = first.result as ExtractionResult;
  const read = before.ok ? (before.summaryFull ?? before.summary) : null;
  const text = [first.sourceText && `Message: ${first.sourceText}`, read && `Read as: ${read}`, `Correction: ${said.trim()}`].filter(Boolean).join("\n");

  const readers = deps.readers({ companyId: group.companyId, userId: sender.id, captureId: `wa-${input.waMessageId}`.slice(0, 80) });
  const catalog = await loadCatalog(deps.db, user.companyId, user.stockId);
  let kind: "order" | "dispatch" | "stock" | null = first.kind === "unclear" ? null : first.kind;
  if (!kind) {
    const c = await readers.classifier.classify({ text, image: null, fromVoice: false }, AbortSignal.timeout(readers.reading.timeoutMs ?? 45_000)).catch((e) => {
      throw new RetryLater(`classify: ${e instanceof Error ? e.message : String(e)}`);
    });
    kind = c.kind === "dispatch" ? "dispatch" : c.kind === "stock_in" ? "stock" : "order";
  }
  const result = await runExtraction(readers.reading, { kind, catalog, lang: group.language, text, transcript: null });
  if (!result.ok) {
    if (result.reason === "not_configured" || result.reason === "empty_input") throw new GiveUp(`${result.reason}: ${result.message}`);
    throw new RetryLater(`${result.reason}: ${result.message}`);
  }
  for (const d of quoted) await rejectDraft(deps.db, d, user, `corrected: ${said.trim()}`.slice(0, 500), "reply");
  const drafts = await draftsFromReading(
    deps.db,
    { ...input, sourceText: [first.sourceText, said.trim()].filter(Boolean).join("\n"), imageAttachmentId: first.imageAttachmentId, audioAttachmentId: first.audioAttachmentId, inputMethod: first.inputMethod },
    kind,
    result,
    1,
  );
  return afterReading(deps, ev, group, sender, drafts, input.waMessageId, "corrected");
}

/**
 * Test mode: a one-to-one message is kept under the sender's own chat
 * ("direct:+91…"), which belongs to the firm they are a member of. A member
 * of several firms gets no chat until the admin links one, so test messages
 * never land in a real firm's books by guess; theirs shows as an unknown
 * group and is read once linked. Strangers stay "not a group".
 */
async function asDirectChat(db: Db, ev: EventRow): Promise<EventRow> {
  const waGroupId = directChatId(ev.senderPhone!);
  const [chat] = await db.select({ id: whatsappGroups.id }).from(whatsappGroups).where(eq(whatsappGroups.waGroupId, waGroupId));
  if (!chat) {
    const [member, another] = await db.select().from(users).where(and(eq(users.phone, ev.senderPhone!), eq(users.active, true))).limit(2);
    if (!member) return ev;
    if (!another) await db.insert(whatsappGroups).values({ companyId: member.companyId, waGroupId, language: member.language, subject: `Test chat ${ev.senderPhone}` }).onConflictDoNothing();
  }
  await db.update(whatsappEvents).set({ waGroupId }).where(eq(whatsappEvents.id, ev.id));
  return { ...ev, waGroupId };
}

/** The candidates of a "which party?" question, if that is what was replied to. */
/** The quoted message, if it was posted in this group and passed over for having no tag. */
async function untaggedEvent(db: Db, group: Group, quoted: string): Promise<string | null> {
  const [row] = await db
    .select({ id: whatsappEvents.id })
    .from(whatsappEvents)
    .where(and(eq(whatsappEvents.waGroupId, group.waGroupId ?? ""), eq(whatsappEvents.outcome, "not_tagged"), waIdMatches(whatsappEvents.waMessageId, quoted)))
    .limit(1);
  return row?.id ?? null;
}

/** The quoted message is one the agent sent, or one it already read (a tagged order it has a draft for). */
async function quotesAgentWork(db: Db, companyId: string, quoted: string): Promise<boolean> {
  const [out] = await db
    .select({ id: whatsappOutbound.id })
    .from(whatsappOutbound)
    .where(and(eq(whatsappOutbound.companyId, companyId), waIdMatches(whatsappOutbound.waMessageId, quoted)))
    .limit(1);
  if (out) return true;
  const [draft] = await db
    .select({ id: whatsappDrafts.id })
    .from(whatsappDrafts)
    .where(and(eq(whatsappDrafts.companyId, companyId), waIdMatches(whatsappDrafts.waMessageId, quoted)))
    .limit(1);
  return !!draft;
}

async function whichPartyAsked(db: Db, companyId: string, waMessageId: string) {
  const [q] = await db
    .select({ meta: whatsappOutbound.meta })
    .from(whatsappOutbound)
    .where(and(eq(whatsappOutbound.companyId, companyId), waIdMatches(whatsappOutbound.waMessageId, waMessageId)));
  const c = (q?.meta as { candidates?: { id: string; name: string }[] } | null)?.candidates;
  return c?.length ? c : null;
}

const EXT: Record<string, string> = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "audio/ogg": "ogg", "audio/mpeg": "mp3", "audio/mp4": "m4a", "audio/aac": "aac", "audio/amr": "amr", "audio/wav": "wav" };

async function keepMedia(deps: AgentDeps, m: { companyId: string; userId: string; captureId: string; kind: "slip_photo" | "voice_note"; data: Buffer; mimeType: string }) {
  const found = async () =>
    (await deps.db
      .select({ id: attachments.id })
      .from(attachments)
      .where(and(eq(attachments.companyId, m.companyId), eq(attachments.captureId, m.captureId), eq(attachments.kind, m.kind))))[0]?.id;
  const existing = await found();
  if (existing) return existing;
  const key = `${m.companyId}/${m.captureId}/${m.kind}.${EXT[m.mimeType] ?? "bin"}`;
  await deps.files.put(key, m.data, m.mimeType);
  const [row] = await deps.db
    .insert(attachments)
    .values({ companyId: m.companyId, captureId: m.captureId, kind: m.kind, storageKey: key, mimeType: m.mimeType, sizeBytes: m.data.length, createdBy: m.userId })
    .onConflictDoNothing()
    .returning({ id: attachments.id });
  return row?.id ?? (await found())!;
}

/** Couldn't be read after every try: a "type this in" draft with whatever was kept, so it is never lost. */
async function toManualEntry(deps: AgentDeps, ev: EventRow, reason: string): Promise<string | null> {
  if (ev.type !== "message" || !ev.waGroupId) return null;
  const [group] = await deps.db.select().from(whatsappGroups).where(eq(whatsappGroups.waGroupId, ev.waGroupId));
  if (!group) return null;
  const msg: GroupMessage = readMessage(ev.payload as Record<string, unknown>);
  const [sender] = ev.senderPhone ? await deps.db.select({ id: users.id }).from(users).where(and(eq(users.companyId, group.companyId), eq(users.phone, ev.senderPhone))) : [];
  const captureId = `wa-${msg.id}`.slice(0, 80);
  const kept = await deps.db.select({ id: attachments.id, kind: attachments.kind }).from(attachments).where(and(eq(attachments.companyId, group.companyId), eq(attachments.captureId, captureId)));
  await flaggedDraft(
    deps.db,
    {
      companyId: group.companyId,
      groupId: group.id,
      eventId: ev.id,
      waMessageId: msg.id,
      inputMethod: msg.kind === "image" ? "photo" : msg.kind === "audio" ? "voice" : "text",
      senderUserId: sender?.id ?? null,
      senderPhone: ev.senderPhone,
      sourceText: msg.text,
      imageAttachmentId: kept.find((k) => k.kind === "slip_photo")?.id ?? null,
      audioAttachmentId: kept.find((k) => k.kind === "voice_note")?.id ?? null,
    },
    "needs_manual",
    "unclear",
    "order",
    reason.slice(0, 300),
  );
  await deps.db.update(whatsappEvents).set({ companyId: group.companyId }).where(eq(whatsappEvents.id, ev.id));
  return group.id;
}

/** Admin: try a stuck or given-up event again now. */
export async function retryEvent(deps: AgentDeps, id: string) {
  // Its "type this in" draft goes if nobody touched it: reading it again makes the real draft(s).
  await deps.db.delete(whatsappDrafts).where(and(eq(whatsappDrafts.eventId, id), eq(whatsappDrafts.state, "pending"), eq(whatsappDrafts.flag, "needs_manual")));
  await deps.db
    .update(whatsappEvents)
    .set({ state: "pending", nextAttemptAt: deps.now?.() ?? new Date(), attempts: 0 })
    .where(and(eq(whatsappEvents.id, id), inArray(whatsappEvents.state, ["failed", "needs_manual", "unrouted"])));
  return processDue(deps, { ids: [id] });
}
