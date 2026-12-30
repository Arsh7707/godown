/**
 * Phone + one-time code login. Framework-free so it can be tested directly.
 */
import { and, desc, eq, gt, isNull, lt, sql } from "drizzle-orm";
import type { Db } from "@/db/types";
import { companies, otpChallenges, sessions, users } from "@/db/schema";
import { normalizePhone } from "@/lib/phone";
import { hmac, hmacEquals, newOtpCode, newToken } from "./crypto";
import { OtpSendError, type OtpProvider } from "./otp-provider";

export const OTP_TTL_MS = 10 * 60_000;
export const MAX_SENDS_PER_HOUR = 5;
export const MAX_ATTEMPTS = 5;
export const SESSION_IDLE_MS = 30 * 24 * 3600_000;
export const SESSION_TTL_MS = 90 * 24 * 3600_000; // phones stay logged in

export type LoginError =
  | "INVALID_PHONE"
  | "NOT_REGISTERED"
  | "TOO_MANY_REQUESTS"
  | "ACCESS_CODE"
  | "CODE_EXPIRED"
  | "CODE_WRONG"
  | "TOO_MANY_ATTEMPTS"
  | "CHOOSE_COMPANY"
  | "NOT_ON_WHATSAPP"
  | "SEND_FAILED";

export class LoginFailure extends Error {
  constructor(
    public code: LoginError,
    public extra: Record<string, unknown> = {},
  ) {
    super(code);
  }
}

async function activeMemberships(db: Db, phone: string) {
  return db
    .select({ userId: users.id, companyId: users.companyId, companyName: companies.name, name: users.name, role: users.role, language: users.language })
    .from(users)
    .innerJoin(companies, eq(companies.id, users.companyId))
    .where(and(eq(users.phone, phone), eq(users.active, true)));
}

/** Digits hidden except the last four; other characters (spaces, hidden marks) kept so they show in a log. */
const masked = (s: string) => JSON.stringify(s.replace(/\d(?=(?:\D*\d){4})/g, "•"));

/**
 * For the log when a number isn't found: what was looked up, which users have
 * the same last 10 digits (and how their number is saved), and which firms this
 * database holds, so a wrong database or an odd saved number is plain to see.
 */
export async function whyNotRegistered(db: Db, input: string): Promise<string> {
  const phone = normalizePhone(input);
  const last10 = input.replace(/\D/g, "").slice(-10);
  const near = await db
    .select({ phone: users.phone, active: users.active, firm: companies.name })
    .from(users)
    .innerJoin(companies, eq(companies.id, users.companyId))
    .where(sql`regexp_replace(${users.phone}, '\D', '', 'g') like ${"%" + last10}`);
  const firms = await db.select({ name: companies.name }).from(companies).limit(10);
  return [
    `typed ${masked(input)} → looked up ${phone ? masked(phone) : "nothing (not a phone number)"}`,
    near.length ? `same last 10 digits: ${near.map((u) => `${masked(u.phone)} (${u.active ? "active" : "switched off"}, ${u.firm})`).join("; ")}` : "no user has these last 10 digits",
    `firms in this database: ${firms.map((f) => f.name).join(", ") || "none"}`,
  ].join(" | ");
}

export async function requestCode(
  db: Db,
  provider: OtpProvider,
  input: { phone: string; accessCode?: string },
  opts: { requiredAccessCode?: string; now?: Date } = {},
) {
  const now = opts.now ?? new Date();
  const required = opts.requiredAccessCode?.trim();
  if (provider.channel === "screen" && process.env.NODE_ENV === "production" && !required) throw new LoginFailure("ACCESS_CODE");
  // Compare fixed-length digests with timingSafeEqual, even for a shorter or longer guess.
  if (required && !hmacEquals(input.accessCode?.trim() ?? "", hmac(required))) throw new LoginFailure("ACCESS_CODE");
  const phone = normalizePhone(input.phone);
  if (!phone) throw new LoginFailure("INVALID_PHONE");
  const memberships = await activeMemberships(db, phone);
  if (!memberships.length) throw new LoginFailure("NOT_REGISTERED");

  const [{ n }] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(otpChallenges)
    .where(and(eq(otpChallenges.phone, phone), gt(otpChallenges.createdAt, new Date(now.getTime() - 3600_000))));
  if (n >= MAX_SENDS_PER_HOUR) throw new LoginFailure("TOO_MANY_REQUESTS");

  const code = newOtpCode();
  const [challenge] = await db
    .insert(otpChallenges)
    .values({ phone, codeHash: hmac(`${phone}:${code}`), expiresAt: new Date(now.getTime() + OTP_TTL_MS), createdAt: now })
    .returning({ id: otpChallenges.id });
  try {
    const { showCode } = await provider.send(phone, code, { language: memberships[0].language });
    return { phone, showCode, channel: provider.channel };
  } catch (e) {
    if (!(e instanceof OtpSendError)) throw e;
    // Not sent: it doesn't count toward the hourly limit, and the person is told why.
    await db.delete(otpChallenges).where(eq(otpChallenges.id, challenge.id));
    if (e.reason === "setup") console.error(`[login] WhatsApp setup problem: ${e.message}`);
    else console.warn(`[login] WhatsApp code not sent (${e.reason}): ${e.message}`);
    throw new LoginFailure(e.reason === "notOnWhatsApp" ? "NOT_ON_WHATSAPP" : "SEND_FAILED");
  }
}

