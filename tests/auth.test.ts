import { beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import * as s from "@/db/schema";
import type { Db } from "@/db/types";
import { formatPhone, normalizePhone } from "@/lib/phone";
import { DevOtpProvider } from "@/auth/otp-provider";
import { MAX_ATTEMPTS, MAX_SENDS_PER_HOUR, requestCode, revokeSession, userForToken, verifyCode, whyNotRegistered } from "@/auth/login";
import { freshDb, makeCompany } from "./helpers";

describe("phone numbers", () => {
  it("normalises Indian and international numbers", () => {
    expect(normalizePhone("9215622330")).toBe("+919215622330");
    expect(normalizePhone("092156 22330")).toBe("+919215622330");
    expect(normalizePhone("+91 92156-22330")).toBe("+919215622330");
    expect(normalizePhone("919215622330")).toBe("+919215622330");
    expect(normalizePhone("+1 437 210 4659")).toBe("+14372104659");
    expect(normalizePhone("4372104659")).toBeNull(); // not Indian, no country code: ambiguous
    expect(normalizePhone("12345")).toBeNull();
    expect(formatPhone("+919215622330")).toBe("+91 92156 22330");
    expect(formatPhone("+14372104659")).toBe("+1 437-210-4659");
  });
});

describe("OTP login", () => {
  let db: Db;
  let co: Awaited<ReturnType<typeof makeCompany>>;
  const dev = new DevOtpProvider();
  const OWNER = "+919800000001";

  beforeEach(async () => {
    db = await freshDb();
    co = await makeCompany(db);
  });

  it("logs in with the shown code and opens a session", async () => {
    const { showCode } = await requestCode(db, dev, { phone: "9800000001" });
    expect(showCode).toMatch(/^\d{6}$/);
    const { token, companyId } = await verifyCode(db, { phone: OWNER, code: showCode! });
    expect(companyId).toBe(co.company.id);
    expect(await userForToken(db, token)).toMatchObject({ companyId: co.company.id, role: "owner", phone: OWNER });
  });

  it("rejects 30 days idle without touching the expired session", async () => {
    const now = new Date();
    const { showCode } = await requestCode(db, dev, { phone: OWNER }, { now });
    const { token } = await verifyCode(db, { phone: OWNER, code: showCode! }, { now });
    expect(await userForToken(db, token, new Date(+now + 30 * 86_400_000))).toBeNull();
    expect((await db.select().from(s.sessions))[0].lastSeenAt).toEqual(now);
  });

  it("renews activity but never extends the 90-day absolute expiry", async () => {
    const now = new Date();
    const { showCode } = await requestCode(db, dev, { phone: OWNER }, { now });
    const { token } = await verifyCode(db, { phone: OWNER, code: showCode! }, { now });
    for (const day of [29, 58, 87]) {
      const seen = new Date(+now + day * 86_400_000);
      expect(await userForToken(db, token, seen)).not.toBeNull();
      expect((await db.select().from(s.sessions))[0].lastSeenAt).toEqual(seen);
    }
    expect(await userForToken(db, token, new Date(+now + 90 * 86_400_000))).toBeNull();
  });

  it("stores only hashes", async () => {
    const { showCode } = await requestCode(db, dev, { phone: OWNER });
    const [c] = await db.select().from(s.otpChallenges);
    expect(c.codeHash).not.toContain(showCode!);
    const { token } = await verifyCode(db, { phone: OWNER, code: showCode! });
    const [sess] = await db.select().from(s.sessions);
    expect(sess.tokenHash).not.toBe(token);
  });

  it("refuses unknown numbers, bad numbers and a wrong access code", async () => {
    await expect(requestCode(db, dev, { phone: "9999999999" })).rejects.toMatchObject({ code: "NOT_REGISTERED" });
    await expect(requestCode(db, dev, { phone: "123" })).rejects.toMatchObject({ code: "INVALID_PHONE" });
    await expect(requestCode(db, dev, { phone: OWNER, accessCode: "nope" }, { requiredAccessCode: "family" })).rejects.toMatchObject({ code: "ACCESS_CODE" });
    await expect(requestCode(db, dev, { phone: OWNER, accessCode: "family" }, { requiredAccessCode: "family" })).resolves.toBeTruthy();
    await expect(requestCode(db, dev, { phone: OWNER, accessCode: "Family" }, { requiredAccessCode: "family" })).rejects.toMatchObject({ code: "ACCESS_CODE" });
    await expect(requestCode(db, dev, { phone: OWNER, accessCode: "family " }, { requiredAccessCode: "family\n" })).resolves.toBeTruthy();
    await expect(requestCode(db, dev, { phone: OWNER, accessCode: "" }, { requiredAccessCode: "family" })).rejects.toMatchObject({ code: "ACCESS_CODE" });
    await expect(requestCode(db, dev, { phone: OWNER, accessCode: "famil" }, { requiredAccessCode: "family" })).rejects.toMatchObject({ code: "ACCESS_CODE" });
  });

  it("limits code requests per hour", async () => {
    for (let i = 0; i < MAX_SENDS_PER_HOUR; i++) await requestCode(db, dev, { phone: OWNER });
    await expect(requestCode(db, dev, { phone: OWNER })).rejects.toMatchObject({ code: "TOO_MANY_REQUESTS" });
    const later = new Date(Date.now() + 61 * 60_000);
    await expect(requestCode(db, dev, { phone: OWNER }, { now: later })).resolves.toBeTruthy();
  });

  it("locks the code after 5 wrong tries, and a code works only once", async () => {
    const { showCode } = await requestCode(db, dev, { phone: OWNER });
    const wrong = showCode === "000000" ? "111111" : "000000";
    for (let i = 0; i < 4; i++) await expect(verifyCode(db, { phone: OWNER, code: wrong })).rejects.toMatchObject({ code: "CODE_WRONG" });
    await expect(verifyCode(db, { phone: OWNER, code: wrong })).rejects.toMatchObject({ code: "TOO_MANY_ATTEMPTS" });
    await expect(verifyCode(db, { phone: OWNER, code: showCode! })).rejects.toMatchObject({ code: "TOO_MANY_ATTEMPTS" });

    const second = await requestCode(db, dev, { phone: OWNER });
    await verifyCode(db, { phone: OWNER, code: second.showCode! });
    await expect(verifyCode(db, { phone: OWNER, code: second.showCode! })).rejects.toMatchObject({ code: "CODE_EXPIRED" });
  });

  it("reserves at most five tries across concurrent guesses", async () => {
    const { showCode } = await requestCode(db, dev, { phone: OWNER });
    const results = await Promise.all(Array.from({ length: MAX_ATTEMPTS * 2 }, () =>
      verifyCode(db, { phone: OWNER, code: "wrong" }).catch((e) => e.code)));
    expect(results.filter((code) => code === "CODE_WRONG")).toHaveLength(MAX_ATTEMPTS - 1);
    expect(results.filter((code) => code === "TOO_MANY_ATTEMPTS")).toHaveLength(MAX_ATTEMPTS + 1);
    expect(await db.select().from(s.otpChallenges)).toMatchObject([{ attempts: MAX_ATTEMPTS }]);
    await expect(verifyCode(db, { phone: OWNER, code: showCode! })).rejects.toMatchObject({ code: "TOO_MANY_ATTEMPTS" });
  });

  it("opens exactly one session for simultaneous correct submissions", async () => {
    const { showCode } = await requestCode(db, dev, { phone: OWNER });
    const results = await Promise.all(Array.from({ length: MAX_ATTEMPTS }, () =>
      verifyCode(db, { phone: OWNER, code: showCode! }).catch((e) => {
        expect(["CODE_EXPIRED", "TOO_MANY_ATTEMPTS"]).toContain(e.code);
        return null;
      })));
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(await db.select().from(s.sessions)).toHaveLength(1);
  });

  it("expires codes after 10 minutes", async () => {
    const { showCode } = await requestCode(db, dev, { phone: OWNER });
    await expect(verifyCode(db, { phone: OWNER, code: showCode! }, { now: new Date(Date.now() + 11 * 60_000) })).rejects.toMatchObject({ code: "CODE_EXPIRED" });
  });

  it("asks which business when one phone belongs to two", async () => {
    const other = await makeCompany(db, "Other Co"); // same seeded phone numbers
    const { showCode } = await requestCode(db, dev, { phone: OWNER });
    const err = await verifyCode(db, { phone: OWNER, code: showCode! }).catch((e) => e);
    expect(err).toMatchObject({ code: "CHOOSE_COMPANY" });
    expect(err.extra.companies.map((c: { name: string }) => c.name).sort()).toEqual(["Other Co", "Test Textiles"]);
    // The code still works once a business is chosen.
    const r = await verifyCode(db, { phone: OWNER, code: showCode!, companyId: other.company.id });
    expect(r.companyId).toBe(other.company.id);
  });

  it("ends sessions on logout and for deactivated users", async () => {
    const { showCode } = await requestCode(db, dev, { phone: OWNER });
    const { token } = await verifyCode(db, { phone: OWNER, code: showCode! });
    await revokeSession(db, token);
    expect(await userForToken(db, token)).toBeNull();

    const again = await requestCode(db, dev, { phone: OWNER });
    const { token: t2 } = await verifyCode(db, { phone: OWNER, code: again.showCode! });
    await db.update(s.users).set({ active: false }).where(eq(s.users.id, co.owner.userId));
    expect(await userForToken(db, t2)).toBeNull();
    expect(await userForToken(db, "not-a-token")).toBeNull();
  });

  it("a number not found is explained for the log, digits hidden", async () => {
    await db.update(s.users).set({ active: false }).where(eq(s.users.phone, OWNER));
    const why = await whyNotRegistered(db, "98000 00001");
    expect(why).toContain('looked up "+••••••••0001"');
    expect(why).toMatch(/same last 10 digits: "\+••••••••0001" \(switched off, Test Textiles\)/);
    expect(why).toContain("firms in this database: Test Textiles");
    expect(why).not.toContain("9800");
    expect(await whyNotRegistered(db, "9999999999")).toContain("no user has these last 10 digits");
  });
});
