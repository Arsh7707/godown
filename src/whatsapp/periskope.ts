/**
 * Periskope: a WhatsApp number linked as a device, so the agent can sit in a
 * firm's existing group (Meta's official route can't join one).
 *
 * Godown asks two things of it, behind the same MetaApi interface:
 * - in: its webhook (message.created, message.ack.updated), signed with the
 *   workspace signing key, turned into the same events Meta's webhook gives,
 *   so the rest of the agent can't tell the difference;
 * - out: sending a reply (quoting a message) and downloading a photo or voice
 *   note from the link Periskope gives.
 *
 * Its own AI features are not used: Godown reads and answers itself.
 * Docs: https://docs.periskope.app/api-reference/introduction
 */
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { normalizePhone } from "@/lib/phone";
import { MetaError, type MetaApi } from "./meta";
import type { ParsedEvent } from "./webhook";

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => (v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : {});
const str = (v: unknown) => (typeof v === "string" && v ? v : typeof v === "number" ? String(v) : null);
const hash = (v: unknown) => createHash("sha256").update(JSON.stringify(v)).digest("hex").slice(0, 32);

// ---------------------------------------------------------------- signature

const hmac = (body: string, secret: string) => createHmac("sha256", secret).update(body, "utf8").digest();

function same(a: Buffer, b: Buffer) {
  return a.length === b.length && timingSafeEqual(a, b);
}

/** What x-periskope-signature should be for this body (hex), as the simulator signs. */
export function signPeriskope(body: string, secret: string): string {
  return hmac(body, secret).toString("hex");
}

/**
 * x-periskope-signature: HMAC-SHA256 of the body with the signing key. The
 * docs don't pin the encoding, so hex or base64 (optionally "sha256=…") are
 * accepted; their sample signs JSON.stringify of the parsed body, so that is
 * tried too when the raw body doesn't match.
 */
