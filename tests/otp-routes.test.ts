import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { POST as request } from "@/app/api/auth/request/route";
import { POST as verify } from "@/app/api/auth/verify/route";
import { allowOtp, OTP_LIMITS } from "@/auth/otp-limit";
import { otpChallenges } from "@/db/schema";
import type { Db } from "@/db/types";
import { freshDb, makeCompany, NOW } from "./helpers";

let db: Db;
vi.mock("server-only", () => ({}));
vi.mock("@/db/client", () => ({ get db() { return db; } }));

beforeEach(async () => {
  db = await freshDb();
  vi.stubEnv("OTP_DEV_MODE", "true");
  vi.stubEnv("TEST_ACCESS_CODE", "Test-only");
});
afterEach(() => vi.unstubAllEnvs());

function post(phone: string, ip: string) {
  return new Request("https://example.org", {
    method: "POST",
    headers: { "x-forwarded-for": ip },
    body: JSON.stringify({ phone }),
  });
}

it("never returns an unguarded screen code in production", async () => {
  await makeCompany(db);
  vi.stubEnv("NODE_ENV", "production");
  for (const value of ["", "  ", undefined]) {
    vi.stubEnv("TEST_ACCESS_CODE", value);
    const response = await request(post("9800000001", "192.0.2.1"));
    expect(await response.json()).toEqual({ ok: false, code: "ACCESS_CODE" });
  }
  expect(await db.select().from(otpChallenges)).toHaveLength(0);
});

it.each(["request", "verify"] as const)("limits concurrent %s calls by normalized phone and IP independently", async (route) => {
  const handler = route === "request" ? request : verify;
  const limits = OTP_LIMITS[route];
  const phones = await Promise.all(Array.from({ length: limits.phone + 1 }, (_, i) =>
    handler(post(i % 2 ? "9800000001" : "+91 98000 00001", `192.0.2.${i}`))));
  expect(phones.filter((r) => r.status === 429)).toHaveLength(1);
  expect(phones.filter((r) => r.status === 400)).toHaveLength(limits.phone);

  const ips = await Promise.all(Array.from({ length: limits.ip + 1 }, (_, i) =>
    handler(post(String(9900000000 + i), `192.0.2.${i}, 198.51.100.1`))));
  expect(ips.filter((r) => r.status === 429)).toHaveLength(1);
  expect(ips.filter((r) => r.status === 400)).toHaveLength(limits.ip);
});

it("reopens the phone limit after ten minutes", async () => {
  const take = (time: Date) => allowOtp(db, "request", new Headers(), "9800000001", time);
  for (let i = 0; i < OTP_LIMITS.request.phone; i++) expect(await take(NOW)).toBe(true);
  expect(await take(NOW)).toBe(false);
  expect(await take(new Date(NOW.getTime() + 600_000))).toBe(true);
});
