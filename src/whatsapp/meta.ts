/**
 * Everything Godown asks of Meta, behind one interface:
 *
 * - LiveMeta: the Cloud API + Groups API (WHATSAPP_MODE=live).
 * - SimulatorMeta: no Meta at all (the default). Media comes from
 *   fixtures/whatsapp/media/, sent messages get made-up ids, groups are
 *   created on the spot. The rest of the pipeline cannot tell the difference.
 */
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { PeriskopeApi } from "./periskope";

export interface MetaApi {
  readonly mode: "live" | "simulator";
  /** A photo or voice note sent to a group. */
  downloadMedia(mediaId: string): Promise<{ data: Buffer; mimeType: string }>;
  /** Text to a group, optionally quoting one of its messages. Returns Meta's message id. */
  sendGroupText(waGroupId: string, text: string, replyTo?: string | null): Promise<{ messageId: string }>;
  /** Text to one phone (WHATSAPP_DIRECT_TEST only: Meta's test number can't use groups). */
  sendDirectText(phone: string, text: string, replyTo?: string | null): Promise<{ messageId: string }>;
  /** Live: the group id arrives later in a group_lifecycle_update webhook (matched on requestId). */
  createGroup(subject: string, description?: string): Promise<{ requestId: string | null; waGroupId: string | null; inviteLink: string | null }>;
  inviteLink(waGroupId: string): Promise<string>;
  /** A chat's messages since a time, newest first, in the provider's own shape (Periskope only; Meta can't). */
  recentMessages?(waGroupId: string, since: Date, limit: number): Promise<unknown[]>;
}

export class MetaError extends Error {
  constructor(
    message: string,
    /** Meta's error code, when it gave one. */
    public code: number | null,
    /** Worth trying again later (network, rate limits, Meta busy). */
    public retryable: boolean,
  ) {
    super(message);
  }
}

const RETRYABLE = new Set([1, 2, 4, 17, 80007, 130429, 131000, 131016, 131048, 131056]);

export interface LiveConfig {
  token: string;
  phoneNumberId: string;
  apiVersion: string;
  fetch?: typeof fetch;
}

export class LiveMeta implements MetaApi {
  readonly mode = "live" as const;
  constructor(private cfg: LiveConfig) {}

  private async call(url: string, init: RequestInit = {}): Promise<Response> {
    const f = this.cfg.fetch ?? fetch;
    let res: Response;
    try {
      res = await f(url, { ...init, headers: { authorization: `Bearer ${this.cfg.token}`, ...(init.body ? { "content-type": "application/json" } : {}), ...init.headers }, signal: AbortSignal.timeout(20_000) });
    } catch (e) {
      throw new MetaError(`network: ${(e as Error).message}`, null, true);
    }
    if (res.ok) return res;
    const body = (await res.json().catch(() => null)) as { error?: { code?: number; message?: string } } | null;
    const code = typeof body?.error?.code === "number" ? body.error.code : null;
    throw new MetaError(`HTTP ${res.status} ${code ?? ""} ${body?.error?.message ?? ""}`.trim(), code, res.status >= 500 || res.status === 429 || (code !== null && RETRYABLE.has(code)));
  }
  private graph(p: string) {
    return `https://graph.facebook.com/${this.cfg.apiVersion}/${p}`;
  }

  async downloadMedia(mediaId: string) {
    const info = (await (await this.call(this.graph(encodeURIComponent(mediaId)))).json()) as { url?: string; mime_type?: string };
    if (!info.url) throw new MetaError("media has no url", null, true);
    // The URL is short-lived and needs the same token.
    const file = await this.call(info.url);
    return { data: Buffer.from(await file.arrayBuffer()), mimeType: (info.mime_type ?? file.headers.get("content-type") ?? "application/octet-stream").split(";")[0] };
  }

  sendGroupText(waGroupId: string, text: string, replyTo?: string | null) {
    return this.sendText("group", waGroupId, text, replyTo);
  }

  sendDirectText(phone: string, text: string, replyTo?: string | null) {
    return this.sendText("individual", phone.replace(/^\+/, ""), text, replyTo);
  }

  private async sendText(recipientType: "group" | "individual", to: string, text: string, replyTo?: string | null) {
    const res = await this.call(this.graph(`${this.cfg.phoneNumberId}/messages`), {
      method: "POST",
      body: JSON.stringify({
        messaging_product: "whatsapp",
        recipient_type: recipientType,
        to,
        type: "text",
        text: { body: text, preview_url: false },
        ...(replyTo ? { context: { message_id: replyTo } } : {}),
      }),
    });
    const body = (await res.json()) as { messages?: { id?: string }[] };
    const id = body.messages?.[0]?.id;
    if (!id) throw new MetaError("send returned no message id", null, false);
    return { messageId: id };
  }

  async createGroup(subject: string, description?: string) {
    const res = await this.call(this.graph(`${this.cfg.phoneNumberId}/groups`), {
      method: "POST",
      body: JSON.stringify({ messaging_product: "whatsapp", subject: subject.slice(0, 128), description: description?.slice(0, 2048), join_approval_mode: "auto_approve" }),
    });
    const body = (await res.json().catch(() => ({}))) as { request_id?: string; id?: string };
    return { requestId: body.request_id ?? null, waGroupId: body.id ?? null, inviteLink: null };
  }

  async inviteLink(waGroupId: string) {
    const body = (await (await this.call(this.graph(`${encodeURIComponent(waGroupId)}/invite_link`))).json()) as { invite_link?: string };
    if (!body.invite_link) throw new MetaError("no invite link", null, true);
    return body.invite_link;
  }
}

