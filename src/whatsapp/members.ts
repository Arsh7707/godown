/**
 * New people in a firm's group, set up from the chat.
 *
 * Someone posts who isn't in the firm's team yet: their message is kept for
 * a person (never read by the AI, never answered), and the agent asks the
 * owners once, in the group, what role they get. An owner replies to that
 * question: "staff", "supervisor" (with a name if they like: "staff Ramesh"),
 * or "nahi". The person is then added to the team the same way the app adds
 * them, and what they posted in the last day is read like any member's.
 * Nobody opens the app to add a team member.
 */
import { and, eq, gte, inArray, ne, sql } from "drizzle-orm";
import type { Db } from "@/db/types";
import { users, whatsappDrafts, whatsappEvents, whatsappGroups, whatsappOutbound } from "@/db/schema";
import { addUser } from "@/masters/profiles";
import { ctxOf } from "@/entries/save-core";
import { formatPhone } from "@/lib/phone";
import { memberAsUser } from "./drafts";
import { queueOutbound } from "./outbound";
import { say } from "./texts";
import { waIdMatches } from "./ids";

type Group = typeof whatsappGroups.$inferSelect;

/** How far back a new member's messages are read once they are added. */
const CATCH_UP_MS = 24 * 60 * 60_000;

const shown = (phone: string) => formatPhone(phone);

export const memberAskText = (lang: "hi" | "en", phone: string) =>
  say(
    lang,
    `👋 Naya member: *${shown(phone)}*\nInhe kya role dein? Owner is message pe reply kare:\n*staff*, *supervisor* ya *nahi*\n(naam bhi likh sakte ho: "staff Ramesh")`,
    `👋 New member: *${shown(phone)}*\nWhat role? An owner replies to this message:\n*staff*, *supervisor* or *no*\n(a name can go with it: "staff Ramesh")`,
  );

/** Ask the owners about this person, once per group (asking again is never needed: the question stays in the chat). */
export async function askAboutNewMember(db: Db, group: Group, phone: string) {
  // Already in this firm's list (someone who was removed): not new, and the app's Team screen is where to change it.
  const [known] = await db.select({ id: users.id }).from(users).where(and(eq(users.companyId, group.companyId), eq(users.phone, phone))).limit(1);
  if (known) return false;
  const id = await queueOutbound(db, { companyId: group.companyId, groupId: group.id, causeKey: `member:${group.id}:${phone}`, text: memberAskText(group.language, phone), meta: { memberAsk: phone } });
  return id !== null;
}

/** The person a quoted message asked about, if it was that question. */
export async function memberAsked(db: Db, companyId: string, quoted: string): Promise<string | null> {
  const [row] = await db
    .select({ phone: sql<string | null>`${whatsappOutbound.meta}->>'memberAsk'` })
    .from(whatsappOutbound)
    .where(and(eq(whatsappOutbound.companyId, companyId), waIdMatches(whatsappOutbound.waMessageId, quoted), sql`${whatsappOutbound.meta}->>'memberAsk' is not null`))
    .limit(1);
  return row?.phone ?? null;
}

export type MemberAnswer = { role: "staff" | "supervisor"; name: string | null } | { role: "none" } | null;

const STAFF = new Set(["staff", "स्टाफ", "worker", "karigar", "employee"]);
const SUPERVISOR = new Set(["supervisor", "सुपरवाइजर", "manager", "munim", "मुनीम"]);
const NONE = new Set(["nahi", "nahin", "na", "no", "नहीं", "ignore", "mat", "nai"]);
/** Can lead into a role ("haan supervisor", "add staff"); alone, they mean staff. */
const LEAD = new Set(["add", "haan", "ha", "yes", "ok"]);
/** Words around a role that are not the person's name. */
const NOT_NAME = new Set(["hai", "he", "h", "ko", "ji", "bana", "banao", "banado", "do", "dena", "kar", "karo", "kardo", "karein", "rakh", "rakho", "add", "naam", "name"]);

const bare = (w: string) => w.toLowerCase().replace(/[^\p{L}\p{M}]/gu, "");

