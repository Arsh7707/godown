import { and, eq, isNull, like, not, or } from "drizzle-orm";
import { db } from "@/db/client";
import { whatsappGroups } from "@/db/schema";
import { fail, json, readJson, withUser } from "@/lib/api";
import { adminOverview, firmsWithMembers, linkGroup } from "@/whatsapp/admin";
import { processDue, retryEvent } from "@/whatsapp/process";
import { importHistory } from "@/whatsapp/history";
import { agentDeps, isPlatformAdmin } from "@/whatsapp/runtime";
import { DIRECT_PREFIX, whatsappMode } from "@/whatsapp/meta";

export const maxDuration = 60;

export async function GET() {
  return withUser(async (user) => {
    if (!isPlatformAdmin(user)) return fail("FORBIDDEN", 403);
    return json({ ok: true, mode: whatsappMode(), ...(await adminOverview(db)), firms: (await firmsWithMembers(db)).map((f) => ({ id: f.id, name: f.name })) });
  });
}

type Body =
  | { action: "retry"; eventId: string }
  | { action: "run" }
  | { action: "link"; companyId: string; waGroupId: string; language?: "hi" | "en" }
  | { action: "create"; companyId: string }
  | { action: "language"; groupId: string; language: "hi" | "en" };

export async function POST(req: Request) {
  return withUser(async (user) => {
    if (!isPlatformAdmin(user)) return fail("FORBIDDEN", 403);
    const b = (await readJson(req)) as Partial<Body> & Record<string, unknown>;
    const deps = agentDeps();
    switch (b.action) {
      case "retry":
        if (typeof b.eventId !== "string") return fail("BAD_INPUT");
        return json({ ok: true, ...(await retryEvent(deps, b.eventId)) });
      case "run":
        return json({ ok: true, ...(await processDue(deps, { limit: 200 })) });
      case "link":
        if (typeof b.companyId !== "string" || typeof b.waGroupId !== "string") return fail("BAD_INPUT");
        try {
          const group = await linkGroup(db, { companyId: b.companyId, waGroupId: b.waGroupId, language: b.language === "en" ? "en" : "hi" });
          // The chat's last week, as context for the agent's answers (never read for orders).
          const history = await importHistory(db, deps.meta, group).catch((e) => (console.error("whatsapp history", e), 0));
          return json({ ok: true, group, history });
        } catch (e) {
          return fail("GROUP_TAKEN", 409, { message: (e as Error).message });
        }
      case "create": {
        // One group per firm, made by the business number (Groups API). Live: the id arrives in a webhook.
        if (typeof b.companyId !== "string") return fail("BAD_INPUT");
        // Test chats (one-to-one) don't count: a firm still gets its one group.
        const [existing] = await db
          .select()
          .from(whatsappGroups)
          .where(and(eq(whatsappGroups.companyId, b.companyId), or(isNull(whatsappGroups.waGroupId), not(like(whatsappGroups.waGroupId, `${DIRECT_PREFIX}%`)))));
        if (existing) return fail("HAS_GROUP", 409);
        const firm = (await firmsWithMembers(db)).find((f) => f.id === b.companyId);
        if (!firm) return fail("NOT_FOUND", 404);
        const made = await deps.meta.createGroup(`${firm.name} · Godown`.slice(0, 128), "Orders, dispatches and pending, with Godown");
        if (made.waGroupId) return json({ ok: true, group: await linkGroup(db, { companyId: firm.id, waGroupId: made.waGroupId, subject: `${firm.name} · Godown`, inviteLink: made.inviteLink }) });
        const [row] = await db.insert(whatsappGroups).values({ companyId: firm.id, requestId: made.requestId, subject: `${firm.name} · Godown` }).returning();
        return json({ ok: true, group: row, pending: true });
      }
      case "language":
        if (typeof b.groupId !== "string") return fail("BAD_INPUT");
        await db.update(whatsappGroups).set({ language: b.language === "en" ? "en" : "hi", updatedAt: new Date() }).where(eq(whatsappGroups.id, b.groupId));
        return json({ ok: true });
      default:
        return fail("BAD_ACTION");
    }
  });
}