export const FIXTURE_DIR = path.resolve("fixtures/whatsapp");

const MIME: Record<string, string> = { ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".webp": "image/webp", ".ogg": "audio/ogg", ".opus": "audio/ogg", ".mp3": "audio/mpeg", ".m4a": "audio/mp4", ".wav": "audio/wav" };

export class SimulatorMeta implements MetaApi {
  readonly mode = "simulator" as const;
  constructor(private mediaDir = path.join(FIXTURE_DIR, "media")) {}

  async downloadMedia(mediaId: string) {
    // The fixture's media id is its file name; nothing outside the folder.
    if (!/^[\w.-]+$/.test(mediaId)) throw new MetaError(`no such fixture media: ${mediaId}`, null, false);
    const data = await readFile(path.join(this.mediaDir, mediaId)).catch(() => {
      throw new MetaError(`no such fixture media: ${mediaId}`, null, false);
    });
    return { data, mimeType: MIME[path.extname(mediaId).toLowerCase()] ?? "application/octet-stream" };
  }
  async sendGroupText(_waGroupId: string, _text: string, _replyTo?: string | null) {
    return { messageId: `wamid.sim-${randomUUID()}` };
  }
  async sendDirectText(_phone: string, _text: string, _replyTo?: string | null) {
    return { messageId: `wamid.sim-${randomUUID()}` };
  }
  async createGroup(_subject: string, _description?: string) {
    const id = `sim-group-${randomUUID().slice(0, 8)}`;
    return { requestId: null, waGroupId: id, inviteLink: `https://chat.whatsapp.com/sim-${id}` };
  }
  async inviteLink(waGroupId: string) {
    return `https://chat.whatsapp.com/sim-${waGroupId}`;
  }
}

export type WhatsAppMode = "live" | "simulator";

/** WHATSAPP_MODE=live needs the token and number id; anything else is the simulator. */
export function whatsappMode(env: Record<string, string | undefined> = process.env): WhatsAppMode {
  return env.WHATSAPP_MODE === "live" ? "live" : "simulator";
}

/**
 * WHATSAPP_DIRECT_TEST=1: a message sent one-to-one to the business number, by
 * a phone that is a member of a firm, is handled as if posted in that firm's
 * group, and the agent answers one-to-one. For Meta's free test number, which
 * can't use groups. Off unless set.
 */
export function directTestOn(env: Record<string, string | undefined> = process.env) {
  return env.WHATSAPP_DIRECT_TEST === "1" || env.WHATSAPP_DIRECT_TEST === "true";
}

/** The chat a one-to-one test conversation is kept as: stored like a group, one per phone. */
export const DIRECT_PREFIX = "direct:";
export const directChatId = (phone: string) => `${DIRECT_PREFIX}${phone}`;
export const directPhone = (waGroupId: string | null | undefined) => (waGroupId?.startsWith(DIRECT_PREFIX) ? waGroupId.slice(DIRECT_PREFIX.length) : null);

/** Which service carries the agent's messages when live: Meta's Cloud API (default) or Periskope. */
export function whatsappProvider(env: Record<string, string | undefined> = process.env): "meta" | "periskope" {
  return env.WHATSAPP_PROVIDER?.trim().toLowerCase() === "periskope" ? "periskope" : "meta";
}

export function metaApi(env: Record<string, string | undefined> = process.env): MetaApi {
  if (whatsappMode(env) === "simulator") return new SimulatorMeta();
  if (whatsappProvider(env) === "periskope") {
    const apiKey = env.PERISKOPE_API_KEY?.trim();
    const phone = env.PERISKOPE_PHONE?.trim();
    if (!apiKey || !phone) throw new Error("WHATSAPP_PROVIDER=periskope needs PERISKOPE_API_KEY and PERISKOPE_PHONE");
    return new PeriskopeApi({ apiKey, phone });
  }
  // The agent's own number, if set (e.g. Meta's test number), so login codes keep their own.
  const token = (env.WHATSAPP_AGENT_ACCESS_TOKEN || env.WHATSAPP_ACCESS_TOKEN)?.trim();
  const phoneNumberId = (env.WHATSAPP_AGENT_PHONE_NUMBER_ID || env.WHATSAPP_PHONE_NUMBER_ID)?.trim();
  if (!token || !phoneNumberId) throw new Error("WHATSAPP_MODE=live needs WHATSAPP_ACCESS_TOKEN and WHATSAPP_PHONE_NUMBER_ID (or the WHATSAPP_AGENT_ ones)");
  return new LiveMeta({ token, phoneNumberId, apiVersion: env.WHATSAPP_API_VERSION?.trim() || "v26.0" });
}

/**
 * The secret webhooks are signed with. Live: Meta's app secret (required).
 * Simulator: WHATSAPP_APP_SECRET if set, else a fixed test secret, so the
 * simulator signs exactly like Meta and a bad signature is still refused.
 */
export function appSecret(env: Record<string, string | undefined> = process.env): string | null {
  const s = env.WHATSAPP_APP_SECRET?.trim();
  if (s) return s;
  return whatsappMode(env) === "simulator" ? "godown-whatsapp-simulator" : null;
}

/** Periskope's webhook signing key. Simulator: a fixed test key unless set, like appSecret. */
export function periskopeSecret(env: Record<string, string | undefined> = process.env): string | null {
  const s = env.PERISKOPE_SIGNING_KEY?.trim();
  if (s) return s;
  return whatsappMode(env) === "simulator" ? "godown-periskope-simulator" : null;
}
