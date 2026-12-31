/**
 * The platform admin's view of the agent, across firms: what came in, what
 * became of it, what failed, what each firm's group costs in messages.
 */
import { and, desc, eq, gte, inArray, isNull, lt, sql } from "drizzle-orm";
import type { Db } from "@/db/types";
import { companies, users, whatsappDrafts, whatsappEvents, whatsappGroups, whatsappOutbound } from "@/db/schema";
import { directPhone } from "./meta";

export async function adminOverview(db: Db, opts: { since?: Date } = {}) {
  const since = opts.since ?? new Date(Date.now() - 30 * 86_400_000);
  const groups = await db
    .select({ g: whatsappGroups, firm: companies.name })
    .from(whatsappGroups)
    .innerJoin(companies, eq(companies.id, whatsappGroups.companyId))
    .orderBy(companies.name);

  const inCount = await db
    .select({ companyId: whatsappEvents.companyId, n: sql<number>`count(*)::int` })
    .from(whatsappEvents)
    .where(and(eq(whatsappEvents.type, "message"), gte(whatsappEvents.receivedAt, since)))
    .groupBy(whatsappEvents.companyId);
  const outCount = await db
    .select({ companyId: whatsappOutbound.companyId, n: sql<number>`count(distinct coalesce(${whatsappOutbound.waMessageId}, ${whatsappOutbound.id}::text))::int` })
    .from(whatsappOutbound)
    .where(and(gte(whatsappOutbound.createdAt, since), inArray(whatsappOutbound.state, ["sent", "delivered", "read"])))
    .groupBy(whatsappOutbound.companyId);
  const draftCount = await db
    .select({ companyId: whatsappDrafts.companyId, state: whatsappDrafts.state, n: sql<number>`count(*)::int` })
    .from(whatsappDrafts)
    .where(gte(whatsappDrafts.createdAt, since))
    .groupBy(whatsappDrafts.companyId, whatsappDrafts.state);

  const perFirm = groups.map(({ g, firm }) => ({
    groupId: g.id,
    companyId: g.companyId,
    firm,
    waGroupId: g.waGroupId,
    subject: g.subject,
    status: g.status,
    language: g.language,
    inviteLink: g.inviteLink,
    messagesIn: inCount.find((c) => c.companyId === g.companyId)?.n ?? 0,
    messagesOut: outCount.find((c) => c.companyId === g.companyId)?.n ?? 0,
    drafts: Object.fromEntries(draftCount.filter((c) => c.companyId === g.companyId).map((c) => [c.state, c.n])),
  }));

  const failures = await db
    .select({ e: whatsappEvents, firm: companies.name })
    .from(whatsappEvents)
    .leftJoin(companies, eq(companies.id, whatsappEvents.companyId))
    .where(inArray(whatsappEvents.state, ["failed", "needs_manual", "processing"]))
    .orderBy(desc(whatsappEvents.receivedAt))
    .limit(50);
  const unrouted = await db
    .select({ waGroupId: whatsappEvents.waGroupId, n: sql<number>`count(*)::int`, last: sql<Date>`max(${whatsappEvents.receivedAt})` })
    .from(whatsappEvents)
    .where(and(eq(whatsappEvents.state, "unrouted"), isNull(whatsappEvents.companyId)))
    .groupBy(whatsappEvents.waGroupId)
    .orderBy(desc(sql`max(${whatsappEvents.receivedAt})`))
    .limit(20);
  const failedSends = await db.select().from(whatsappOutbound).where(eq(whatsappOutbound.state, "failed")).orderBy(desc(whatsappOutbound.updatedAt)).limit(20);

  const recent = await db
    .select({ e: whatsappEvents, firm: companies.name })
    .from(whatsappEvents)
    .leftJoin(companies, eq(companies.id, whatsappEvents.companyId))
    .orderBy(desc(whatsappEvents.receivedAt))
    .limit(60);
  const ids = recent.map((r) => r.e.id);
  const drafts = ids.length ? await db.select().from(whatsappDrafts).where(inArray(whatsappDrafts.eventId, ids)) : [];

  return {
    perFirm,
    failures: failures.map(({ e, firm }) => ({ ...brief(e), firm })),
    unrouted,
    failedSends: failedSends.map((o) => ({ id: o.id, text: o.text, error: o.error, attempts: o.attempts, at: o.updatedAt })),
    recent: recent.map(({ e, firm }) => ({
      ...brief(e),
      firm,
      drafts: drafts
        .filter((d) => d.eventId === e.id)
        .map((d) => ({ id: d.id, kind: d.kind, state: d.state, flag: d.flag, confidence: (d.confidence as { overall?: number }).overall ?? null })),
    })),
  };
}

