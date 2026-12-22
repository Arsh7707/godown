/**
 * What the agent says in a group. Short, plain words; never ids, JSON or
 * error codes. Hindi in Devanagari like the app ("hi"), or English ("en").
 */
import { formatQty } from "@/lib/qty";
import type { Lang } from "@/i18n/messages";

export interface QtyLine {
  name: string;
  /** Centi. */
  qty: number;
  unit: string;
}

const qty = (l: QtyLine) => `${l.name} ${formatQty(l.qty)} ${l.unit}`;
/** At most this many lines in an answer; the rest are counted. */
const MAX_LINES = 5;

function list(lines: QtyLine[], lang: Lang) {
  const shown = lines.slice(0, MAX_LINES).map(qty).join(", ");
  const more = lines.length - MAX_LINES;
  if (more <= 0) return shown;
  return lang === "hi" ? `${shown} और ${more} माल` : `${shown} and ${more} more`;
}

export const texts = {
  /** After an approved entry: the same line the app shares, ticked. */
  confirmed: (shareLine: string) => `✅ ${shareLine}`,

  /** A reply tried to approve a draft that still needs a person to pick a party or item. */
  needsApp: (lang: Lang) =>
    lang === "hi" ? "इसमें पार्टी या माल पक्का नहीं है। ऐप के इनबॉक्स में देखकर सेव करें।" : "The party or an item isn't clear. Please check it in the app's Inbox and save it there.",

  partyPending: (lang: Lang, party: string, lines: QtyLine[]) =>
    lines.length === 0 ? (lang === "hi" ? `${party}: कुछ बाकी नहीं` : `${party}: nothing pending`) : lang === "hi" ? `${party} का बाकी: ${list(lines, lang)}` : `${party} pending: ${list(lines, lang)}`,

  itemPending: (lang: Lang, item: string, total: QtyLine | null, parties: number) =>
    !total || total.qty <= 0
      ? lang === "hi"
        ? `${item}: कुछ बाकी नहीं`
        : `${item}: nothing pending`
      : lang === "hi"
        ? `${item}: कुल ${formatQty(total.qty)} ${total.unit} बाकी (${parties} पार्टी)`
        : `${item}: ${formatQty(total.qty)} ${total.unit} pending in all (${parties} ${parties === 1 ? "party" : "parties"})`,

  allPending: (lang: Lang, parties: string[]) => {
    if (!parties.length) return lang === "hi" ? "कुछ बाकी नहीं।" : "Nothing pending.";
    const shown = parties.slice(0, MAX_LINES).join(", ");
    const more = parties.length - MAX_LINES;
    const rest = more > 0 ? (lang === "hi" ? ` और ${more}` : ` and ${more} more`) : "";
    return lang === "hi" ? `${parties.length} पार्टी का माल बाकी: ${shown}${rest}` : `Goods pending for ${parties.length} ${parties.length === 1 ? "party" : "parties"}: ${shown}${rest}`;
  },

  /** One clarifying question when the party asked about could be several. */
  whichParty: (lang: Lang, names: string[]) => {
    const opts = names.map((n, i) => `${i + 1}. ${n}`).join("\n");
    return lang === "hi" ? `कौन सी पार्टी?\n${opts}\nनंबर लिखकर जवाब दें।` : `Which party?\n${opts}\nReply with the number.`;
  },

  noSuchParty: (lang: Lang, said: string) => (lang === "hi" ? `"${said}" नाम की पार्टी नहीं मिली।` : `No party called "${said}" found.`),
  noSuchItem: (lang: Lang, said: string) => (lang === "hi" ? `"${said}" नाम का माल नहीं मिला।` : `No item called "${said}" found.`),
};