export function verifyPeriskope(raw: string, header: string | null | undefined, secret: string): boolean {
  if (!secret || !header) return false;
  const sig = header.trim().replace(/^sha256=/i, "");
  const got = /^[0-9a-f]{64}$/i.test(sig) ? Buffer.from(sig, "hex") : /^[A-Za-z0-9+/]{43}=?$/.test(sig) ? Buffer.from(sig, "base64") : null;
  if (!got || got.length !== 32) return false;
  if (same(hmac(raw, secret), got)) return true;
  try {
    const restrung = JSON.stringify(JSON.parse(raw));
    return restrung !== raw && same(hmac(restrung, secret), got);
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------- in

/** "919800000002@c.us" → "+919800000002". A hidden id ("…@lid") is not a phone. */
export function phoneOfChatId(id: unknown): string | null {
  const s = str(id);
  if (!s || !/@c\.us$|@s\.whatsapp\.net$/.test(s)) return /^\+?\d{8,15}$/.test(s ?? "") ? normalizePhone(`+${s!.replace(/^\+/, "")}`) : null;
  return normalizePhone(`+${s.split("@")[0].replace(/\D/g, "")}`);
}

const isGroup = (chatId: string | null) => !!chatId && chatId.endsWith("@g.us");

const KIND: Record<string, "text" | "image" | "audio"> = { chat: "text", text: "text", image: "image", ptt: "audio", audio: "audio" };

/**
 * One Periskope event → Godown's events, in the shape Meta's webhook gives
 * (so readMessage, the drafts and the replies work unchanged). Anything else
 * (reactions, phone status…) gives no event; its body is still kept.
 */
export function parsePeriskope(body: unknown, agentPhone = process.env.WHATSAPP_AGENT_PHONE): ParsedEvent[] {
  const b = obj(body);
  const type = str(b.event_type) ?? str(b.event) ?? "";
  const d = obj(b.data);
  if (type === "message.created") return [messageEvent(d, agentPhone)];
  if (type === "reaction.created" || type === "reaction.updated") {
    const r = reactionEvent(d, agentPhone);
    return r ? [r] : [];
  }
  if (type === "message.ack.updated") {
    const id = str(d.message_id);
    const ack = Number(d.ack);
    const status = ack >= 3 ? "read" : ack === 2 ? "delivered" : ack === 1 ? "sent" : ack < 0 ? "failed" : null;
    if (!id || !status) return [];
    return [{ type: "status", dedupeKey: `status:${id}:${status}:${hash(d)}`, waGroupId: isGroup(str(d.chat_id)) ? str(d.chat_id) : null, waMessageId: id, senderPhone: null, senderWaUserId: null, payload: { provider: "periskope", status: { id, status } } }];
  }
  return [];
}

function messageEvent(d: Obj, agentPhone: string | undefined): ParsedEvent {
  const id = str(d.message_id) ?? str(obj(d.id)._serialized) ?? str(d.id);
  const chatId = str(d.chat_id);
  const fromMe = d.from_me === true;
  const senderPhone = fromMe ? null : (phoneOfChatId(d.sender_phone) ?? phoneOfChatId(d.author) ?? (isGroup(chatId) ? null : phoneOfChatId(d.from) ?? phoneOfChatId(chatId)));
  const kind = KIND[str(d.message_type) ?? str(d.type) ?? ""] ?? "other";
  const media = obj(d.media);
  const mediaUrl = str(media.path) ?? str(media.url);
  const mime = str(media.mimetype) ?? str(media.mime_type);
  const text = str(d.body);
  const agentDigits = (agentPhone ?? "").replace(/\D/g, "");
  const mentioned = Array.isArray(d.mentioned_ids) && agentDigits.length >= 8 && d.mentioned_ids.some((m) => String(m).replace(/\D/g, "") === agentDigits);
  // Meta's message shape, so readMessage and everything after it read it the same way.
  const message: Obj = {
    id,
    from: senderPhone?.replace(/^\+/, ""),
    ...(isGroup(chatId) ? { group_id: chatId } : {}),
    timestamp: str(d.timestamp),
    ...(str(d.quoted_message_id) ? { context: { id: str(d.quoted_message_id) } } : {}),
    ...(kind === "text"
      ? { type: "text", text: { body: text ?? "" } }
      : kind === "image"
        ? { type: "image", image: { id: mediaUrl, mime_type: mime, caption: text } }
        : kind === "audio"
          ? { type: "audio", audio: { id: mediaUrl, mime_type: mime } }
          : { type: str(d.message_type) ?? "unknown" }),
  };
  return {
    type: "message",
    dedupeKey: id ? `msg:${id}` : `msg-noid:${hash(d)}`,
    waGroupId: isGroup(chatId) ? chatId : null,
    waMessageId: id,
    senderPhone,
    senderWaUserId: str(d.author) ?? str(d.sender_phone),
    payload: { provider: "periskope", fromMe, uniqueId: str(d.unique_id), mentioned, message, raw: d },
  };
}

/** Reactions that mean "ok" and "no". Any other emoji is not a decision, and is dropped. */
const REACT_OK = new Set(["👍", "👍🏻", "👍🏼", "👍🏽", "👍🏾", "👍🏿", "✅", "👌", "👌🏻", "👌🏼", "👌🏽", "👌🏾", "👌🏿", "✔️", "☑️"]);
const REACT_NO = new Set(["👎", "👎🏻", "👎🏼", "👎🏽", "👎🏾", "👎🏿", "❌"]);

/**
 * A 👍 on a message is a reply "ok" to it; a 👎 a reply "nahi". So reacting
 * to the read-back approves it through the same path as typing "ok", with
 * the same rules (an owner or supervisor, in that firm's group).
 */
function reactionEvent(d: Obj, agentPhone: string | undefined): ParsedEvent | null {
  const emoji = (str(d.reaction) ?? "").trim();
  const said = REACT_OK.has(emoji) ? "ok" : REACT_NO.has(emoji) ? "nahi" : null;
  const on = str(d.message_id) ?? str(obj(d.msg_id)._serialized);
  const id = str(d.reaction_id) ?? str(obj(d.id)._serialized);
  if (!said || !on || !id) return null;
  const sender = str(d.sender_id);
  const fromMe = obj(d.id).fromMe === true || (!!sender && sender === str(d.org_phone));
  return messageEvent({ message_id: `${id}:${emoji}`, chat_id: d.chat_id, from_me: fromMe, sender_phone: sender, message_type: "chat", body: said, quoted_message_id: on, timestamp: d.timestamp, reaction: emoji }, agentPhone);
}

// ---------------------------------------------------------------- out

export interface PeriskopeConfig {
  apiKey: string;
  /** The bot's number as Periskope knows it (x-phone), e.g. "919800000000". */
  phone: string;
  baseUrl?: string;
  fetch?: typeof fetch;
}

export class PeriskopeApi implements MetaApi {
  readonly mode = "live" as const;
  constructor(private cfg: PeriskopeConfig) {}

  private async call(path: string, body: unknown): Promise<Obj> {
    const f = this.cfg.fetch ?? fetch;
    let res: Response;
    try {
      res = await f(`${this.cfg.baseUrl ?? "https://api.periskope.app"}${path}`, {
        method: "POST",
        headers: { authorization: `Bearer ${this.cfg.apiKey}`, "x-phone": this.cfg.phone.replace(/\D/g, ""), "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(25_000),
      });
    } catch (e) {
      throw new MetaError(`network: ${(e as Error).message}`, null, true);
    }
    const json = obj(await res.json().catch(() => ({})));
    if (!res.ok) throw new MetaError(`Periskope HTTP ${res.status} ${str(json.message) ?? str(json.error) ?? ""}`.trim(), res.status, res.status >= 500 || res.status === 429);
    return json;
  }

  async recentMessages(chatId: string, since: Date, limit: number): Promise<unknown[]> {
    const f = this.cfg.fetch ?? fetch;
    const q = new URLSearchParams({ limit: String(Math.min(Math.max(limit, 1), 2000)), start_time: since.toISOString() });
    let res: Response;
    try {
      res = await f(`${this.cfg.baseUrl ?? "https://api.periskope.app"}/v1/chats/${encodeURIComponent(chatId)}/messages?${q}`, {
        headers: { authorization: `Bearer ${this.cfg.apiKey}`, "x-phone": this.cfg.phone.replace(/\D/g, "") },
        signal: AbortSignal.timeout(20_000),
      });
    } catch (e) {
      throw new MetaError(`network: ${(e as Error).message}`, null, true);
    }
    const json = obj(await res.json().catch(() => ({})));
    if (!res.ok) throw new MetaError(`Periskope HTTP ${res.status} ${str(json.message) ?? ""}`.trim(), res.status, res.status >= 500 || res.status === 429);
    const list = json.messages ?? obj(json.data).messages ?? json.data;
    return Array.isArray(list) ? list : [];
  }

  async downloadMedia(url: string) {
    if (!/^https:\/\//.test(url)) throw new MetaError("media has no link", null, false);
    const f = this.cfg.fetch ?? fetch;
    let res: Response;
    try {
      res = await f(url, { signal: AbortSignal.timeout(20_000) });
    } catch (e) {
      throw new MetaError(`network: ${(e as Error).message}`, null, true);
    }
    // Links can expire (media privacy): the read is tried again, then lands in the Inbox.
    if (!res.ok) throw new MetaError(`media HTTP ${res.status}`, res.status, res.status >= 500 || res.status === 429);
    return { data: Buffer.from(await res.arrayBuffer()), mimeType: (res.headers.get("content-type") ?? "application/octet-stream").split(";")[0] };
  }

  sendGroupText(chatId: string, text: string, replyTo?: string | null) {
    return this.send(chatId, text, replyTo);
  }

  sendDirectText(phone: string, text: string, replyTo?: string | null) {
    return this.send(`${phone.replace(/\D/g, "")}@c.us`, text, replyTo);
  }

  /**
   * Sent and waited for, so the id people's replies will quote is known. If
   * WhatsApp is slow, Periskope answers "queued" with only its own id; the
   * bot's own copy of the message then comes back through the webhook, and
   * the real id is filled in from it.
   */
  private async send(chatId: string, text: string, replyTo?: string | null) {
    const r = await this.call("/v1/message/send-sync", { chat_id: chatId, message: text, ...(replyTo ? { reply_to: replyTo } : {}) });
    const data = obj(r.data);
    const id = str(obj(r.message).message_id) ?? str(r.message_id) ?? str(obj(data.message).message_id) ?? str(data.message_id) ?? str(r.unique_id) ?? str(data.unique_id);
    if (!id) throw new MetaError("send returned no message id", null, false);
    return { messageId: id };
  }

  async createGroup(): Promise<never> {
    throw new MetaError("with Periskope, add the bot's number to the firm's own group from a phone", null, false);
  }

  async inviteLink(): Promise<never> {
    throw new MetaError("with Periskope, the group's own admins share its link", null, false);
  }
}

/**
 * A one-to-one chat with the bot that Godown won't handle: only who, when
 * and what kind are kept (of every message event: a delivery update carries
 * the whole message too), never the words, the media or the contact's name.
 * Periskope sends every chat the bot's number is in, including people who
 * never agreed to Godown. Groups are kept whole (a group not linked yet must
 * be linkable, and its messages read once it is).
 */
export function redactPrivateChat(body: unknown, keep: (phone: string) => boolean): { body: unknown; redacted: boolean } {
  const b = obj(body);
  const type = str(b.event_type) ?? str(b.event) ?? "";
  if (!type.startsWith("message.")) return { body, redacted: false };
  const d = obj(b.data);
  const chat = str(d.chat_id) ?? "";
  if (chat.endsWith("@g.us") || d.from_me === true) return { body, redacted: false };
  const phone = phoneOfChatId(str(d.sender_phone) ?? str(d.author) ?? chat);
  if (phone && keep(phone)) return { body, redacted: false };
  const kept: Record<string, unknown> = { redacted: true };
  for (const k of ["message_id", "unique_id", "chat_id", "from_me", "sender_phone", "author", "message_type", "timestamp", "ack"]) if (k in d) kept[k] = d[k];
  return { body: { event_type: type, org_id: b.org_id, timestamp: b.timestamp, data: kept }, redacted: true };
}
