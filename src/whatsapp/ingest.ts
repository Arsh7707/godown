/**
 * The webhook's first job, before answering Meta: keep the body as it came,
 * then one event row per message / status / group change. A message Meta
 * delivers twice has the same id and is kept once.
 */
import { and, eq, inArray } from "drizzle-orm";
import type { Db } from "@/db/types";
import { whatsappEvents, whatsappWebhooks } from "@/db/schema";
import { parseWebhook, type ParsedEvent } from "./webhook";

export async function ingestWebhook(db: Db, body: unknown, parse: (body: unknown) => ParsedEvent[] = parseWebhook): Promise<{ webhookId: string; events: number; newEventIds: string[]; duplicates: number }> {
  const [hook] = await db.insert(whatsappWebhooks).values({ body: body ?? {} }).returning({ id: whatsappWebhooks.id });
  const parsed = parse(body);
  if (!parsed.length) return { webhookId: hook.id, events: 0, newEventIds: [], duplicates: 0 };
  const inserted = await db
    .insert(whatsappEvents)
    .values(parsed.map((e) => ({ ...e, webhookId: hook.id })))
    .onConflictDoNothing({ target: whatsappEvents.dedupeKey })
    .returning({ id: whatsappEvents.id });
  // A message the history import listed before its webhook arrived is not history: it is read as usual.
  const late: string[] = [];
  for (const e of inserted.length < parsed.length ? parsed.filter((p) => p.type === "message") : []) {
    const rows = await db
      .update(whatsappEvents)
      .set({ ...e, webhookId: hook.id, companyId: null, state: "pending", outcome: null, processedAt: null, nextAttemptAt: new Date() })
      .where(and(eq(whatsappEvents.dedupeKey, e.dedupeKey), eq(whatsappEvents.outcome, "history")))
      .returning({ id: whatsappEvents.id });
    late.push(...rows.map((r) => r.id));
  }
  const newEventIds = [...inserted.map((r) => r.id), ...late];
  return { webhookId: hook.id, events: parsed.length, newEventIds, duplicates: parsed.length - newEventIds.length };
}

/** Events already stored for these keys (to tell a duplicate delivery from a new one). */
export async function eventsByKey(db: Db, keys: string[]) {
  if (!keys.length) return [];
  return db.select().from(whatsappEvents).where(inArray(whatsappEvents.dedupeKey, keys));
}