/** Checks the code and opens a session. Returns the raw session token for the cookie. */
export async function verifyCode(db: Db, input: { phone: string; code: string; companyId?: string }, opts: { now?: Date } = {}) {
  const now = opts.now ?? new Date();
  const phone = normalizePhone(input.phone);
  if (!phone) throw new LoginFailure("INVALID_PHONE");

  const [challenge] = await db
    .select()
    .from(otpChallenges)
    .where(eq(otpChallenges.phone, phone))
    .orderBy(desc(otpChallenges.createdAt))
    .limit(1);
  // Only the latest code counts; a newer request replaces older codes.
  if (!challenge || challenge.consumedAt || challenge.expiresAt <= now) throw new LoginFailure("CODE_EXPIRED");
  // Reserve a try before checking the hash, including on the company selection path.
  const unused = and(eq(otpChallenges.id, challenge.id), isNull(otpChallenges.consumedAt));
  const [reserved] = await db.update(otpChallenges)
    .set({ attempts: sql`${otpChallenges.attempts} + 1` })
    .where(and(unused, lt(otpChallenges.attempts, MAX_ATTEMPTS)))
    .returning({ attempts: otpChallenges.attempts });
  if (!reserved) throw new LoginFailure("TOO_MANY_ATTEMPTS");
  if (!hmacEquals(`${phone}:${input.code.trim()}`, challenge.codeHash)) {
    throw new LoginFailure(reserved.attempts >= MAX_ATTEMPTS ? "TOO_MANY_ATTEMPTS" : "CODE_WRONG");
  }

  const memberships = await activeMemberships(db, phone);
  if (!memberships.length) throw new LoginFailure("NOT_REGISTERED");
  const member = input.companyId ? memberships.find((m) => m.companyId === input.companyId) : memberships.length === 1 ? memberships[0] : undefined;
  if (!member) {
    // Same person in several businesses: ask which one, without using up the code.
    await db.update(otpChallenges).set({ attempts: sql`${otpChallenges.attempts} - 1` }).where(unused);
    throw new LoginFailure("CHOOSE_COMPANY", { companies: memberships.map((m) => ({ id: m.companyId, name: m.companyName })) });
  }

  const [claimed] = await db.update(otpChallenges).set({ consumedAt: now }).where(unused).returning({ id: otpChallenges.id });
  if (!claimed) throw new LoginFailure("CODE_EXPIRED");
  const token = newToken();
  await db.insert(sessions).values({
    tokenHash: hmac(token),
    userId: member.userId,
    companyId: member.companyId,
    expiresAt: new Date(now.getTime() + SESSION_TTL_MS),
    createdAt: now,
    lastSeenAt: now,
  });
  return { token, userId: member.userId, companyId: member.companyId };
}

export interface SessionUser {
  sessionId: string;
  userId: string;
  companyId: string;
  companyName: string;
  name: string;
  phone: string;
  role: "owner" | "staff" | "viewer";
  language: "hi" | "en";
  /** Gets the daily "maal add kiya?" reminder. */
  stockKeeper: boolean;
  /** Staff who can make bills (owners always can). */
  supervisor: boolean;
  /** Firm whose items and stock this firm uses: its own id unless it shares another firm's godown. */
  stockId: string;
}

export async function userForToken(db: Db, token: string, now = new Date()): Promise<SessionUser | null> {
  const [row] = await db
    .select({
      sessionId: sessions.id,
      expiresAt: sessions.expiresAt,
      revokedAt: sessions.revokedAt,
      lastSeenAt: sessions.lastSeenAt,
      userId: users.id,
      companyId: users.companyId,
      companyName: companies.name,
      stockCompanyId: companies.stockCompanyId,
      name: users.name,
      phone: users.phone,
      role: users.role,
      language: users.language,
      active: users.active,
      stockKeeper: users.stockKeeper,
      supervisor: users.supervisor,
    })
    .from(sessions)
    .innerJoin(users, eq(users.id, sessions.userId))
    .innerJoin(companies, eq(companies.id, users.companyId))
    .where(eq(sessions.tokenHash, hmac(token)));
  if (!row || row.revokedAt || row.expiresAt <= now || !row.active) return null;
  if (now.getTime() - row.lastSeenAt.getTime() >= SESSION_IDLE_MS) return null;
  // Touch at most hourly to keep writes low.
  if (now.getTime() - row.lastSeenAt.getTime() > 3600_000) {
    await db.update(sessions).set({ lastSeenAt: now }).where(eq(sessions.id, row.sessionId));
  }
  return {
    sessionId: row.sessionId,
    userId: row.userId,
    companyId: row.companyId,
    companyName: row.companyName,
    name: row.name,
    phone: row.phone,
    role: row.role,
    language: row.language,
    stockKeeper: row.stockKeeper,
    supervisor: row.supervisor,
    stockId: row.stockCompanyId ?? row.companyId,
  };
}

export async function revokeSession(db: Db, token: string) {
  await db.update(sessions).set({ revokedAt: new Date() }).where(eq(sessions.tokenHash, hmac(token)));
}
