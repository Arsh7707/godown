import { createHash, createHmac, randomBytes, randomInt, timingSafeEqual } from "node:crypto";

function secret(): string {
  const s = process.env.SESSION_SECRET;
  if (!s || s.length < 32) throw new Error("SESSION_SECRET must be set (32+ characters)");
  return s;
}

/** Keyed hash so a database leak does not reveal codes or session tokens. */
export function hmac(value: string): string {
  return createHmac("sha256", secret()).update(value).digest("hex");
}

export function hmacEquals(value: string, hash: string): boolean {
  const a = Buffer.from(hmac(value), "hex");
  const b = Buffer.from(hash, "hex");
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Shared access code check. Case and surrounding spaces don't matter (phones
 * capitalise the first letter and add a space; a saved setting can end in a
 * line break). Compared as fixed-length digests in constant time.
 */
export function accessCodeMatches(given: string | undefined, required: string): boolean {
  const digest = (s: string) => createHash("sha256").update(s.trim().toLowerCase()).digest();
  return timingSafeEqual(digest(given ?? ""), digest(required));
}

export const newToken = () => randomBytes(32).toString("base64url");
export const newOtpCode = () => String(randomInt(0, 1_000_000)).padStart(6, "0");
