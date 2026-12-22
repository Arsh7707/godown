import { saveEntry, type SaveBody } from "@/entries/save";
import { fail, json, withUser, readJson } from "@/lib/api";
import { afterDispatch, afterLearn, afterStaffAction } from "@/notify/hooks";
import { picksFrom } from "@/masters/learn";
import { afterAppSave, draftOfSave } from "@/whatsapp/runtime";

export async function POST(req: Request) {
  return withUser(async (user) => {
    const b = await readJson<SaveBody>(req);
    if (!b.entryCaptureId || !b.partyId || !b.date || !b.lines?.length) return fail("INCOMPLETE");
    // Opened from a WhatsApp draft in the Inbox: saved the same way, marked as from WhatsApp.
    const draft = await draftOfSave(user, b.entryCaptureId);
    const r = await saveEntry(user, "dispatch", b as SaveBody, { channel: draft ? "whatsapp" : "app" });
    if (draft) await afterAppSave(user, draft, b as SaveBody, "dispatchId" in r.result ? r.result.dispatchId : null);
    if (!r.result.duplicate) {
      afterDispatch(user, b.partyId, b.lines);
      afterLearn(user, picksFrom(b));
      afterStaffAction(user, { action: "dispatch.create", partyId: b.partyId, lines: b.lines, url: `/dispatches/${"dispatchId" in r.result ? r.result.dispatchId : ""}` });
    }
    return json({ ok: true, ...r });
  });
}
