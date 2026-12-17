/**
 * The one-line summary shown after saving, with a WhatsApp share button.
 * Plain text, built from saved data (not AI), in the user's UI language.
 */
import { formatQty } from "@/lib/qty";
import { fill } from "@/lib/text";
import { messages, type Lang } from "@/i18n/messages";

export interface ShareLine {
  itemName: string;
  unit: string;
  /** This entry's quantity (centi). */
  quantity: number;
  /** Party's total balance for this item after saving (centi). */
  balance: number;
}

export function shareText(lang: Lang, kind: "order" | "dispatch", partyName: string, lines: ShareLine[]): string {
  const t = messages(lang).share;
  const q = (c: number, unit: string) => `${formatQty(c)} ${unit}`;
  const parts = lines.map((l) => fill(kind === "dispatch" ? t.sent : t.ordered, { item: l.itemName, qty: q(l.quantity, l.unit), left: q(l.balance, l.unit) }));
  return `${partyName}: ${parts.join("; ")}`;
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
