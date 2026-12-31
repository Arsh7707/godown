/**
 * WhatsApp drafts: entries read from a group message, waiting for a person.
 *
 * A draft becomes an order or dispatch only through saveEntryWith, the same
 * code the app's Save button runs: by an owner or supervisor replying to the
 * message in the group, or by anyone who can save entries opening it from
 * the Inbox.
 */
import { and, desc, eq, inArray, lt } from "drizzle-orm";
import type { Db } from "@/db/types";
import { auditLog, companies, items, users, whatsappDrafts, whatsappGroups, whatsappOutbound } from "@/db/schema";
import type { SessionUser } from "@/auth/login";
import { emptyDraft } from "@/extraction/draft";
import type { MatchResult } from "@/extraction/matcher";
import type { DraftEntry, ExtractionResult } from "@/extraction/types";
import { formFromDraft, payload } from "@/components/entry/form-state";
import { buildShareWith, ctxOf, saveEntryWith, type SaveBody } from "@/entries/save-core";
import { recordStock } from "@/stock/service";
import { unitLabel } from "@/lib/units";
import { LedgerError } from "@/lib/errors";
import type { InputMethod } from "@/ledger/service";
import { todayIST } from "@/lib/dates";
import { loadCatalog } from "@/extraction/catalog";
import { queueOutbound } from "./outbound";
import { texts } from "./texts";
import { planFor, settleDraft, type Plan } from "./readback";
import { waIdMatches } from "./ids";

export type DraftRow = typeof whatsappDrafts.$inferSelect;
export type DraftFlag = "needs_review" | "needs_manual" | "unknown_sender";

/** Pending drafts older than this expire (silently). */
export const DRAFT_TTL_DAYS = 7;

/** The entry id a draft is saved under, by any route. Saving twice gives one entry. */
export const draftEntryCaptureId = (draftId: string) => `wa-${draftId}-0`;
const DRAFT_ENTRY_RE = /^wa-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})-0$/;
/** The draft a save came from, read from its entry id (see draftEntryCaptureId). */
export const draftIdOf = (entryCaptureId: string | null | undefined) => DRAFT_ENTRY_RE.exec(entryCaptureId ?? "")?.[1] ?? null;

// ---------------------------------------------------------------- confidence

export interface Confidence {
  overall: number;
  kind: number;
  party: number;
  lines: { item: number; quantity: number }[];
}

const r2 = (n: number) => Math.round(n * 100) / 100;
/** Matched means an exact name or extra name (see matcher.ts): certain. A suggestion: its score. Nothing: 0. */
export const matchConfidence = (m: MatchResult) => (m.status === "matched" ? 1 : m.status === "choose" ? r2(m.candidates[0]?.score ?? 0) : 0);

export function confidenceOf(entry: DraftEntry | null, kindConfidence: number): Confidence {
  if (!entry) return { overall: 0, kind: r2(kindConfidence), party: 0, lines: [] };
  const party = matchConfidence(entry.draft.party);
  const lines = entry.draft.lines.map((l, i) => ({
    item: matchConfidence(l.item),
    quantity: l.quantity && !entry.issues.some((x) => x.line === i && (x.code === "QTY_MISSING" || x.code === "QTY_INVALID")) ? 1 : 0,
  }));
  const all = [r2(kindConfidence), party, ...lines.flatMap((l) => [l.item, l.quantity])];
  return { overall: Math.min(...all, lines.length ? 1 : 0), kind: r2(kindConfidence), party, lines };
}

// ---------------------------------------------------------------- making drafts

export interface NewDraftsInput {
  companyId: string;
  groupId: string;
  eventId: string;
  waMessageId: string;
  inputMethod: InputMethod;
  senderUserId: string | null;
  senderPhone: string | null;
  sourceText: string | null;
  imageAttachmentId?: string | null;
  audioAttachmentId?: string | null;
}

