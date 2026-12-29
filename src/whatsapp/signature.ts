/**
 * Meta signs every webhook body with the app secret:
 * X-Hub-Signature-256: sha256=<hex HMAC-SHA256 of the raw body>.
 */
import { createHmac, timingSafeEqual } from "node:crypto";

export function signBody(body: string, secret: string): string {
  return `sha256=${createHmac("sha256", secret).update(body, "utf8").digest("hex")}`;
}

/** True only for a well-formed header that matches the body exactly (constant-time compare). */
export function verifySignature(body: string, header: string | null | undefined, secret: string): boolean {
  if (!secret || !header || !/^sha256=[0-9a-f]{64}$/.test(header)) return false;
  const want = Buffer.from(signBody(body, secret));
  const got = Buffer.from(header);
  return want.length === got.length && timingSafeEqual(want, got);
}
