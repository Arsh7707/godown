/**
 * What the agent says in groups. Group messages are charged per member, so:
 * at most one message per cause (the unique cause key), and everything
 * queued for a group when it is sent goes out as one message.
 */
import { and, asc, eq, gte, inArray, or, sql } from "drizzle-orm";
import type { Db } from "@/db/types";
import { whatsappGroups, whatsappOutbound } from "@/db/schema";
import { MetaError, directPhone, type MetaApi } from "./meta";
import { waIdMatches } from "./ids";

export const MAX_SEND_ATTEMPTS = 5;
/** The wait before trying a send again, so a short outage doesn't use up every try at once. */
const SEND_BACKOFF_MS = [60_000, 300_000, 1_800_000, 7_200_000];
/** WhatsApp's text limit is 4096; stay well under. */
const MAX_TEXT = 3500;

export async function queueOutbound(db: Db, m: { companyId: string; groupId: string; causeKey: string; text: string; replyTo?: string | null; meta?: unknown }) {
  const [row] = await db
    .insert(whatsappOutbound)
    .values({ companyId: m.companyId, groupId: m.groupId, causeKey: m.causeKey, text: m.text, replyTo: m.replyTo ?? null, meta: m.meta ?? null })
    .onConflictDoNothing()
    .returning({ id: whatsappOutbound.id });
  return row?.id ?? null;
}

/**
 * Send what is queued for these groups (all groups when omitted). Several
 * queued messages for one group are joined into one; a single one quotes the
 * message it answers. Runs overlap (every webhook delivery starts one), so each
 * message is claimed before it is sent: one claimed or failed a moment ago is
 * left alone until its wait is over.
 */
export async function flushOutbound(db: Db, meta: MetaApi, groupIds?: string[], now = new Date()) {
  const where = groupIds ? and(eq(whatsappOutbound.state, "queued"), inArray(whatsappOutbound.groupId, groupIds.length ? groupIds : ["00000000-0000-0000-0000-000000000000"])) : eq(whatsappOutbound.state, "queued");
  const all = await db.select().from(whatsappOutbound).where(where).orderBy(asc(whatsappOutbound.createdAt));
  const queued = all.filter((q) => !q.attempts || q.updatedAt.getTime() + SEND_BACKOFF_MS[Math.min(q.attempts, SEND_BACKOFF_MS.length) - 1] <= now.getTime());
  const byGroup = new Map<string, typeof queued>();
  // A question that expects its own reply goes out alone: joined to others, a reply couldn't say which it answers.
  const batchKey = (q: (typeof queued)[number]) => {
    const meta = q.meta as { memberAsk?: string; cancelDraft?: string } | null;
    return meta?.memberAsk || meta?.cancelDraft ? `${q.groupId}:${q.id}` : q.groupId;
  };
  for (const q of queued) byGroup.set(batchKey(q), [...(byGroup.get(batchKey(q)) ?? []), q]);

  let sent = 0;
  for (const due of byGroup.values()) {
    const groupId = due[0].groupId;
    const [group] = await db.select().from(whatsappGroups).where(eq(whatsappGroups.id, groupId));
    if (!group?.waGroupId || group.status !== "active") {
      await db.update(whatsappOutbound).set({ state: "failed", error: "group not active", updatedAt: now }).where(inArray(whatsappOutbound.id, due.map((r) => r.id)));
      continue;
    }
    // Only the run whose count of tries still matches gets the row.
    const rows: typeof due = [];
    for (const r of due) {
      const [mine] = await db
        .update(whatsappOutbound)
        .set({ attempts: r.attempts + 1, updatedAt: now })
        .where(and(eq(whatsappOutbound.id, r.id), eq(whatsappOutbound.state, "queued"), eq(whatsappOutbound.attempts, r.attempts)))
        .returning({ id: whatsappOutbound.id });
      if (mine) rows.push(r);
    }
    if (!rows.length) continue;
    const ids = rows.map((r) => r.id);
    const text = rows.map((r) => r.text).join("\n\n").slice(0, MAX_TEXT);
    const replyTo = rows.length === 1 ? rows[0].replyTo : null;
    try {
      const phone = directPhone(group.waGroupId);
      const { messageId } = phone ? await meta.sendDirectText(phone, text, replyTo) : await meta.sendGroupText(group.waGroupId, text, replyTo);
      const sentAt = new Date();
      await db
        .update(whatsappOutbound)
        // The bot's echoed copy may have come back first and set the id replies quote: keep that one.
        .set({ state: "sent", waMessageId: sql`coalesce(${whatsappOutbound.waMessageId}, ${messageId})`, sentAt, updatedAt: sentAt, error: null })
        .where(inArray(whatsappOutbound.id, ids));
      sent++;
    } catch (e) {
      const retry = !(e instanceof MetaError) || e.retryable;
      const msg = e instanceof Error ? e.message : String(e);
      for (const r of rows) {
        const giveUp = !retry || r.attempts + 1 >= MAX_SEND_ATTEMPTS;
        await db
          .update(whatsappOutbound)
          .set({ state: giveUp ? "failed" : "queued", error: msg.slice(0, 500), updatedAt: now })
          .where(eq(whatsappOutbound.id, r.id));
      }
    }
  }
  return { sent };
}

