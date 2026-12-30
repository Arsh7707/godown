import { isIP } from "node:net";
import { lt, lte, sql } from "drizzle-orm";
import { otpLimits } from "@/db/schema";
import type { Db } from "@/db/types";
import { normalizePhone } from "@/lib/phone";
import { hmac } from "./crypto";

// Count all calls, including bad access codes. Successful sends also have an hourly cap.
export const OTP_LIMITS = {
  request: { ip: 30, phone: 5 },
  verify: { ip: 60, phone: 15 },
};
const WINDOW_MS = 10 * 60_000;

export async function allowOtp(db: Db, route: keyof typeof OTP_LIMITS, headers: Headers, input: string, now = new Date()) {
  // The ingress must overwrite X-Forwarded-For or append the peer address.
  const peer = headers.get("x-forwarded-for")?.split(",").at(-1)?.trim();
  const ip = peer && isIP(peer) ? peer : "unknown";
  const phone = normalizePhone(input);
  await db.delete(otpLimits).where(lte(otpLimits.expiresAt, now));

  async function take(dimension: "ip" | "phone", value: string) {
    const key = hmac(`otp:${route}:${dimension}:${value}`);
    const [row] = await db.insert(otpLimits)
      .values({ key, hits: 1, expiresAt: new Date(now.getTime() + WINDOW_MS) })
      .onConflictDoUpdate({
        target: otpLimits.key,
        set: { hits: sql`${otpLimits.hits} + 1` },
        setWhere: lt(otpLimits.hits, OTP_LIMITS[route][dimension]),
      })
      .returning({ hits: otpLimits.hits });
    return !!row;
  }

  return (await take("ip", ip)) && (!phone || take("phone", phone));
}