/** One draft per entry read. Safe to run again for the same event (retries). */
export async function draftsFromReading(db: Db, input: NewDraftsInput, kind: "order" | "dispatch" | "stock", result: Extract<ExtractionResult, { ok: true }>, kindConfidence: number) {
  if (!result.entries.length) return [await flaggedDraft(db, input, "needs_review", "unclear", kind)];
  const rows = result.entries.map((entry, i) => ({
    ...base(input),
    entryIndex: i,
    kind,
    flag: null,
    result: { ...result, entries: [entry], summary: entry.draft.summary ?? result.summary } satisfies ExtractionResult,
    confidence: confidenceOf(entry, kindConfidence),
  }));
  await db.insert(whatsappDrafts).values(rows).onConflictDoNothing();
  return db
    .select()
    .from(whatsappDrafts)
    .where(eq(whatsappDrafts.eventId, input.eventId))
    .orderBy(whatsappDrafts.entryIndex);
}

/** A draft a person has to fill in: an unclear message, one that couldn't be read, or from a number not in the firm. */
export async function flaggedDraft(db: Db, input: NewDraftsInput, flag: DraftFlag, kind: "order" | "dispatch" | "unclear" = "unclear", readAs: "order" | "dispatch" | "stock" = "order", reason?: string) {
  const formKind = kind === "unclear" ? readAs : kind;
  const result: ExtractionResult = {
    ok: false,
    reason: flag === "needs_manual" ? "error" : "empty_input",
    message: reason ?? flag,
    draft: emptyDraft(formKind, todayIST(), input.sourceText),
    durationMs: 0,
  };
  await db
    .insert(whatsappDrafts)
    .values({ ...base(input), entryIndex: 0, kind, flag, result, confidence: confidenceOf(null, 0) })
    .onConflictDoNothing();
  const [row] = await db.select().from(whatsappDrafts).where(and(eq(whatsappDrafts.eventId, input.eventId), eq(whatsappDrafts.entryIndex, 0)));
  return row;
}

const base = (i: NewDraftsInput) => ({
  companyId: i.companyId,
  groupId: i.groupId,
  eventId: i.eventId,
  waMessageId: i.waMessageId,
  inputMethod: i.inputMethod,
  senderUserId: i.senderUserId,
  senderPhone: i.senderPhone,
  sourceText: i.sourceText,
  imageAttachmentId: i.imageAttachmentId ?? null,
  audioAttachmentId: i.audioAttachmentId ?? null,
});

// ---------------------------------------------------------------- people

/** Who may approve by replying in the group: owners, and staff marked supervisor. */
export const canApproveByReply = (u: { role: string; supervisor: boolean; active?: boolean }) => u.active !== false && (u.role === "owner" || (u.role === "staff" && u.supervisor));

/** A firm member as the save path sees a logged-in person. */
export async function memberAsUser(db: Db, userId: string): Promise<SessionUser | null> {
  const [row] = await db
    .select({ u: users, c: { id: companies.id, name: companies.name, stockCompanyId: companies.stockCompanyId } })
    .from(users)
    .innerJoin(companies, eq(companies.id, users.companyId))
    .where(and(eq(users.id, userId), eq(users.active, true)));
  if (!row) return null;
  return {
    sessionId: "whatsapp",
    userId: row.u.id,
    companyId: row.c.id,
    companyName: row.c.name,
    name: row.u.name,
    phone: row.u.phone,
    role: row.u.role,
    language: row.u.language,
    stockKeeper: row.u.stockKeeper,
    supervisor: row.u.supervisor,
    stockId: row.c.stockCompanyId ?? row.c.id,
  };
}

// ---------------------------------------------------------------- deciding

/** The save body for a draft exactly as read, built the way the review screen builds it. */
export function bodyFromDraft(d: DraftRow): SaveBody | null {
  const r = d.result as ExtractionResult;
  if (!r.ok || r.entries.length !== 1 || d.kind === "unclear") return null;
  const f = formFromDraft(r.entries[0].draft);
  return payload(
    d.kind === "stock" ? "receipt" : d.kind,
    f,
    { entryCaptureId: draftEntryCaptureId(d.id), captureId: null, inputMethod: d.inputMethod, sourceAttachmentId: d.imageAttachmentId ?? d.audioAttachmentId, sourceText: d.sourceText },
    false,
  ) as SaveBody;
}

