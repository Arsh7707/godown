/**
 * The agent wired to the real world: the app's database and file storage,
 * Meta (live) or the simulator, Claude and Sarvam (or the fake AI), and the
 * AI cost book. Server only.
 */
import "server-only";
import { after } from "next/server";
import { db } from "@/db/client";
import { storage } from "@/storage";
import { claudeModels, defaultDeps } from "@/extraction";
import { overDailyLimit, recordClaudeUsage, recordSpeechUsage } from "@/entries/usage";
import type { SessionUser } from "@/auth/login";
import { normalizePhone } from "@/lib/phone";
import { ClaudeClassifier } from "./classify";
import { ClaudeAssistant } from "./assistant";
import { FakeAssistant, FakeClassifier, FakeExtractor, FakeTranscriber, fakeAiWanted } from "./fake-ai";
import { appSecret, directTestOn, metaApi, periskopeSecret } from "./meta";
import { parsePeriskope, phoneOfChatId, redactPrivateChat, verifyPeriskope } from "./periskope";
import { and, eq } from "drizzle-orm";
import { users } from "@/db/schema";
import { verifySignature } from "./signature";
import { ingestWebhook } from "./ingest";
import { processDue, type AgentDeps } from "./process";
import { afterDraftSaved, draftFor, draftIdOf, type DraftRow, type StockLine } from "./drafts";
import type { SaveBody } from "@/entries/save-core";

let meta: ReturnType<typeof metaApi> | null = null;

export function agentDeps(): AgentDeps {
  meta ??= metaApi();
  const fake = fakeAiWanted();
  return {
    db,
    meta,
    files: storage(),
    overAiLimit: fake ? undefined : overDailyLimit,
    directTest: directTestOn(),
    readers: ({ companyId, userId, captureId }) => {
      if (fake) return { reading: { extractor: new FakeExtractor(), transcriber: new FakeTranscriber(), timeoutMs: 20_000 }, classifier: new FakeClassifier(), assistant: new FakeAssistant() };
      const onUsage = (u: Parameters<typeof recordClaudeUsage>[3], model: string) => void recordClaudeUsage(companyId, userId, captureId, u, model).catch(() => {});
      const reading = defaultDeps({ onUsage });
      const transcriber = reading.transcriber;
      return {
        reading: {
          ...reading,
          // Voice notes are booked as speech-to-text cost; WhatsApp doesn't say their length, so it's estimated from size (~2 KB/s opus).
          transcriber: {
            transcribe: async (audio, o) => {
              const r = await transcriber.transcribe(audio, o);
              void recordSpeechUsage(companyId, userId, captureId, Math.min(600, audio.data.length / 2000)).catch(() => {});
              return r;
            },
          },
        },
        classifier: new ClaudeClassifier(claudeModels({ onUsage })),
        // Answers are worth the better model: it reads the books and the chat together.
        assistant: new ClaudeAssistant(claudeModels({ onUsage }).complex),
      };
    },
  };
}

/** Process what is due after the response has gone (webhook, saves). */
export function processSoon(ids?: string[]) {
  after(async () => {
    try {
      const deps = agentDeps();
      if (ids) await processDue(deps, { ids });
      // Then anything whose retry is due (a photo that failed a minute ago),
      // so a retry never waits for the daily sweep while the chat is active.
      await processDue(deps, { limit: 10 });
    } catch (e) {
      console.error("[whatsapp] processing failed", e);
    }
  });
}

/**
 * Platform admins (the people running Godown, across firms): phone numbers
 * in PLATFORM_ADMIN_PHONES, comma-separated. The app has no such role.
 */
export function isPlatformAdmin(user: Pick<SessionUser, "phone" | "role">, env: Record<string, string | undefined> = process.env) {
  if (user.role !== "owner") return false;
  const phones = (env.PLATFORM_ADMIN_PHONES ?? "")
    .split(",")
    .map((p) => normalizePhone(p.trim()))
    .filter(Boolean);
  return phones.includes(user.phone);
}

/**
 * A webhook POST from Meta (or the simulator, through the same steps):
 * signature first, then the body is stored before anything else, then 200.
 * Reading happens after the response.
 */
export async function receiveWebhook(raw: string, signature: string | null, opts: { inline?: boolean } = {}): Promise<Response> {
  const secret = appSecret();
  if (!secret) {
    console.error("[whatsapp] WHATSAPP_APP_SECRET is not set: webhook refused");
    return new Response("Not configured", { status: 503 });
  }
  // Not from Meta: refused and not stored (anyone can post to the URL).
  if (!verifySignature(raw, signature, secret)) return new Response("Bad signature", { status: 401 });
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    body = { unparsed: raw.slice(0, 100_000) };
  }
  const r = await ingestWebhook(db, body);
  // The simulator waits for the reading, so the next fixture message (a reply) finds its draft.
  if (r.newEventIds.length && opts.inline) await processDue(agentDeps(), { ids: r.newEventIds });
  // Every delivery (even a status or a duplicate) also picks up retries that are due.
  else processSoon(r.newEventIds.length ? r.newEventIds : undefined);
  return Response.json({ ok: true, events: r.events, duplicates: r.duplicates });
}

/** The WhatsApp draft an app save came from (by its entry id), if any. */
export async function draftOfSave(user: SessionUser, entryCaptureId: string | undefined) {
  const id = draftIdOf(entryCaptureId);
  return id ? draftFor(db, user.companyId, id) : null;
}

/** After the app saved a WhatsApp draft: mark it approved (or edited), and post the one confirmation. */
export async function afterAppSave(user: SessionUser, draft: DraftRow, body: SaveBody, entityId: string | null, stock?: StockLine[]) {
  if (await afterDraftSaved(db, draft, user, { body, entityId, via: "app", stock })) processSoon();
}

/**
 * A webhook POST from Periskope: the same steps as Meta's (signature, keep
 * the body, 200, read after), with its own key and its own message shape.
 */
export async function receivePeriskope(raw: string, signature: string | null, opts: { inline?: boolean } = {}): Promise<Response> {
  const secret = periskopeSecret();
  if (!secret) {
    console.error("[whatsapp] PERISKOPE_SIGNING_KEY is not set: webhook refused");
    return new Response("Not configured", { status: 503 });
  }
  if (!verifyPeriskope(raw, signature, secret)) return new Response("Bad signature", { status: 401 });
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    body = { unparsed: raw.slice(0, 100_000) };
  }
  // A private chat Godown won't read is stored without its words (see redactPrivateChat).
  const members = directTestOn() ? await memberPhones(body) : new Set<string>();
  body = redactPrivateChat(body, (phone) => members.has(phone)).body;
  const r = await ingestWebhook(db, body, (b) => parsePeriskope(b));
  if (r.newEventIds.length && opts.inline) await processDue(agentDeps(), { ids: r.newEventIds });
  else processSoon(r.newEventIds.length ? r.newEventIds : undefined);
  return Response.json({ ok: true, events: r.events, duplicates: r.duplicates });
}

/** Of the one-to-one sender in this delivery, whether they use Godown (their chat may then be the test chat). */
async function memberPhones(body: unknown): Promise<Set<string>> {
  const d = (body as { data?: { sender_phone?: string; author?: string; chat_id?: string } } | null)?.data;
  const phone = phoneOfChatId(d?.sender_phone ?? d?.author ?? d?.chat_id ?? "");
  if (!phone) return new Set();
  const [u] = await db.select({ phone: users.phone }).from(users).where(and(eq(users.phone, phone), eq(users.active, true))).limit(1);
  return new Set(u ? [u.phone] : []);
}