/** "staff", "supervisor Ramesh", "nahi": what the owner said. Anything unsure ("staff nahi") is no answer. */
export function parseMemberAnswer(text: string | null | undefined): MemberAnswer {
  let words = (text ?? "").trim().split(/\s+/).filter(Boolean);
  if (!words.length || words.length > 6) return null;
  if (NONE.has(bare(words[0]))) return { role: "none" };
  const led = LEAD.has(bare(words[0]));
  if (led) words = words.slice(1);
  if (!words.length) return bare(text!.trim()) === "ok" ? null : { role: "staff", name: null };
  const first = bare(words[0]);
  const role = SUPERVISOR.has(first) ? "supervisor" : STAFF.has(first) ? "staff" : null;
  if (!role || words.slice(1).some((w) => NONE.has(bare(w)))) return null;
  const rest = words.slice(1).filter((w) => !NOT_NAME.has(bare(w))).join(" ");
  return { role, name: /\p{L}/u.test(rest) ? rest.slice(0, 60) : null };
}

/**
 * An owner answered the question about `phone`. Adds them to the team (as
 * the owner, through the app's own path) and reads what they posted in the
 * last day. Returns what happened, for the event's outcome.
 */
export async function answerMemberAsk(db: Db, group: Group, ownerUserId: string, phone: string, answer: Exclude<MemberAnswer, null>, now = new Date()) {
  if (answer.role === "none") return { outcome: "member:declined" as const, eventIds: [] as string[] };
  const owner = await memberAsUser(db, ownerUserId);
  if (!owner || owner.role !== "owner") return { outcome: "member:not_owner" as const, eventIds: [] as string[] };
  const supervisor = answer.role === "supervisor";
  try {
    await addUser(db, ctxOf(owner), { name: answer.name ?? shown(phone), phone, role: "staff", supervisor });
  } catch (e) {
    if ((e as { code?: string }).code !== "DUPLICATE_PHONE") throw e;
    // Already there just as asked (the answer given twice) is fine; anything else is not "added".
    const [same] = await db
      .select({ id: users.id })
      .from(users)
      .where(and(eq(users.companyId, owner.companyId), eq(users.phone, phone), eq(users.active, true), eq(users.role, "staff"), eq(users.supervisor, supervisor)));
    if (!same) return { outcome: "member:exists" as const, eventIds: [] as string[] };
  }
  // What they said while unknown: read now, like any member's message. Their "for a person" drafts make way.
  const since = new Date(now.getTime() - CATCH_UP_MS);
  // Never their replies or reactions: an "ok" said before they had a role must not approve anything now.
  const theirs = await db
    .select({ id: whatsappEvents.id })
    .from(whatsappEvents)
    .where(and(eq(whatsappEvents.waGroupId, group.waGroupId!), eq(whatsappEvents.senderPhone, phone), eq(whatsappEvents.type, "message"), inArray(whatsappEvents.outcome, ["unknown_sender", "chatter_unknown_sender"]), gte(whatsappEvents.receivedAt, since), sql`${whatsappEvents.payload}->'message'->'context' is null`));
  // One a person already dealt with in the Inbox is not read again.
  const done = theirs.length
    ? await db
        .select({ eventId: whatsappDrafts.eventId })
        .from(whatsappDrafts)
        .where(and(inArray(whatsappDrafts.eventId, theirs.map((e) => e.id)), ne(whatsappDrafts.state, "pending")))
    : [];
  const eventIds = theirs.map((e) => e.id).filter((id) => !done.some((d) => d.eventId === id));
  if (eventIds.length) {
    await db.delete(whatsappDrafts).where(and(inArray(whatsappDrafts.eventId, eventIds), eq(whatsappDrafts.state, "pending"), eq(whatsappDrafts.flag, "unknown_sender")));
    await db.update(whatsappEvents).set({ state: "pending", nextAttemptAt: now, attempts: 0 }).where(inArray(whatsappEvents.id, eventIds));
  }
  return { outcome: answer.role === "supervisor" ? ("member:supervisor" as const) : ("member:staff" as const), eventIds };
}

export const memberExistsText = (lang: "hi" | "en", phone: string) =>
  say(lang, `⚠️ *${shown(phone)}* pehle se kisi team list mein hai. App mein Manage → Team se badlein.`, `⚠️ *${shown(phone)}* is already on a team list. Change it in the app: Manage → Team.`);

export const memberAddedText = (lang: "hi" | "en", phone: string, name: string | null, role: "staff" | "supervisor") =>
  say(lang, `✅ *${name ?? shown(phone)}* ab ${role === "supervisor" ? "*supervisor*" : "*staff*"} hai.`, `✅ *${name ?? shown(phone)}* is now ${role === "supervisor" ? "a *supervisor*" : "*staff*"}.`);
