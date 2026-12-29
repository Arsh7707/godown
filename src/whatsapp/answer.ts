/**
 * Answers to "kitna pending hai Sharma ka?" from the ledger. Read-only.
 * Names are matched the same way the app matches them (matcher.ts).
 */
import type { Db } from "@/db/types";
import { getPending, type Ctx } from "@/ledger/service";
import { balance } from "@/ledger/domain";
import { matchMention, type CatalogEntry } from "@/extraction/matcher";
import { loadCatalog } from "@/extraction/catalog";
import type { Lang } from "@/i18n/messages";
import { texts, type QtyLine } from "./texts";

export type Answer = { text: string; candidates?: { id: string; name: string }[] };

/** Most parties a clarifying question offers. */
const MAX_CHOICES = 4;

export async function answerPending(db: Db, ctx: Ctx, lang: Lang, ask: { party: string | null; item: string | null }): Promise<Answer> {
  const catalog = await loadCatalog(db, ctx.companyId, ctx.stockId ?? ctx.companyId);
  const party = ask.party?.trim();
  const item = ask.item?.trim();

  if (party) {
    const m = matchMention({ asWritten: party }, catalog.parties);
    if (m.status === "matched") return { text: await partyAnswer(db, ctx, lang, m.id, m.name, catalog.items) };
    const options = m.candidates.slice(0, MAX_CHOICES);
    if (options.length === 1 && options[0].score >= 0.95) return { text: await partyAnswer(db, ctx, lang, options[0].id, options[0].name, catalog.items) };
    if (options.length) return { text: texts.whichParty(lang, options.map((c) => c.name)), candidates: options.map((c) => ({ id: c.id, name: c.name })) };
    return { text: texts.noSuchParty(lang, party) };
  }

  if (item) {
    const m = matchMention({ asWritten: item }, catalog.items);
    const hit = m.status === "matched" ? { id: m.id, name: m.name } : m.candidates[0]?.score >= 0.95 ? m.candidates[0] : null;
    if (!hit) return { text: texts.noSuchItem(lang, item) };
    const { lines } = await getPending(db, ctx);
    const own = lines.filter((l) => l.itemId === hit.id && l.unit === null && balance(l) > 0);
    const total = own.reduce((s, l) => s + balance(l), 0);
    const unit = catalog.items.find((i) => i.id === hit.id)?.unit ?? "";
    return { text: texts.itemPending(lang, hit.name, total ? { name: hit.name, qty: total, unit } : null, new Set(own.map((l) => l.partyId)).size) };
  }

  const { byParty } = await getPending(db, ctx);
  const names = new Map(catalog.parties.map((p) => [p.id, p.name]));
  const open = byParty.filter((p) => p.balance > 0).sort((a, b) => (b.oldestDays ?? 0) - (a.oldestDays ?? 0));
  return { text: texts.allPending(lang, open.map((p) => names.get(p.key) ?? "?")) };
}

/** A reply to "which party?": a number from the list, or one of the names. */
export function pickCandidate(text: string, candidates: { id: string; name: string }[]) {
  const t = text.trim();
  const n = /^\d{1,2}\.?$/.test(t) ? Number(t.replace(".", "")) : NaN;
  if (n >= 1 && n <= candidates.length) return candidates[n - 1];
  const m = matchMention({ asWritten: t }, candidates.map((c) => ({ id: c.id, name: c.name, aliases: [] })));
  return m.status === "matched" ? { id: m.id, name: m.name } : null;
}

export async function partyAnswer(db: Db, ctx: Ctx, lang: Lang, partyId: string, partyName: string, items: CatalogEntry[]) {
  const { lines } = await getPending(db, ctx, { partyId });
  const byKey = new Map<string, QtyLine>();
  for (const l of lines) {
    const b = balance(l);
    if (b <= 0) continue;
    const item = items.find((i) => i.id === l.itemId);
    const unit = l.unit ?? item?.unit ?? "";
    const key = `${l.itemId}|${unit}`;
    const row = byKey.get(key) ?? { name: item?.name ?? "?", qty: 0, unit };
    row.qty += b;
    byKey.set(key, row);
  }
  return texts.partyPending(lang, partyName, [...byKey.values()]);
}
