/**
 * A group's recent messages, brought in when it is linked, so the agent's
 * answers have the chat's context from day one.
 *
 * They are kept as history only: never read for orders, never answered,
 * never approve anything. What arrived by webhook before the group was
 * linked is not history: it is read as usual (see linkGroup).
 */
import { sql } from "drizzle-orm";
import type { Db } from "@/db/types";
import { whatsappEvents, whatsappGroups, whatsappWebhooks } from "@/db/schema";
import type { MetaApi } from "./meta";
import { parsePeriskope } from "./periskope";

type Group = typeof whatsappGroups.$inferSelect;

export const HISTORY_DAYS = 7;
export const HISTORY_LIMIT = 200;

/** Returns how many messages were added (0 when the provider can't list a chat's messages). */
export async function importHistory(db: Db, meta: MetaApi, group: Group, now = new Date()): Promise<number> {
  if (!meta.recentMessages || !group.waGroupId) return 0;
  const since = new Date(now.getTime() - HISTORY_DAYS * 24 * 60 * 60_000);
  const messages = (await meta.recentMessages(group.waGroupId, since, HISTORY_LIMIT)).slice(0, HISTORY_LIMIT);
  if (!messages.length) return 0;
  // Kept as it came, like every webhook body.
  const [hook] = await db.insert(whatsappWebhooks).values({ body: { event_type: "history", chat_id: group.waGroupId, messages } }).returning({ id: whatsappWebhooks.id });
  const rows = messages
    .flatMap((m) => parsePeriskope({ event_type: "message.created", data: m }))
    .filter((e) => e.type === "message" && e.waGroupId === group.waGroupId)
    // The 7 days are held here too, whatever the provider returns.
    .filter((e) => !(Date.parse(String((e.payload as { message?: { timestamp?: string } }).message?.timestamp ?? "")) < since.getTime()))
    .map((e) => {
      const at = Date.parse(String((e.payload as { message?: { timestamp?: string } }).message?.timestamp ?? ""));
      return {
        ...e,
        webhookId: hook.id,
        companyId: group.companyId,
        state: "done" as const,
        outcome: "history",
        processedAt: now,
        receivedAt: Number.isNaN(at) ? now : new Date(Math.min(at, now.getTime())),
      };
    });
  if (!rows.length) return 0;
  const added = await db.insert(whatsappEvents).values(rows).onConflictDoNothing({ target: whatsappEvents.dedupeKey }).returning({ id: whatsappEvents.id });
  return added.length;
}

/** Messages the bot sent itself: not history the members said (its words are in whatsapp_outbound). */
export const notOwn = sql`coalesce(${whatsappEvents.payload}->>'fromMe', 'false') <> 'true'`;
