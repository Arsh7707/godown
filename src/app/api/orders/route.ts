import { orderPage, type OrderFilter } from "@/ledger/queries";
import { ctxFor } from "@/auth/session";
import { db } from "@/db/client";
import { saveEntry, type SaveBody } from "@/entries/save";
import { fail, json, withUser, readJson } from "@/lib/api";
import { afterLearn, afterStaffAction, afterStockChange } from "@/notify/hooks";
import { picksFrom } from "@/masters/learn";
import { afterAppSave, draftOfSave } from "@/whatsapp/runtime";

export async function POST(req: Request) {
  return withUser(async (user) => {
    const b = await readJson<SaveBody>(req);
    if (!b.entryCaptureId || !b.partyId || !b.date || !b.lines?.length) return fail("INCOMPLETE");
    // Opened from a WhatsApp draft in the Inbox: saved the same way, marked as from WhatsApp.
    const draft = await draftOfSave(user, b.entryCaptureId);
    const r = await saveEntry(user, "order", b as SaveBody, { channel: draft ? "whatsapp" : "app" });
    if (draft) await afterAppSave(user, draft, b as SaveBody, "orderId" in r.result ? r.result.orderId : null);
    if (!r.result.duplicate) {
      afterStockChange(user);
      afterLearn(user, picksFrom(b));
      afterStaffAction(user, { action: "order.create", partyId: b.partyId, lines: b.lines, url: `/orders/${"orderId" in r.result ? r.result.orderId : ""}` });
    }
    const orderId = "orderId" in r.result ? r.result.orderId : undefined;
    return json({ ok: true, ...r, share: { ...r.share, orderId } });
  });
}

const FILTERS: OrderFilter[] = ["open", "done", "cancelled", "all"];

/** One page of the Orders list: `filter`, `q` (search), `item`, `offset`, `limit`. */
export async function GET(req: Request) {
  const p = new URL(req.url).searchParams;
  const count = (name: string) => {
    const n = Number(p.get(name));
    return Number.isInteger(n) && n > 0 ? n : undefined;
  };
  return withUser(async (user) =>
    json({
      ok: true,
      page: await orderPage(db, ctxFor(user), {
        filter: FILTERS.find((f) => f === p.get("filter")),
        q: p.get("q")?.slice(0, 100),
        itemId: p.get("item") || undefined,
        offset: count("offset"),
        limit: count("limit"),
      }),
    }),
  );
}
