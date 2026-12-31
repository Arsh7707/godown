/**
 * Cancelling a saved entry from the chat, without opening the app.
 *
 * Someone replies "cancel karo" (or "galat tha", "hata do") to the agent's
 * ✅ confirmation, or to the message the entry was read from. The agent asks
 * once what it will cancel; an "ok" to that question cancels it through the
 * ledger's own cancel, with the same rules as the app (an owner can always;
 * staff only their own entry, the same day). Nothing changes before that
 * "ok". A wrong quantity is fixed by cancelling and posting it again.
 */
import { and, eq, inArray, sql } from "drizzle-orm";
import type { Db } from "@/db/types";
import { whatsappDrafts, whatsappGroups, whatsappOutbound } from "@/db/schema";
import { ctxOf } from "@/entries/save-core";
import { cancelDispatch, cancelOrder } from "@/ledger/service";
import { reverseStockEntry } from "@/stock/service";
import { currentDispatchRevisions, currentOrderRevisions } from "@/ledger/state";
import { LedgerError } from "@/lib/errors";
import { memberAsUser, type DraftRow } from "./drafts";
import { queueOutbound } from "./outbound";
import { say } from "./texts";
import { waIdMatches } from "./ids";

type Group = typeof whatsappGroups.$inferSelect;

const CANCEL_WORDS = /^(cancel|cancle|cancl|radd|rad|hata|hatao|delete|galat|wrong|undo|ulta)\b|\b(cancel|radd|hata\s*do|delete|galat\s*(tha|hai|hua)|undo)\b|रद्द|कैंसल|गलत/i;

/** "cancel karo", "galat tha", "hata do": asking to undo a saved entry. Short messages only. */
export function asksToCancel(text: string | null | undefined): boolean {
  const t = (text ?? "").trim();
  if (!t || t.split(/\s+/).length > 6) return false;
  return CANCEL_WORDS.test(t);
}

/**
 * The approved entry a quoted message stands for: its ✅ confirmation, or the
 * message it was read from. "several" when it stands for more than one (two
 * confirmations sent as one, or a message read as two entries): never guessed.
 */
export async function savedEntryQuoted(db: Db, companyId: string, quoted: string): Promise<DraftRow | "several" | null> {
  const confs = await db
    .select({ causeKey: whatsappOutbound.causeKey })
    .from(whatsappOutbound)
    .where(and(eq(whatsappOutbound.companyId, companyId), waIdMatches(whatsappOutbound.waMessageId, quoted), sql`${whatsappOutbound.causeKey} like 'approval:%'`));
  const ids = confs.map((c) => c.causeKey.slice("approval:".length));
  const rows = await db
    .select()
    .from(whatsappDrafts)
    .where(
      and(
        eq(whatsappDrafts.companyId, companyId),
        sql`${whatsappDrafts.state} in ('approved', 'edited')`,
        ids.length ? inArray(whatsappDrafts.id, ids) : waIdMatches(whatsappDrafts.waMessageId, quoted),
      ),
    );
  if (rows.length > 1) return "several";
  return rows[0]?.entityId ? rows[0] : null;
}

export const whichToCancelText = (lang: "hi" | "en") =>
  say(lang, "Is message mein ek se zyada entry hain. Jo cancel karni hai, use app se cancel karein.", "This message holds more than one entry. Cancel the one you mean in the app.");

export const cancelNotYetText = (lang: "hi" | "en") =>
  say(lang, "Abhi cancel nahi hua. Cancel karne ke liye us sawaal pe *ok* reply karein.", "Not cancelled yet. Reply *ok* to the question to cancel it.");

/** `details`: the lines of the entry's own confirmation, so it is plain which one is meant. */
export const cancelAskText = (lang: "hi" | "en", d: DraftRow, details = "") => {
  const kind = d.kind === "dispatch" ? "dispatch" : d.kind === "stock" ? say(lang, "maal entry", "goods-in entry") : "order";
  const what = details ? `\n${details}` : "";
  return say(lang, `❌ Yeh ${kind} cancel karein?${what}\nIs message pe *ok* reply karo.`, `❌ Cancel this ${kind}?${what}\nReply *ok* to this message.`);
};

