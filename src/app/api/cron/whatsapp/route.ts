import { processDue } from "@/whatsapp/process";
import { agentDeps } from "@/whatsapp/runtime";
import { agentHealth } from "@/whatsapp/admin";
import { db } from "@/db/client";

export const maxDuration = 60;

/**
 * Sweep (daily from vercel.json, every 10 minutes from GitHub Actions):
 * messages whose retry is due, sends that failed, drafts to expire, and
 * whether replies still go out. Messages are mostly handled the moment they
 * arrive; this catches anything left. Vercel sends CRON_SECRET as a bearer token.
 */
export async function GET(req: Request) {
  const secret = process.env.CRON_SECRET;
  if (!secret || req.headers.get("authorization") !== `Bearer ${secret}`) return new Response("Unauthorized", { status: 401 });
  const r = await processDue(agentDeps(), { limit: 200 });
  // Whether replies still go out: the scheduled check opens an issue when not.
  const health = await agentHealth(db);
  return Response.json({ ok: true, ...r, health });
}
