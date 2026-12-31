/**
 * Approving in the chat, without opening the app.
 *
 * After reading an order or dispatch the agent replies once with what it
 * read: the party, each item and quantity, and which names are new. The
 * owner (or a supervisor) replies "ok" to that message, or to the original
 * one, and it is saved through the app's own save path. New parties and
 * items are created at that moment, so a firm that starts empty never has
 * to open the app for a normal order. A reply that isn't "ok" or "no" is a
 * correction: the message is read again with it, and the agent shows the
 * new reading.
 *
 * Nothing is saved before that "ok", except with the group's auto-approve
 * setting (off unless the firm turns it on): then an order posted by an
 * owner or supervisor, with every name already known and nothing unclear,
 * is saved straight away.
 */
import type { Db } from "@/db/types";
import type { SessionUser } from "@/auth/login";
import { ctxOf } from "@/entries/save-core";
import { createItem, createParty } from "@/masters/service";
import type { Catalog, DraftEntry, ExtractionResult, IssueCode } from "@/extraction/types";
import type { MatchResult } from "@/extraction/matcher";
import { normalizeName } from "@/lib/normalize";
import { canonicalUnit, PACKING_UNITS } from "@/lib/units";
import type { Lang } from "@/i18n/messages";
import type { DraftRow } from "./drafts";
import { say } from "./texts";

/** Starts every read-back, so it is told apart from confirmations and answers. */
export const READBACK_MARK = "📝";

export type Ref = { id: string; name: string } | { id: null; name: string };

export interface PlanLine {
  item: Ref | null;
  /** As said, e.g. "5" (decimal string) or null when no quantity was read. */
  quantity: string | null;
  /** The unit to show and save: the item's own, or a packing unit. */
  unit: string | null;
  /** Unit for a new item (its own unit). */
  newItemUnit: string;
}

export type Blocker = "party" | "item" | "qty" | "unit" | "date" | "lines" | "unclear";

export interface Plan {
  draftId: string;
  kind: "order" | "dispatch" | "stock";
  party: Ref | null;
  lines: PlanLine[];
  blockers: Blocker[];
  /** Every name was already known, exactly (nothing new, nothing guessed). */
  allKnown: boolean;
}

/** Issues the chat can settle by itself: a name not found is proposed as new, a near one is taken. */
const SETTLED: IssueCode[] = ["PARTY_UNCERTAIN", "ITEM_UNCERTAIN"];
const BLOCKER: Partial<Record<IssueCode, Blocker>> = {
  PARTY_MISSING: "party",
  QTY_MISSING: "qty",
  QTY_INVALID: "qty",
  UNIT_MISMATCH: "unit",
  DATE_INVALID: "date",
  ENTRY_DATE_FUTURE: "date",
  NO_LINES: "lines",
  NOT_RELEVANT: "unclear",
  UNREADABLE: "unclear",
};

const PACKING = new Set<string>(PACKING_UNITS);

/** A name as it will be saved for a new party or item: words capitalised, spaces tidied. */
export function newName(mention: string): string {
  return mention
    .trim()
    .replace(/\s+/g, " ")
    .split(" ")
    .map((w) => (/^[a-z]/.test(w) ? w[0].toUpperCase() + w.slice(1) : w))
    .join(" ")
    .slice(0, 120);
}

/** The catalog entry with this name (exact, ignoring case and spacing), if one was added since the draft was read. */
function byName(list: Catalog["parties"], name: string) {
  const n = normalizeName(name);
  return list.find((e) => normalizeName(e.name) === n || e.aliases.some((a) => normalizeName(a) === n)) ?? null;
}

function refFor(m: MatchResult, list: Catalog["parties"]): { ref: Ref | null; known: boolean } {
  if (m.status === "matched") return { ref: { id: m.id, name: m.name }, known: true };
  if (m.status === "choose") {
    const top = m.candidates[0];
    // A close name in the firm (e.g. "Sharmaa" for Sharma Textiles): taken, and shown, so the owner sees it.
    if (top) return { ref: { id: top.id, name: top.name }, known: false };
    const existing = byName(list, m.mention);
    return { ref: existing ? { id: existing.id, name: existing.name } : { id: null, name: newName(m.mention) }, known: false };
  }
  return { ref: null, known: false };
}

/** What saving this draft from the chat would save. */
export function planFor(d: DraftRow, catalog: Catalog): Plan {
  const r = d.result as ExtractionResult;
  const kind = d.kind === "dispatch" ? "dispatch" : d.kind === "stock" ? "stock" : "order";
  if (!r.ok || r.entries.length !== 1 || d.kind === "unclear" || d.flag)
    return { draftId: d.id, kind, party: null, lines: [], blockers: ["unclear"], allKnown: false };
  const e: DraftEntry = r.entries[0];
  const blockers = new Set<Blocker>();
  for (const i of e.issues) if (i.blocking && !SETTLED.includes(i.code) && BLOCKER[i.code]) blockers.add(BLOCKER[i.code]!);

  // Goods in come into the firm's own godown: no party.
  const party = kind === "stock" ? { ref: null, known: true } : refFor(e.draft.party, catalog.parties);
  if (kind === "stock") blockers.delete("party");
  else if (!party.ref) blockers.add("party");
  let allKnown = party.known;

  const lines: PlanLine[] = e.draft.lines.map((l) => {
    const it = refFor(l.item, catalog.items);
    if (!it.ref) blockers.add("item");
    if (!it.known) allKnown = false;
    if (!l.quantity) blockers.add("qty");
    const said = l.unitSaid ? canonicalUnit(l.unitSaid) : null;
    const packing = said && PACKING.has(said) ? said : null;
    const own = it.ref?.id ? (catalog.items.find((c) => c.id === it.ref!.id)?.unit ?? "pcs") : packing ? "pcs" : said || "pcs";
    return { item: it.ref, quantity: l.quantity, unit: l.unit ?? (it.ref?.id ? own : packing ?? own), newItemUnit: packing ? "pcs" : said || "pcs" };
  });
  if (!lines.length) blockers.add("lines");
  return { draftId: d.id, kind, party: party.ref, lines, blockers: [...blockers], allKnown: allKnown && blockers.size === 0 };
}

