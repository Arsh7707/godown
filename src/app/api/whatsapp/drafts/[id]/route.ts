import { db } from "@/db/client";
import { fail, json, readJson, withUser } from "@/lib/api";
import { draftFor, rejectDraft } from "@/whatsapp/drafts";

/** One WhatsApp draft of the firm, for the review screen. */
export async function GET(_req: Request, ctx: RouteContext<"/api/whatsapp/drafts/[id]">) {
  return withUser(async (user) => {
    const d = await draftFor(db, user.companyId, (await ctx.params).id);
    if (!d) return fail("NOT_FOUND", 404);
    return json({ ok: true, draft: { id: d.id, kind: d.kind, state: d.state, flag: d.flag, inputMethod: d.inputMethod, result: d.result, sourceText: d.sourceText, imageAttachmentId: d.imageAttachmentId, audioAttachmentId: d.audioAttachmentId } });
  });
}

/** Reject a draft from the Inbox: nothing is saved and nothing is said in the group. */
export async function POST(req: Request, ctx: RouteContext<"/api/whatsapp/drafts/[id]">) {
  return withUser(async (user) => {
    if (user.role === "viewer") return fail("FORBIDDEN", 403);
    const b = await readJson<{ action?: string; reason?: string }>(req);
    if (b.action !== "reject") return fail("BAD_ACTION");
    const d = await draftFor(db, user.companyId, (await ctx.params).id);
    if (!d) return fail("NOT_FOUND", 404);
    if (d.state !== "pending") return fail("ALREADY_DECIDED", 409);
    await rejectDraft(db, d, user, typeof b.reason === "string" ? b.reason : null, "app");
    return json({ ok: true });
  });
}