/** Ask before cancelling: the one question, quoting the confirmation or message replied to. */
export async function askToCancel(db: Db, group: Group, d: DraftRow, eventId: string, replyTo: string) {
  const [conf] = await db
    .select({ text: whatsappOutbound.text })
    .from(whatsappOutbound)
    .where(and(eq(whatsappOutbound.companyId, group.companyId), eq(whatsappOutbound.causeKey, `approval:${d.id}`)));
  const details = conf?.text.split("\n").slice(1).join("\n");
  await queueOutbound(db, { companyId: group.companyId, groupId: group.id, causeKey: `event:${eventId}`, text: cancelAskText(group.language, d, details), replyTo, meta: { cancelDraft: d.id } });
}

/** The entry a quoted "cancel this?" question was about. */
export async function cancelAsked(db: Db, companyId: string, quoted: string): Promise<string | null> {
  const [row] = await db
    .select({ id: sql<string | null>`${whatsappOutbound.meta}->>'cancelDraft'` })
    .from(whatsappOutbound)
    .where(and(eq(whatsappOutbound.companyId, companyId), waIdMatches(whatsappOutbound.waMessageId, quoted), sql`${whatsappOutbound.meta}->>'cancelDraft' is not null`))
    .limit(1);
  return row?.id ?? null;
}

export type CancelOutcome = "cancelled" | "already" | "not_allowed" | "gone";

/** Cancel the entry this draft became, as this member, through the ledger. */
export async function cancelSaved(db: Db, userId: string, draftId: string, reason: string): Promise<CancelOutcome> {
  const user = await memberAsUser(db, userId);
  if (!user) return "not_allowed";
  const [d] = await db.select().from(whatsappDrafts).where(and(eq(whatsappDrafts.id, draftId), eq(whatsappDrafts.companyId, user.companyId)));
  if (!d?.entityId) return "gone";
  const ctx = ctxOf(user);
  try {
    if (d.kind === "stock") {
      await reverseStockEntry(db, ctx, d.entityId, reason);
    } else if (d.kind === "dispatch") {
      const [cur] = await currentDispatchRevisions(db, user.companyId, d.entityId);
      if (!cur) return "gone";
      if (cur.status === "cancelled") return "already";
      await cancelDispatch(db, ctx, d.entityId, { baseRev: cur.rev, reason });
    } else {
      const [cur] = await currentOrderRevisions(db, user.companyId, d.entityId);
      if (!cur) return "gone";
      if (cur.status === "cancelled") return "already";
      await cancelOrder(db, ctx, d.entityId, { baseRev: cur.rev, reason });
    }
    return "cancelled";
  } catch (e) {
    if (e instanceof LedgerError && e.code === "ALREADY_CANCELLED") return "already";
    if (e instanceof LedgerError && (e.code === "FORBIDDEN" || e.code === "NOT_OWN_ENTRY" || e.code === "EDIT_WINDOW_CLOSED")) return "not_allowed";
    throw e;
  }
}

export const cancelDoneText = (lang: "hi" | "en", outcome: CancelOutcome, kind: string) =>
  outcome === "cancelled"
    ? say(lang, `✅ ${kind === "dispatch" ? "Dispatch" : kind === "stock" ? "Maal entry" : "Order"} cancel ho gaya.`, `✅ ${kind === "dispatch" ? "Dispatch" : kind === "stock" ? "Goods-in entry" : "Order"} cancelled.`)
    : outcome === "already"
      ? say(lang, "Yeh pehle se cancel hai.", "This was already cancelled.")
      : outcome === "not_allowed"
        ? say(lang, "Isse sirf owner (ya jisne save kiya, usi din) cancel kar sakta hai.", "Only an owner (or whoever saved it, the same day) can cancel this.")
        : say(lang, "Yeh entry nahi mili.", "That entry wasn't found.");
