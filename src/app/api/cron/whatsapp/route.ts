import { processDue } from "@/whatsapp/process";
import { agentDeps } from "@/whatsapp/runtime";

export const maxDuration = 60;

/**
 * Daily sweep (see vercel.json): messages whose retry is due, sends that
 * failed, drafts to expire. Messages are mostly handled the moment they
 * arrive; this catches anything left. Vercel sends CRON_SECRET as a bearer token.
 */
export async function GET(req: Request) {
  const secret = process.env.CRON_SECRET;
  if (!secret || req.headers.get("authorization") !== `Bearer ${secret}`) return new Response("Unauthorized", { status: 401 });
  const r = await processDue(agentDeps(), { limit: 200 });
  return Response.json({ ok: true, ...r });
}