/** Whether the person changed anything before saving. */
export function wasEdited(d: DraftRow, saved: SaveBody): boolean {
  const asRead = bodyFromDraft(d);
  if (!asRead) return true;
  const lines = (b: SaveBody) => JSON.stringify(b.lines.map((l) => [l.itemId, Number(l.quantity), l.unit ?? null]).sort());
  return (
    asRead.partyId !== saved.partyId ||
    asRead.date !== saved.date ||
    lines(asRead) !== lines(saved) ||
    (asRead.notes ?? null) !== (saved.notes ?? null) ||
    (asRead.promisedDate ?? null) !== (saved.promisedDate ?? null) ||
    (asRead.transport ?? null) !== (saved.transport ?? null) ||
    (asRead.lrNumber ?? null) !== (saved.lrNumber ?? null)
  );
}

/**
 * Billing hook: a dispatch from WhatsApp was approved and saved.
 * Bills are out of scope for the agent (see the README); nothing happens yet.
 */
export async function onDispatchApproved(_db: Db, _ctx: { companyId: string; dispatchId: string; draftId: string }) {}

/**
 * Record that a draft became an entry, and queue the one confirmation for
 * the group. Call after the entry is saved. Idempotent: a draft is decided once.
 */
export async function afterDraftSaved(
  db: Db,
  draft: DraftRow,
  approver: SessionUser,
  saved: { body: SaveBody; entityId: string | null; via: "app" | "reply" | "auto"; stock?: StockLine[] },
): Promise<boolean> {
  const edited = saved.via === "app" && wasEdited(draft, saved.body);
  const now = new Date();
  const [row] = await db
    .update(whatsappDrafts)
    .set({ state: edited ? "edited" : "approved", decidedBy: approver.userId, decidedAt: now, decidedVia: saved.via, entityId: saved.entityId, updatedAt: now })
    .where(and(eq(whatsappDrafts.id, draft.id), eq(whatsappDrafts.companyId, approver.companyId), eq(whatsappDrafts.state, "pending")))
    .returning({ id: whatsappDrafts.id });
  if (!row) return false;
  await db.insert(auditLog).values({
    companyId: approver.companyId,
    userId: approver.userId,
    action: "whatsapp.approve",
    entityType: "whatsapp_draft",
    entityId: draft.id,
    details: { via: saved.via, edited, kind: draft.kind, entityId: saved.entityId, sender: draft.senderPhone },
  });
  if (draft.kind === "dispatch" && saved.entityId) await onDispatchApproved(db, { companyId: approver.companyId, dispatchId: saved.entityId, draftId: draft.id });

  const [group] = await db.select().from(whatsappGroups).where(eq(whatsappGroups.id, draft.groupId));
  if (group?.status === "active" && draft.kind === "stock" && saved.stock?.length) {
    const text = texts.stockIn(group.language, saved.body.date, await stockLineNames(db, approver.companyId, approver.stockId, saved.stock));
    await queueOutbound(db, { companyId: draft.companyId, groupId: draft.groupId, causeKey: `approval:${draft.id}`, text, replyTo: draft.waMessageId });
  }
  if (group?.status === "active" && (draft.kind === "order" || draft.kind === "dispatch")) {
    const share = await buildShareWith(db, { ...approver, language: group.language }, draft.kind, saved.body);
    const text = texts.confirmed(group.language, draft.kind, { ...saved.body, partyName: share.partyName, lines: share.lines });
    await queueOutbound(db, { companyId: draft.companyId, groupId: draft.groupId, causeKey: `approval:${draft.id}`, text, replyTo: draft.waMessageId });
  }
  return true;
}

export type ReplyOutcome = "approved" | "needs_app" | "rejected" | "unauthorized" | "nothing_pending";

/**
 * The pending drafts a reply is about: those of the message it quotes, or,
 * when it quotes the agent's read-back, the drafts that read-back showed.
 */
