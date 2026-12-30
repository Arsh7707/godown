/**
 * Splits a webhook body from Meta's Cloud API into the events Godown keeps:
 * group messages, delivery statuses, and the four group update fields.
 *
 * Group messages carry `group_id` on the message; `from` is the sender's
 * phone (Meta may leave it out, `from_user_id` is always there). Anything
 * else (1:1 chats, unknown fields) is still kept as an event, never dropped.
 */
import { createHash } from "node:crypto";
import { normalizePhone } from "@/lib/phone";

export type EventType = "message" | "status" | "group_lifecycle" | "group_participants" | "group_settings" | "group_status";

export interface ParsedEvent {
  type: EventType;
  dedupeKey: string;
  waGroupId: string | null;
  waMessageId: string | null;
  senderPhone: string | null;
  senderWaUserId: string | null;
  payload: Record<string, unknown>;
}

const GROUP_FIELDS: Record<string, EventType> = {
  group_lifecycle_update: "group_lifecycle",
  group_participants_update: "group_participants",
  group_settings_update: "group_settings",
  group_status_update: "group_status",
};

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => (v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : {});
const arr = (v: unknown): Obj[] => (Array.isArray(v) ? v.map(obj) : []);
const str = (v: unknown) => (typeof v === "string" && v ? v : null);
const hash = (v: unknown) => createHash("sha256").update(JSON.stringify(v)).digest("hex").slice(0, 32);
const phone = (v: unknown) => (str(v) ? normalizePhone(`+${String(v).replace(/^\+/, "")}`) : null);

export function parseWebhook(body: unknown): ParsedEvent[] {
  const out: ParsedEvent[] = [];
  for (const entry of arr(obj(body).entry)) {
    for (const change of arr(entry.changes)) {
      const field = str(change.field) ?? "";
      const value = obj(change.value);
      const metadata = obj(value.metadata);
      if (field === "messages") {
        const contacts = arr(value.contacts);
        for (const m of arr(value.messages)) {
          const id = str(m.id);
          const from = str(m.from);
          const contact = contacts.find((c) => (from && c.wa_id === from) || (m.from_user_id && c.user_id === m.from_user_id)) ?? null;
          out.push({
            type: "message",
            dedupeKey: id ? `msg:${id}` : `msg-noid:${hash(m)}`,
            waGroupId: str(m.group_id),
            waMessageId: id,
            senderPhone: phone(from),
            senderWaUserId: str(m.from_user_id),
            payload: { field, metadata, contact, message: m },
          });
        }
        for (const s of arr(value.statuses)) {
          const id = str(s.id);
          const who = str(s.recipient_participant_id) ?? str(s.recipient_participant_user_id) ?? str(s.recipient_id) ?? "";
          out.push({
            type: "status",
            dedupeKey: `status:${id}:${str(s.status)}:${who}:${str(s.timestamp)}`,
            waGroupId: s.recipient_type === "group" ? str(s.recipient_id) : null,
            waMessageId: id,
            senderPhone: null,
            senderWaUserId: null,
            payload: { field, metadata, status: s },
          });
        }
        continue;
      }
      const type = GROUP_FIELDS[field];
      if (type) {
        for (const g of arr(value.groups)) {
          out.push({
            type,
            dedupeKey: `${field}:${str(g.group_id)}:${str(g.type)}:${str(g.request_id) ?? str(g.timestamp)}:${hash(g)}`,
            waGroupId: str(g.group_id),
            waMessageId: null,
            senderPhone: null,
            senderWaUserId: null,
            payload: { field, metadata, group: g },
          });
        }
      }
    }
  }
  return out;
}

/** What a group message says, in the shapes Godown reads. */
export interface GroupMessage {
  id: string;
  kind: "text" | "image" | "audio" | "other";
  text: string | null;
  mediaId: string | null;
  mimeType: string | null;
  /** The message this one replies to (quotes). */
  replyTo: string | null;
  /** The agent was tagged as a real @mention (Periskope says so; Meta only has the text). */
  mentioned: boolean;
}

export function readMessage(payload: Obj): GroupMessage {
  const m = obj(payload.message);
  const type = str(m.type);
  const media = type === "image" ? obj(m.image) : type === "audio" ? obj(m.audio) : type === "document" ? obj(m.document) : {};
  return {
    id: str(m.id) ?? "",
    kind: type === "text" ? "text" : type === "image" ? "image" : type === "audio" ? "audio" : "other",
    text: type === "text" ? str(obj(m.text).body) : str(media.caption),
    mediaId: str(media.id),
    mimeType: str(media.mime_type),
    replyTo: str(obj(m.context).id) ?? str(obj(m.context).message_id),
    mentioned: payload.mentioned === true,
  };
}
