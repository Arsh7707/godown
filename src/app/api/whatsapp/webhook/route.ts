import { receiveWebhook } from "@/whatsapp/runtime";

// Reading a photo or voice note runs after the response, within this budget.
export const maxDuration = 60;

/** Meta's subscription check: echo hub.challenge when the verify token matches. */
export async function GET(req: Request) {
  const u = new URL(req.url);
  const token = process.env.WHATSAPP_VERIFY_TOKEN;
  if (token && u.searchParams.get("hub.mode") === "subscribe" && u.searchParams.get("hub.verify_token") === token) {
    return new Response(u.searchParams.get("hub.challenge") ?? "", { status: 200, headers: { "content-type": "text/plain" } });
  }
  return new Response("Forbidden", { status: 403 });
}

/** Messages, delivery statuses and group changes from Meta. */
export async function POST(req: Request) {
  return receiveWebhook(await req.text(), req.headers.get("x-hub-signature-256"));
}
