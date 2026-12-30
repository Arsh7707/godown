import { db } from "@/db/client";
import { storage } from "@/storage";
import { cleanMedia } from "@/storage/retention";

export const maxDuration = 60;

export async function GET(req: Request) {
  const secret = process.env.CRON_SECRET;
  if (!secret || req.headers.get("authorization") !== `Bearer ${secret}`) return new Response("Unauthorized", { status: 401 });
  const result = await cleanMedia(db, storage(), {
    enabled: process.env.MEDIA_RETENTION_ENABLED === "true",
    days: Number(process.env.MEDIA_RETENTION_DAYS ?? 90),
  });
  return Response.json(result, { status: result.failed ? 500 : 200 });
}
