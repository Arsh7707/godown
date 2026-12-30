import { formatDay } from "@/lib/dates";
import { formatQty } from "@/lib/qty";
import { messages, type Lang } from "@/i18n/messages";

export interface ShareLine {
  itemName: string;
  unit: string;
  /** Quantities in centi. Only orders include the party's pending balance. */
  quantity: number;
  balance?: number;
}

interface ShareDetails {
  date: string;
  transport?: string | null;
  lrNumber?: string | null;
  notes?: string | null;
}

export function shareText(lang: Lang, kind: "order" | "dispatch", partyName: string, lines: ShareLine[], details: ShareDetails): string {
  const t = messages(lang);
  const header = `${t.share[kind]} · ${formatDay(details.date, t.date, { year: true })}\n${t.e.party}: ${partyName}`;
  const items = lines.map(({ itemName, unit, quantity, balance }) => {
    const item = `• ${itemName} — ${formatQty(quantity)} ${unit}`;
    return kind === "order" && balance !== undefined ? `${item} (${t.pending}: ${formatQty(balance)} ${unit})` : item;
  });

  const shipping = [];
  if (kind === "dispatch") {
    if (details.transport?.trim()) shipping.push(`${t.e.transport}: ${details.transport.trim()}`);
    if (details.lrNumber?.trim()) shipping.push(`${t.share.lr}: ${details.lrNumber.trim()}`);
  }
  const notes = details.notes?.trim();
  return [header, items.join("\n"), shipping.join("\n"), notes && `${t.e.notes}: ${notes}`].filter(Boolean).join("\n\n");
}

export const whatsappUrl = (text: string) => `https://wa.me/?text=${encodeURIComponent(text)}`;

export interface StockShareLine {
  itemName: string;
  unit: string;
  change: number;
  after: number;
}

/** "Goods in: Crown +24 pcs (now 48)" / "Stock count: Crown 40 pcs (−5)". */
export function stockShareText(lang: Lang, kind: "receipt" | "count" | "adjustment", lines: StockShareLine[]): string {
  const sign = (c: number) => (c > 0 ? `+${formatQty(c)}` : c < 0 ? `−${formatQty(-c)}` : "0");
  const t = messages(lang).share;
  return `${t[kind]}: ${lines
    .map((l) => (kind === "count" ? `${l.itemName} ${formatQty(l.after)} ${l.unit} (${sign(l.change)})` : `${l.itemName} ${sign(l.change)} ${l.unit} (${t.now} ${formatQty(l.after)})`))
    .join("; ")}`;
}
