import { eq } from "drizzle-orm";
import { db } from "@/db/client";
import { auditLog, whatsappGroups } from "@/db/schema";
import { fail, json, readJson, withUser } from "@/lib/api";

/** The firm's WhatsApp settings. Only an owner may change them. */
export async function POST(req: Request) {
  return withUser(async (user) => {
    if (user.role !== "owner") return fail("FORBIDDEN", 403);
    const b = await readJson<{ autoApprove?: unknown }>(req);
    if (typeof b.autoApprove !== "boolean") return fail("BAD_INPUT");
    await db.update(whatsappGroups).set({ autoApprove: b.autoApprove, updatedAt: new Date() }).where(eq(whatsappGroups.companyId, user.companyId));
    await db.insert(auditLog).values({ companyId: user.companyId, userId: user.userId, action: "whatsapp.settings", entityType: "company", entityId: user.companyId, details: { autoApprove: b.autoApprove } });
    return json({ ok: true });
  });
}