export async function draftsQuoted(db: Db, companyId: string, quoted: string): Promise<DraftRow[]> {
  const pending = (ids: { waMessageId?: string; draftIds?: string[] }) =>
    db
      .select()
      .from(whatsappDrafts)
      .where(
        and(
          eq(whatsappDrafts.companyId, companyId),
          eq(whatsappDrafts.state, "pending"),
          ids.waMessageId ? waIdMatches(whatsappDrafts.waMessageId, ids.waMessageId) : inArray(whatsappDrafts.id, ids.draftIds!),
        ),
      )
      .orderBy(whatsappDrafts.createdAt, whatsappDrafts.entryIndex);
  const direct = await pending({ waMessageId: quoted });
  if (direct.length) return direct;
  const said = await db
    .select({ meta: whatsappOutbound.meta })
    .from(whatsappOutbound)
    .where(and(eq(whatsappOutbound.companyId, companyId), waIdMatches(whatsappOutbound.waMessageId, quoted)));
  const ids = said.flatMap((r) => (r.meta as { drafts?: string[] } | null)?.drafts ?? []).filter((x) => /^[0-9a-f-]{36}$/.test(x));
  return ids.length ? pending({ draftIds: ids }) : [];
}

/**
 * Save these drafts as the approver, from the chat: new parties and items
 * are created, then each goes through the app's save. Drafts that still need
 * something (no quantity, no party) are left pending and returned as plans,
 * so the agent can say what is missing.
 */
export async function approveInChat(db: Db, approver: SessionUser, drafts: DraftRow[], via: "reply" | "auto"): Promise<{ saved: number; blocked: Plan[] }> {
  const catalog = await loadCatalog(db, approver.companyId, approver.stockId);
  let saved = 0;
  const blocked: Plan[] = [];
  for (const d of drafts) {
    const plan = planFor(d, catalog);
    const settled = plan.blockers.length ? null : await settleDraft(db, approver, d, plan);
    const body = settled && bodyFromDraft(settled);
    if (!body) {
      blocked.push(plan.blockers.length ? plan : { ...plan, blockers: ["unclear"] });
      continue;
    }
    try {
      if (d.kind === "stock") {
        const r = await saveStockIn(db, approver, body);
        if (await afterDraftSaved(db, d, approver, { body, entityId: r.batchId, via, stock: r.lines })) saved++;
        continue;
      }
      const { result } = await saveEntryWith(db, approver, d.kind as "order" | "dispatch", body, { channel: "whatsapp" });
      const entityId = "orderId" in result ? result.orderId : "dispatchId" in result ? result.dispatchId : null;
      if (await afterDraftSaved(db, d, approver, { body, entityId, via })) saved++;
    } catch (e) {
      // e.g. a dispatch of more than is pending: a person has to look at it in the app.
      if (e instanceof LedgerError) blocked.push({ ...plan, blockers: ["unclear"] });
      else throw e;
    }
  }
  return { saved, blocked };
}

/**
 * A reply in the group quoting a message that has drafts (or the agent's
 * read-back of it). Only owners and supervisors decide.
 */
export async function decideByReply(
  db: Db,
  opts: { companyId: string; quoted: string; senderUserId: string; decision: { action: "approve" } | { action: "reject"; reason: string }; replyMessageId: string },
): Promise<{ outcome: ReplyOutcome; saved: number; blocked: Plan[] }> {
  const drafts = await draftsQuoted(db, opts.companyId, opts.quoted);
  if (!drafts.length) return { outcome: "nothing_pending", saved: 0, blocked: [] };
  const approver = await memberAsUser(db, opts.senderUserId);
  if (!approver || approver.companyId !== opts.companyId || !canApproveByReply(approver)) {
    // Recorded on the first draft, so the admin and the owner can see who tried.
    if (approver)
      await db.insert(auditLog).values({ companyId: opts.companyId, userId: approver.userId, action: "whatsapp.denied", entityType: "whatsapp_draft", entityId: drafts[0].id, details: { action: opts.decision.action, message: opts.replyMessageId } });
    return { outcome: "unauthorized", saved: 0, blocked: [] };
  }

  if (opts.decision.action === "reject") {
    for (const d of drafts) await rejectDraft(db, d, approver, opts.decision.reason, "reply");
    return { outcome: "rejected", saved: 0, blocked: [] };
  }

  const r = await approveInChat(db, approver, drafts, "reply");
  return { outcome: r.blocked.length ? "needs_app" : "approved", ...r };
}

