/**
 * What the agent says in groups. Group messages are charged per member, so:
 * at most one message per cause (the unique cause key), and everything
 * queued for a group when it is sent goes out as one message.
 */
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import type { Db } from "@/db/types";
import { whatsappGroups, whatsappOutbound } from "@/db/schema";
import { MetaError, directPhone, type MetaApi } from "./meta";

export const MAX_SEND_ATTEMPTS = 5;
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
 * message it answers.
 */
export async function flushOutbound(db: Db, meta: MetaApi, groupIds?: string[]) {
  const where = groupIds ? and(eq(whatsappOutbound.state, "queued"), inArray(whatsappOutbound.groupId, groupIds.length ? groupIds : ["00000000-0000-0000-0000-000000000000"])) : eq(whatsappOutbound.state, "queued");
  const queued = await db.select().from(whatsappOutbound).where(where).orderBy(asc(whatsappOutbound.createdAt));
  const byGroup = new Map<string, typeof queued>();
  for (const q of queued) byGroup.set(q.groupId, [...(byGroup.get(q.groupId) ?? []), q]);

  let sent = 0;
  for (const [groupId, rows] of byGroup) {
    const [group] = await db.select().from(whatsappGroups).where(eq(whatsappGroups.id, groupId));
    const ids = rows.map((r) => r.id);
    if (!group?.waGroupId || group.status !== "active") {
      await db.update(whatsappOutbound).set({ state: "failed", error: "group not active", updatedAt: new Date() }).where(inArray(whatsappOutbound.id, ids));
      continue;
    }
    const text = rows.map((r) => r.text).join("\n\n").slice(0, MAX_TEXT);
    const replyTo = rows.length === 1 ? rows[0].replyTo : null;
    try {
      const phone = directPhone(group.waGroupId);
      const { messageId } = phone ? await meta.sendDirectText(phone, text, replyTo) : await meta.sendGroupText(group.waGroupId, text, replyTo);
      const now = new Date();
      await db
        .update(whatsappOutbound)
        .set({ state: "sent", waMessageId: messageId, sentAt: now, updatedAt: now, attempts: sql`${whatsappOutbound.attempts} + 1`, error: null })
        .where(inArray(whatsappOutbound.id, ids));
      sent++;
    } catch (e) {
      const retry = !(e instanceof MetaError) || e.retryable;
      const msg = e instanceof Error ? e.message : String(e);
      for (const r of rows) {
        const giveUp = !retry || r.attempts + 1 >= MAX_SEND_ATTEMPTS;
        await db
          .update(whatsappOutbound)
          .set({ state: giveUp ? "failed" : "queued", error: msg.slice(0, 500), attempts: r.attempts + 1, updatedAt: new Date() })
          .where(eq(whatsappOutbound.id, r.id));
      }
    }
  }
  return { sent };
}

/**
 * Periskope sometimes answers a send with only its own provisional id; the
 * bot's copy of the message then arrives through the webhook with both ids.
 * The real one replaces the provisional one, so a reply quoting it is found.
 */
export async function linkOwnMessage(db: Db, uniqueId: string, waMessageId: string) {
  if (uniqueId === waMessageId) return 0;
  const rows = await db.update(whatsappOutbound).set({ waMessageId, updatedAt: new Date() }).where(eq(whatsappOutbound.waMessageId, uniqueId)).returning({ id: whatsappOutbound.id });
  return rows.length;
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
  const rows = await db.select({ id: whatsappOutbound.id, state: whatsappOutbound.state }).from(whatsappOutbound).where(eq(whatsappOutbound.waMessageId, waMessageId));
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
