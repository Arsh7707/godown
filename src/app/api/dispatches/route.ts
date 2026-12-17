import { saveEntry } from "@/entries/save";
import { json, userRoute } from "@/lib/api";
import { DispatchCreate } from "@/contracts/orders";
import { afterDispatch, afterLearn, afterStaffAction } from "@/notify/hooks";
import { picksFrom } from "@/masters/learn";

export const POST = userRoute(DispatchCreate, async ({ body: b, user }) => {
  const r = await saveEntry(user, "dispatch", b);
  if (!r.result.duplicate) {
    afterDispatch(user, b.partyId, b.lines);
    afterLearn(user, picksFrom(b));
    afterStaffAction(user, { action: "dispatch.create", partyId: b.partyId, lines: b.lines, url: `/dispatches/${"dispatchId" in r.result ? r.result.dispatchId : ""}` });
  }
  return json({ ok: true, ...r });
});
