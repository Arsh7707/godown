import { and, asc, eq, not, like } from "drizzle-orm";
import { db } from "@/db/client";
import { whatsappEvents, whatsappGroups, whatsappOutbound } from "@/db/schema";
import { fail, json, readJson, withUser } from "@/lib/api";
import { appSecret, directChatId, whatsappMode, DIRECT_PREFIX } from "@/whatsapp/meta";
import { signBody } from "@/whatsapp/signature";
import { fillPhones, loadFixtures, messageBody, type SimMessage } from "@/whatsapp/simulator";
import { firmsWithMembers, linkGroup } from "@/whatsapp/admin";
import { isPlatformAdmin, receiveWebhook } from "@/whatsapp/runtime";

export const maxDuration = 60;

const guard = async <T,>(fn: (user: Parameters<Parameters<typeof withUser>[0]>[0]) => Promise<T>) =>
  withUser(async (user) => {
    if (whatsappMode() === "live") return fail("SIMULATOR_OFF", 404);
    if (!isPlatformAdmin(user)) return fail("FORBIDDEN", 403);
    return fn(user) as Promise<Response>;
  });

/** The group chat as the simulator saw it: members' messages and what the agent said, in order. */
export async function GET(req: Request) {
  return guard(async () => {
    const q = new URL(req.url).searchParams;
    const companyId = q.get("companyId") ?? "";
    const phones = rolePhones((await firmsWithMembers(db)).find((f) => f.id === companyId)?.members ?? []);
    // "{owner}" or a phone: that member's one-to-one test chat.
    const direct = q.get("direct") ? fillPhones(q.get("direct")!, phones) : null;
    const [group] = await db
      .select()
      .from(whatsappGroups)
      .where(and(eq(whatsappGroups.companyId, companyId), direct ? eq(whatsappGroups.waGroupId, directChatId(direct)) : not(like(whatsappGroups.waGroupId, `${DIRECT_PREFIX}%`))));
    if (!group?.waGroupId) return json({ ok: true, chat: [], fixtures: fixtureList() });
    const ins = await db.select().from(whatsappEvents).where(and(eq(whatsappEvents.type, "message"), eq(whatsappEvents.waGroupId, group.waGroupId))).orderBy(asc(whatsappEvents.receivedAt)).limit(200);
    const outs = await db.select().from(whatsappOutbound).where(eq(whatsappOutbound.groupId, group.id)).orderBy(asc(whatsappOutbound.createdAt)).limit(200);
    const chat = [
      ...ins.map((e) => {
        const m = (e.payload as { message: Record<string, unknown> }).message;
        const type = String(m.type);
        const text = type === "text" ? (m.text as { body: string }).body : `[${type === "audio" ? "voice note" : type}${(m[type] as { caption?: string })?.caption ? `: ${(m[type] as { caption: string }).caption}` : ""}]`;
        return { at: e.receivedAt, from: e.senderPhone, id: e.waMessageId, replyTo: (m.context as { id?: string } | undefined)?.id ?? null, text, outcome: e.outcome, state: e.state, agent: false };
      }),
      ...outs.map((o) => ({ at: o.sentAt ?? o.createdAt, from: "Godown", id: o.waMessageId, replyTo: o.replyTo, text: o.text, outcome: null, state: o.state, agent: true })),
    ].sort((a, b) => new Date(a.at).getTime() - new Date(b.at).getTime());
    return json({ ok: true, group: { waGroupId: group.waGroupId, language: group.language }, chat, fixtures: fixtureList() });
  });
}

/** Who "{owner}", "{staff}"… are in a firm's fixtures. */
function rolePhones(members: { phone: string; role: string; supervisor: boolean }[]): Record<string, string> {
  const pick = (pred: (m: (typeof members)[number]) => boolean) => members.find(pred)?.phone;
  return {
    owner: pick((m) => m.role === "owner") ?? "",
    staff: pick((m) => m.role === "staff" && !m.supervisor) ?? pick((m) => m.role === "staff") ?? "",
    supervisor: pick((m) => m.role === "staff" && m.supervisor) ?? "",
    viewer: pick((m) => m.role === "viewer") ?? "",
  };
}

const fixtureList = () => loadFixtures().map((f) => ({ name: f.name, title: f.title, expect: f.expect }));

/**
 * Post fixture messages (or one typed message) into a firm's simulated group,
 * signed like Meta signs them, through the real webhook handling.
 */
export async function POST(req: Request) {
  return guard(async () => {
    const b = await readJson<{ companyId?: string; fixture?: string; direct?: boolean; message?: { from?: string; text?: string; replyTo?: string } }>(req);
    const firm = (await firmsWithMembers(db)).find((f) => f.id === b.companyId);
    if (!firm) return fail("NOT_FOUND", 404);
    let [group] = await db.select().from(whatsappGroups).where(and(eq(whatsappGroups.companyId, firm.id), not(like(whatsappGroups.waGroupId, `${DIRECT_PREFIX}%`))));
    if (!group?.waGroupId) group = await linkGroup(db, { companyId: firm.id, waGroupId: `sim-group-${firm.id.slice(0, 8)}`, subject: `${firm.name} · Godown`, language: "hi" });

    const members = firm.members;
    const phones = rolePhones(members);

    const fixture = b.fixture ? loadFixtures().find((f) => f.name === b.fixture) : null;
    if (b.fixture && !fixture) return fail("NOT_FOUND", 404);
    const list: (SimMessage & { badSignature?: boolean })[] = fixture
      ? fixture.messages.map((m) => ({ ...m, group: b.direct ? "" : (m.group ?? group.waGroupId!), from: fillPhones(m.from, phones), badSignature: fixture.badSignature }))
      : [{ group: b.direct ? "" : group.waGroupId!, from: fillPhones(b.message?.from ?? "{owner}", phones), text: b.message?.text ?? "", replyTo: b.message?.replyTo || undefined }];

    const ids: string[] = [];
    const results: { status: number; body: unknown }[] = [];
    for (const m of list) {
      const replyTo = m.replyTo?.startsWith("$") ? ids[Number(m.replyTo.slice(1))] : m.replyTo;
      const { id, body } = messageBody({ ...m, replyTo });
      ids.push(id);
      const raw = JSON.stringify(body);
      const sig = signBody(raw, m.badSignature ? "not-the-app-secret" : appSecret()!);
      const res = await receiveWebhook(raw, sig, { inline: true });
      results.push({ status: res.status, body: await res.json().catch(() => null) });
    }
    return json({ ok: true, ids, results });
  });
}
