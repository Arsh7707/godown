/**
 * Builds webhook bodies shaped like Meta's Cloud API sends them (see
 * https://developers.facebook.com/documentation/business-messaging/whatsapp/groups/webhooks),
 * so the simulator goes through the same webhook route, signature check and
 * pipeline as real traffic.
 */
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { FIXTURE_DIR } from "./meta";

export const SIM_PHONE_NUMBER_ID = "100000000000001";
export const SIM_DISPLAY_NUMBER = "15550000000";

export interface SimMessage {
  /** Group the message is posted in; empty = sent one-to-one to the business number. */
  group: string;
  /** Sender's phone, E.164 ("+919800000001"). */
  from: string;
  name?: string;
  text?: string;
  /** A file in fixtures/whatsapp/media. */
  image?: string;
  audio?: string;
  caption?: string;
  /** Quote (reply to) this message id. */
  replyTo?: string;
  /** Fixed message id (to send the same message twice). */
  id?: string;
}

const ts = () => String(Math.floor(Date.now() / 1000));
const wrap = (field: string, value: Record<string, unknown>) => ({
  object: "whatsapp_business_account",
  entry: [{ id: "sim-waba", changes: [{ field, value: { messaging_product: "whatsapp", metadata: { display_phone_number: SIM_DISPLAY_NUMBER, phone_number_id: SIM_PHONE_NUMBER_ID }, ...value } }] }],
});

export function messageBody(m: SimMessage) {
  const id = m.id ?? `wamid.sim-${randomUUID()}`;
  const from = m.from.replace(/^\+/, "");
  const base: Record<string, unknown> = { from, from_user_id: `sim-user-${from}`, ...(m.group ? { group_id: m.group } : {}), id, timestamp: ts() };
  if (m.replyTo) base.context = { id: m.replyTo };
  const media = (f: string) => ({ id: f, mime_type: f.endsWith(".ogg") ? "audio/ogg; codecs=opus" : f.endsWith(".png") ? "image/png" : "image/jpeg", sha256: "sim", ...(m.caption ? { caption: m.caption } : {}) });
  const message = m.image ? { ...base, type: "image", image: media(m.image) } : m.audio ? { ...base, type: "audio", audio: { ...media(m.audio), voice: true } } : { ...base, type: "text", text: { body: m.text ?? "" } };
  return { id, body: wrap("messages", { contacts: [{ profile: { name: m.name ?? from }, wa_id: from, user_id: `sim-user-${from}` }], messages: [message] }) };
}

export function statusBody(waMessageId: string, group: string, status: "sent" | "delivered" | "read" | "failed", participant?: string) {
  return wrap("messages", {
    statuses: [{ id: waMessageId, status, timestamp: ts(), recipient_id: group, recipient_type: "group", ...(participant ? { recipient_participant_id: participant.replace(/^\+/, "") } : {}) }],
  });
}

export function groupBody(field: "group_lifecycle_update" | "group_participants_update" | "group_settings_update" | "group_status_update", group: string, change: Record<string, unknown>) {
  return wrap(field, { groups: [{ timestamp: ts(), group_id: group, ...change }] });
}

/** A fixture: one message, or a list sent in order (later ones can quote earlier ones by "$0", "$1"…). */
export interface Fixture {
  name: string;
  title: string;
  /** What should happen, for people reading the simulator page. */
  expect: string;
  messages: (Omit<SimMessage, "group"> & { group?: string; from: string })[];
  /** Send with a wrong signature (should be refused). */
  badSignature?: boolean;
}

export function loadFixtures(dir = FIXTURE_DIR): Fixture[] {
  // Not deployed with the app: the simulator just has no fixture buttons.
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .sort()
    .map((f) => ({ name: f.replace(/\.json$/, ""), ...(JSON.parse(readFileSync(path.join(dir, f), "utf8")) as Omit<Fixture, "name">) }));
}

/** Phone placeholders in fixtures ("{owner}") → the firm's real numbers. */
export function fillPhones(from: string, phones: Record<string, string>) {
  return from.replace(/^\{(\w+)\}$/, (_, k: string) => phones[k] ?? from);
}

/** A message as Periskope's webhook sends it (message.created), for the Periskope route and its tests. */
export interface PeriskopeSimMessage extends Partial<SimMessage> {
  /** Group chat id ("…@g.us"); empty = a one-to-one chat with the bot. */
  group?: string;
  from: string;
  /** Tag these numbers as real @mentions. */
  mentions?: string[];
  /** The bot's own message coming back. */
  fromMe?: boolean;
  /** Periskope's provisional id (what a "queued" send returned). */
  uniqueId?: string;
  /** A member without a phone (WhatsApp's hidden ids). */
  hiddenSender?: boolean;
}

export function periskopeBody(m: PeriskopeSimMessage) {
  const from = m.from.replace(/\D/g, "");
  const chatId = m.group || `${from}@c.us`;
  // Written like WhatsApp Web: <fromMe>_<chat>_<core>, plus _<sender> in a group.
  const core = randomUUID().replace(/-/g, "").slice(0, 20).toUpperCase();
  const id = m.id ?? `${m.fromMe ? "true" : "false"}_${chatId}_${core}${m.group ? `_${from}@c.us` : ""}`;
  const file = m.image ?? m.audio;
  const data: Record<string, unknown> = {
    message_id: id,
    unique_id: m.uniqueId ?? (m.id ? randomUUID() : core),
    chat_id: chatId,
    from_me: !!m.fromMe,
    ...(m.hiddenSender ? { author: `${from}@lid` } : { sender_phone: `${from}@c.us`, author: `${from}@c.us` }),
    body: m.text ?? m.caption ?? "",
    message_type: m.image ? "image" : m.audio ? "ptt" : "chat",
    has_media: !!file,
    ...(file ? { media: { path: file, mimetype: m.audio ? "audio/ogg; codecs=opus" : "image/jpeg", size: 1000 } } : {}),
    ...(m.replyTo ? { quoted_message_id: m.replyTo } : {}),
    ...(m.mentions?.length ? { mentioned_ids: m.mentions.map((p) => `${p.replace(/\D/g, "")}@c.us`) } : {}),
    timestamp: new Date().toISOString(),
  };
  return { id, body: { event_type: "message.created", org_id: "sim-org", timestamp: new Date().toISOString(), data } };
}