/**
 * Create what is new and point the draft at it, so it saves like a draft
 * read with every name known. Returns the draft to save, or null when
 * something still needs a person.
 */
export async function settleDraft(db: Db, user: SessionUser, d: DraftRow, plan: Plan): Promise<DraftRow | null> {
  if (plan.blockers.length || (!plan.party && plan.kind !== "stock")) return null;
  const r = d.result as Extract<ExtractionResult, { ok: true }>;
  const e = r.entries[0];
  const ctx = ctxOf(user);
  const partyId = plan.party ? (plan.party.id ?? (await createParty(db, ctx, { name: plan.party.name })).id) : null;
  const lines = [];
  for (const [i, l] of e.draft.lines.entries()) {
    const p = plan.lines[i];
    if (!p.item) return null;
    const itemId = p.item.id ?? (await createItem(db, ctx, { name: p.item.name, unit: p.newItemUnit })).id;
    // A new item gets the unit said as its own; only a packing unit stays on the line.
    const unit = p.item.id ? l.unit : p.unit && PACKING.has(p.unit) ? p.unit : null;
    lines.push({ ...l, unit, item: { status: "matched" as const, id: itemId, name: p.item.name, mention: l.item.mention ?? p.item.name, candidates: [] } });
  }
  const party = plan.party && partyId ? { status: "matched" as const, id: partyId, name: plan.party.name, mention: e.draft.party.mention ?? plan.party.name, candidates: [] } : e.draft.party;
  const entry: DraftEntry = { draft: { ...e.draft, party, lines }, issues: e.issues.filter((i) => !SETTLED.includes(i.code)), readyToConfirm: true };
  return { ...d, result: { ...r, entries: [entry] } };
}

// ---------------------------------------------------------------- words

const fmtQty = (q: string) => q.replace(/\.0+$/, "");

function lineText(l: PlanLine, lang: Lang) {
  const name = l.item ? l.item.name : say(lang, "_item ka naam?_", "_item name?_");
  const q = l.quantity ? `${fmtQty(l.quantity)} ${l.unit ?? ""}`.trim() : say(lang, "_kitna?_", "_how many?_");
  const isNew = l.item && !l.item.id ? ` _(${say(lang, "naya item", "new item")})_` : "";
  return `• ${name} — ${q}${isNew}`;
}

const BLOCKER_TEXT: Record<Blocker, { hi: string; en: string }> = {
  party: { hi: "party ka naam", en: "the party's name" },
  item: { hi: "item ka naam", en: "an item's name" },
  qty: { hi: "kitna", en: "how many" },
  unit: { hi: "unit (pcs/meter)", en: "the unit (pcs/meter)" },
  date: { hi: "date", en: "the date" },
  lines: { hi: "kaunsa maal", en: "which items" },
  unclear: { hi: "poori baat", en: "the message" },
};

/** The one message after a reading: what will be saved, and how to say yes or fix it. */
export function readBackText(plans: Plan[], lang: Lang): string {
  const parts = plans.map((p) => {
    if (p.kind === "stock") return [`*📦 ${say(lang, "Maal aaya", "Goods in")}*`, ...p.lines.map((l) => lineText(l, lang))].join("\n");
    const what = p.kind === "dispatch" ? say(lang, "Dispatch", "Dispatch") : say(lang, "Naya order", "New order");
    const party = p.party ? `*${p.party.name}*${p.party.id ? "" : ` _(${say(lang, "nayi party", "new party")})_`}` : say(lang, "_party?_", "_party?_");
    return [`*${what}*`, `Party: ${party}`, ...p.lines.map((l) => lineText(l, lang))].join("\n");
  });
  const missing = [...new Set(plans.flatMap((p) => p.blockers))];
  const ask = missing.length
    ? say(
        lang,
        `Samajh nahi aaya: ${missing.map((b) => BLOCKER_TEXT[b].hi).join(", ")}.\nIs message pe sahi detail reply karo.`,
        `Not clear: ${missing.map((b) => BLOCKER_TEXT[b].en).join(", ")}.\nReply to this message with the right details.`,
      )
    : say(lang, "Sahi hai? Is message pe *ok* reply karo.\nGalat hai? Sahi detail reply karo.", "Correct? Reply *ok* to this message.\nWrong? Reply with the right details.");
  return `${READBACK_MARK} ${parts.join("\n\n")}\n\n${ask}`;
}

/** An unclear message from a member: said once, so they know nothing was saved. */
export const unclearText = (lang: Lang) =>
  `${READBACK_MARK} ${say(lang, "Yeh message samajh nahi aaya.\nParty, item aur kitna, saaf likh ke dobara bhejo.", "I couldn't read this.\nPlease send it again with the party, the items and how many.")}`;
