import { saveEntry } from "@/entries/save";
import { json, userRoute } from "@/lib/api";
import { OrderCreate } from "@/contracts/orders";
import { afterLearn, afterStaffAction, afterStockChange } from "@/notify/hooks";
import { picksFrom } from "@/masters/learn";

export const POST = userRoute(OrderCreate, async ({ body: b, user }) => {
  const r = await saveEntry(user, "order", b);
  if (!r.result.duplicate) {
    afterStockChange(user);
    afterLearn(user, picksFrom(b));
    afterStaffAction(user, { action: "order.create", partyId: b.partyId, lines: b.lines, url: `/orders/${"orderId" in r.result ? r.result.orderId : ""}` });
  }
  const orderId = "orderId" in r.result ? r.result.orderId : undefined;
  return json({ ok: true, ...r, share: { ...r.share, orderId } });
});