export async function rejectDraft(db: Db, d: DraftRow, by: SessionUser, reason: string | null, via: "app" | "reply") {
  const now = new Date();
  const [row] = await db
    .update(whatsappDrafts)
    .set({ state: "rejected", decidedBy: by.userId, decidedAt: now, decidedVia: via, reason: reason?.slice(0, 500) || null, updatedAt: now })
    .where(and(eq(whatsappDrafts.id, d.id), eq(whatsappDrafts.companyId, by.companyId), eq(whatsappDrafts.state, "pending")))
    .returning({ id: whatsappDrafts.id });
  if (!row) return false;
  await db.insert(auditLog).values({ companyId: by.companyId, userId: by.userId, action: "whatsapp.reject", entityType: "whatsapp_draft", entityId: d.id, details: { via, reason } });
  return true;
}

/** Drafts nobody decided on within DRAFT_TTL_DAYS. Nothing is said in the group. */
export async function expireDrafts(db: Db, now = new Date()) {
  const cutoff = new Date(now.getTime() - DRAFT_TTL_DAYS * 86_400_000);
  const rows = await db
    .update(whatsappDrafts)
    .set({ state: "expired", updatedAt: now })
    .where(and(eq(whatsappDrafts.state, "pending"), lt(whatsappDrafts.createdAt, cutoff)))
    .returning({ id: whatsappDrafts.id });
  return rows.length;
}

/** A firm's drafts for the Inbox: pending first, then the latest decided ones. */
export async function inboxDrafts(db: Db, companyId: string, opts: { limit?: number } = {}) {
  const pending = await db
    .select()
    .from(whatsappDrafts)
    .where(and(eq(whatsappDrafts.companyId, companyId), eq(whatsappDrafts.state, "pending")))
    .orderBy(desc(whatsappDrafts.createdAt))
    .limit(opts.limit ?? 100);
  const decided = await db
    .select()
    .from(whatsappDrafts)
    .where(and(eq(whatsappDrafts.companyId, companyId), inArray(whatsappDrafts.state, ["approved", "edited", "rejected", "expired"])))
    .orderBy(desc(whatsappDrafts.updatedAt))
    .limit(10);
  return { pending, decided };
}

export async function draftFor(db: Db, companyId: string, draftId: string) {
  if (!/^[0-9a-f-]{36}$/.test(draftId)) return null;
  const [d] = await db.select().from(whatsappDrafts).where(and(eq(whatsappDrafts.id, draftId), eq(whatsappDrafts.companyId, companyId)));
  return d ?? null;
}

// ---------------------------------------------------------------- goods in

export type StockLine = { itemId: string; unit: string | null; change: number; after: number };

/** Goods in from a WhatsApp draft, through the stock service the app's goods-in screen uses. */
export async function saveStockIn(db: Db, approver: SessionUser, body: SaveBody) {
  return recordStock(db, ctxOf(approver), {
    captureId: body.entryCaptureId,
    kind: "receipt",
    date: body.date,
    lines: body.lines.map((l) => ({ itemId: l.itemId, quantity: String(l.quantity), unit: l.unit ?? null })),
    reason: body.notes ?? null,
    channel: "whatsapp",
    inputMethod: body.inputMethod,
    sourceAttachmentId: body.sourceAttachmentId ?? null,
    sourceText: body.sourceText ?? null,
  });
}

async function stockLineNames(db: Db, companyId: string, stockId: string | undefined, lines: StockLine[]) {
  const ids = [...new Set(lines.map((l) => l.itemId))];
  const its = await db.select({ id: items.id, name: items.name, unit: items.unit }).from(items).where(and(eq(items.companyId, stockId ?? companyId), inArray(items.id, ids)));
  const by = new Map(its.map((i) => [i.id, i]));
  return lines.map((l) => ({ itemName: by.get(l.itemId)?.name ?? "?", unit: unitLabel(l.unit, by.get(l.itemId)?.unit ?? ""), change: l.change, after: l.after }));
}
