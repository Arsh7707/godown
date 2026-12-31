/**
 * What the agent says in a group. Short, plain words; never ids, JSON or
 * error codes. A group set to "hi" gets Hinglish in Latin letters, the way
 * traders type on WhatsApp (not the app's Devanagari); "en" gets English.
 * *bold* is WhatsApp's own bold, used for the one thing to look at.
 */
import { formatDay } from "@/lib/dates";
import { formatQty } from "@/lib/qty";
import { messages, type Lang } from "@/i18n/messages";

export interface QtyLine {
  name: string;
  /** Centi. */
  qty: number;
  unit: string;
}

/** Hinglish for a "hi" group, English otherwise. */
export const say = (lang: Lang, hinglish: string, english: string) => (lang === "hi" ? hinglish : english);

const qty = (l: QtyLine) => `${formatQty(l.qty)} ${l.unit}`.trim();
/** At most this many lines in an answer; the rest are counted. */
const MAX_LINES = 5;

function list(lines: QtyLine[], lang: Lang) {
  const shown = lines.slice(0, MAX_LINES).map((l) => `• ${l.name} — ${qty(l)}`);
  const more = lines.length - MAX_LINES;
  if (more > 0) shown.push(say(lang, `…aur ${more} item`, `…and ${more} more`));
  return shown.join("\n");
}

export interface ConfirmedEntry {
  date: string;
  partyName: string;
  /** Quantities in centi; orders carry the party's pending balance per line. */
  lines: { itemName: string; unit: string; quantity: number; balance?: number }[];
  transport?: string | null;
  lrNumber?: string | null;
  notes?: string | null;
}

export const texts = {
  /** After an approved entry: what was saved, and for an order what is now pending. */
  confirmed: (lang: Lang, kind: "order" | "dispatch", e: ConfirmedEntry) => {
    const day = formatDay(e.date, messages("en").date);
    const title = kind === "order" ? say(lang, "Order save ho gaya", "Order saved") : say(lang, "Dispatch save ho gaya", "Dispatch saved");
    const lines = e.lines.map((l) => {
      const base = `• ${l.itemName} — ${formatQty(l.quantity)} ${l.unit}`;
      return kind === "order" && l.balance !== undefined ? `${base} (${say(lang, "baaki", "pending")}: ${formatQty(l.balance)} ${l.unit})` : base;
    });
    const extra = [
      kind === "dispatch" && e.transport?.trim() ? `${say(lang, "Transport", "Transport")}: ${e.transport.trim()}` : null,
      kind === "dispatch" && e.lrNumber?.trim() ? `LR: ${e.lrNumber.trim()}` : null,
      e.notes?.trim() ? `${say(lang, "Note", "Note")}: ${e.notes.trim()}` : null,
    ].filter(Boolean);
    return [`✅ *${title}* · ${day}`, `Party: *${e.partyName}*`, lines.join("\n"), extra.join("\n")].filter(Boolean).join("\n");
  },

  /** After goods in were approved: what came in, and the stock now. */
  stockIn: (lang: Lang, date: string, lines: { itemName: string; unit: string; change: number; after: number }[]) => {
    const day = formatDay(date, messages("en").date);
    const rows = lines.map((l) => `• ${l.itemName} — +${formatQty(l.change)} ${l.unit} (${say(lang, "stock", "in stock")}: ${formatQty(l.after)} ${l.unit})`);
    return [`✅ *${say(lang, "Maal add ho gaya", "Goods in saved")}* · ${day}`, ...rows].join("\n");
  },

  /** A reply tried to approve a draft that still needs a person to pick a party or item. */
  needsApp: (lang: Lang) =>
    say(lang, "Party ya item pakka nahi hai. App ke Inbox mein dekh ke save karo.", "The party or an item isn't clear. Please check it in the app's Inbox and save it there."),

  partyPending: (lang: Lang, party: string, lines: QtyLine[]) =>
    lines.length === 0 ? say(lang, `*${party}*: kuch baaki nahi`, `*${party}*: nothing pending`) : `${say(lang, `*${party}* ka baaki`, `*${party}* pending`)}\n${list(lines, lang)}`,

  itemPending: (lang: Lang, item: string, total: QtyLine | null, parties: number) =>
    !total || total.qty <= 0
      ? say(lang, `*${item}*: kuch baaki nahi`, `*${item}*: nothing pending`)
      : say(lang, `*${item}*: total ${qty(total)} baaki (${parties} party)`, `*${item}*: ${qty(total)} pending in all (${parties} ${parties === 1 ? "party" : "parties"})`),

  allPending: (lang: Lang, parties: string[]) => {
    if (!parties.length) return say(lang, "Kuch baaki nahi.", "Nothing pending.");
    const shown = parties.slice(0, MAX_LINES).map((p) => `• ${p}`);
    const more = parties.length - MAX_LINES;
    if (more > 0) shown.push(say(lang, `…aur ${more}`, `…and ${more} more`));
    const head = say(lang, `${parties.length} party ka maal baaki hai`, `Goods pending for ${parties.length} ${parties.length === 1 ? "party" : "parties"}`);
    return `${head}\n${shown.join("\n")}`;
  },

  /** One clarifying question when the party asked about could be several. */
  whichParty: (lang: Lang, names: string[]) => {
    const opts = names.map((n, i) => `${i + 1}. ${n}`).join("\n");
    return say(lang, `Kaunsi party?\n${opts}\nNumber reply karo.`, `Which party?\n${opts}\nReply with the number.`);
  },

  noSuchParty: (lang: Lang, said: string) => say(lang, `"${said}" naam ki koi party nahi mili.`, `No party called "${said}" found.`),
  noSuchItem: (lang: Lang, said: string) => say(lang, `"${said}" naam ka koi item nahi mila.`, `No item called "${said}" found.`),
};