function brief(e: typeof whatsappEvents.$inferSelect) {
  const m = (e.payload as { message?: { type?: string; text?: { body?: string }; context?: { id?: string } } }).message;
  return {
    id: e.id,
    // The WhatsApp ids, so a reply that found nothing can be compared with what it quoted.
    waMessageId: e.waMessageId,
    replyTo: m?.context?.id ?? null,
    type: e.type,
    state: e.state,
    outcome: e.outcome,
    attempts: e.attempts,
    lastError: e.lastError,
    waGroupId: e.waGroupId,
    sender: e.senderPhone,
    messageType: m?.type ?? null,
    text: m?.text?.body?.slice(0, 200) ?? null,
    at: e.receivedAt,
  };
}

/** Admin: connect a firm to a group id (one group per firm; a group belongs to one firm). */
export async function linkGroup(db: Db, input: { companyId: string; waGroupId: string; language?: "hi" | "en"; subject?: string | null; inviteLink?: string | null }) {
  const waGroupId = input.waGroupId.trim();
  if (!waGroupId) throw new Error("group id required");
  const [taken] = await db.select().from(whatsappGroups).where(eq(whatsappGroups.waGroupId, waGroupId));
  const phone = directPhone(waGroupId);
  if (taken && taken.companyId !== input.companyId && phone) {
    // A one-to-one test chat moves to another firm the same phone is a member of (e.g. a test firm). Its old drafts stay where they were.
    const [member] = await db.select({ id: users.id }).from(users).where(and(eq(users.companyId, input.companyId), eq(users.phone, phone), eq(users.active, true)));
    if (!member) throw new Error("That phone is not a member of this firm");
    const [moved] = await db.update(whatsappGroups).set({ companyId: input.companyId, updatedAt: new Date() }).where(eq(whatsappGroups.id, taken.id)).returning();
    return moved;
  }
  if (taken && taken.companyId !== input.companyId) throw new Error("This group belongs to another firm");
  if (taken) return taken;
  const [row] = await db
    .insert(whatsappGroups)
    .values({ companyId: input.companyId, waGroupId, language: input.language ?? "hi", subject: input.subject ?? null, inviteLink: input.inviteLink ?? null })
    .returning();
  // What was posted there before it was linked is read now.
  await db.update(whatsappEvents).set({ state: "pending", nextAttemptAt: new Date(), attempts: 0 }).where(and(eq(whatsappEvents.waGroupId, waGroupId), eq(whatsappEvents.state, "unrouted")));
  return row;
}

/** Firms for the admin's pickers, with their members' phones (for the simulator). */
export async function firmsWithMembers(db: Db) {
  const firms = await db.select({ id: companies.id, name: companies.name }).from(companies).orderBy(companies.name);
  const members = await db.select({ companyId: users.companyId, phone: users.phone, name: users.name, role: users.role, supervisor: users.supervisor }).from(users).where(eq(users.active, true));
  return firms.map((f) => ({ ...f, members: members.filter((m) => m.companyId === f.id) }));
}

/**
 * Whether the agent can still talk: replies waiting too long to go out, or
 * several failed sends in the last hour, mean the bot's number is down
 * (phone offline, logged out, banned) or the provider is failing. Checked
 * by the sweep, which raises an alert outside WhatsApp.
 */
export async function agentHealth(db: Db, now = new Date()) {
  const tenMinAgo = new Date(now.getTime() - 10 * 60_000);
  const hourAgo = new Date(now.getTime() - 60 * 60_000);
  const [stuck] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(whatsappOutbound)
    .where(and(eq(whatsappOutbound.state, "queued"), lt(whatsappOutbound.createdAt, tenMinAgo)));
  const [failed] = await db
    .select({ n: sql<number>`count(*)::int`, last: sql<string | null>`max(${whatsappOutbound.error})` })
    .from(whatsappOutbound)
    .where(and(eq(whatsappOutbound.state, "failed"), gte(whatsappOutbound.updatedAt, hourAgo)));
  const problems: string[] = [];
  if (stuck.n > 0) problems.push(`${stuck.n} replies waiting more than 10 minutes to go out`);
  if (failed.n >= 3) problems.push(`${failed.n} replies failed in the last hour (e.g. ${failed.last ?? "no error text"})`);
  return { healthy: problems.length === 0, problems, stuckSends: stuck.n, failedLastHour: failed.n };
}
