import { and, eq, inArray } from "drizzle-orm";
import { db } from "@/db/client";
import { captures, items } from "@/db/schema";
import { ctxFor } from "@/auth/session";
import { recordStock, type StockEntryKind } from "@/stock/service";
import { stockShareText, whatsappUrl } from "@/entries/share";
import type { InputMethod } from "@/ledger/service";
import { fail, json, withUser, readJson } from "@/lib/api";
import { unitLabel } from "@/lib/units";
import { afterLearn, afterStaffAction, afterStockChange } from "@/notify/hooks";
import { picksFrom } from "@/masters/learn";
import { afterAppSave, draftOfSave } from "@/whatsapp/runtime";
import type { SaveBody } from "@/entries/save-core";

interface Body {
  entryCaptureId?: string;
  captureId?: string | null;
  kind?: StockEntryKind;
  date?: string;
  notes?: string | null;
  inputMethod?: InputMethod;
  sourceAttachmentId?: string | null;
  sourceText?: string | null;
  lines?: { itemId: string; quantity: string; unit?: string | null }[];
  learn?: unknown;
  /** count: when it was counted, and the phone's clock at sending (both ISO). */
  countedAt?: string | null;
  sentAt?: string | null;
}

/** Goods in, a stock count, or an adjustment. */
export async function POST(req: Request) {
  return withUser(async (user) => {
    const b = (await readJson(req)) as Body;
    if (!b.entryCaptureId || !b.date || !b.lines?.length || !["receipt", "count", "adjustment"].includes(b.kind ?? "")) return fail("INCOMPLETE");
    const r = await recordStock(db, ctxFor(user), {
      captureId: b.entryCaptureId,
      kind: b.kind!,
      date: b.date,
      lines: b.lines,
      reason: b.notes ?? null,
      channel: "app",
      inputMethod: b.inputMethod ?? "form",
      sourceAttachmentId: b.sourceAttachmentId ?? null,
      sourceText: b.sourceText ?? null,
      countedAt: b.countedAt ?? null,
      sentAt: b.sentAt ?? null,
    });
    // Goods in from a WhatsApp draft (Inbox → Review): marked saved, and the one confirmation posted.
    const draft = b.kind === "receipt" && !r.duplicate ? await draftOfSave(user, b.entryCaptureId) : null;
    if (draft?.kind === "stock") await afterAppSave(user, draft, b as unknown as SaveBody, r.batchId, r.lines);
    if (b.captureId) {
      await db
        .update(captures)
        .set({ status: "confirmed", updatedAt: new Date() })
        .where(and(eq(captures.companyId, user.companyId), eq(captures.captureId, b.captureId)));
    }
    if (!r.duplicate) {
      afterStockChange(user);
      afterLearn(user, picksFrom(b));
      afterStaffAction(user, { action: `stock.${b.kind!}`, lines: b.lines, url: "/stock" });
    }
    if (r.duplicate) return json({ ok: true, duplicate: true, share: null });
    const its = await db.select({ id: items.id, name: items.name, unit: items.unit }).from(items).where(inArray(items.id, r.lines.map((l) => l.itemId)));
    const item = new Map(its.map((i) => [i.id, i]));
    const text = stockShareText(
      user.language,
      b.kind!,
      r.lines.map((l) => ({ itemName: item.get(l.itemId)?.name ?? "?", unit: unitLabel(l.unit, item.get(l.itemId)?.unit ?? ""), change: l.change, after: l.after })),
    );
    return json({ ok: true, batchId: r.batchId, share: { text, url: whatsappUrl(text) } });
  });
}