type SentRow = { id: string; waMessageId: string | null; text: string };

/**
 * The one send whose text is `text`, or nothing when more than one could be
 * it: the same read-back can go out twice, and giving an older one the new id
 * would let one "ok" save both. An id already written the full way
 * (true_/false_) is a real one, so that row is never given another. Rows that
 * went out joined as one message share an id (or have none yet).
 */
function sendWithText<T extends SentRow>(rows: T[], text: string): T[] {
  const open = rows.filter((r) => !/^(true|false)_/.test(r.waMessageId ?? ""));
  const sends = new Map<string, T[]>();
  for (const r of open) sends.set(r.waMessageId ?? "", [...(sends.get(r.waMessageId ?? "") ?? []), r]);
  let matches = [...sends.values()].filter((batch) => batch.map((r) => r.text).join("\n\n").slice(0, MAX_TEXT).trim() === text);
  if (!matches.length) matches = open.filter((r) => r.text.trim() === text).map((r) => [r]);
  return matches.length === 1 ? matches[0] : [];
}

/**
 * The bot's own message, as it comes back through Periskope's webhook. Its
 * id there is written the way members' replies will quote it, so it becomes
 * the id kept for that message. Found by Periskope's unique id (or the id
 * the send returned); failing that, by the same text sent in that chat in
 * the last 15 minutes. Returns how many were updated.
 */
export async function linkOwnMessage(db: Db, own: { waMessageId: string; uniqueId?: string | null; waGroupId?: string | null; text?: string | null }) {
  const { waMessageId } = own;
  const keys = [own.uniqueId, waMessageId].filter((k): k is string => !!k);
  const byId = await db
    .select({ id: whatsappOutbound.id, waMessageId: whatsappOutbound.waMessageId })
    .from(whatsappOutbound)
    .where(or(...keys.map((k) => waIdMatches(whatsappOutbound.waMessageId, k))));
  let rows = byId;
  if (!rows.length && own.waGroupId && own.text?.trim()) {
    const [group] = await db.select({ id: whatsappGroups.id }).from(whatsappGroups).where(eq(whatsappGroups.waGroupId, own.waGroupId));
    if (group) {
      const since = new Date(Date.now() - 15 * 60_000);
      const recent = await db
        .select({ id: whatsappOutbound.id, waMessageId: whatsappOutbound.waMessageId, text: whatsappOutbound.text })
        .from(whatsappOutbound)
        .where(and(eq(whatsappOutbound.groupId, group.id), inArray(whatsappOutbound.state, ["queued", "sent", "delivered", "read"]), gte(whatsappOutbound.updatedAt, since)))
        .orderBy(asc(whatsappOutbound.createdAt));
      rows = sendWithText(recent, own.text.trim());
    }
  }
  const toChange = rows.filter((r) => r.waMessageId !== waMessageId).map((r) => r.id);
  if (!toChange.length) return 0;
  await db.update(whatsappOutbound).set({ waMessageId, updatedAt: new Date() }).where(inArray(whatsappOutbound.id, toChange));
  return toChange.length;
}

const RANK = { queued: 0, sent: 1, delivered: 2, read: 3, failed: 4, merged: 0 } as const;

/**
 * A delivery status from Meta. Per-member statuses arrive separately; the
 * message counts as delivered once any member has it, read once any read it.
 * A failure is kept only while nothing better was reported.
 */
export async function applyStatus(db: Db, waMessageId: string, status: string, error?: string | null) {
  const next = status === "sent" || status === "delivered" || status === "read" || status === "failed" ? status : null;
  if (!next) return 0;
  const rows = await db.select({ id: whatsappOutbound.id, state: whatsappOutbound.state }).from(whatsappOutbound).where(waIdMatches(whatsappOutbound.waMessageId, waMessageId));
  let n = 0;
  for (const r of rows) {
    const better = next === "failed" ? r.state === "sent" || r.state === "queued" : RANK[next] > RANK[r.state] || r.state === "failed";
    if (!better) continue;
    await db
      .update(whatsappOutbound)
      .set({ state: next, error: next === "failed" ? (error ?? "failed").slice(0, 500) : null, updatedAt: new Date() })
      .where(eq(whatsappOutbound.id, r.id));
    n++;
  }
  return n;
}
