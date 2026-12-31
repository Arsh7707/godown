import { beforeEach, describe, expect, it, vi } from "vitest";
import * as s from "@/db/schema";
import type { Db } from "@/db/types";
import { freshDb, makeCompany } from "./helpers";
import { agentHealth } from "@/whatsapp/admin";

vi.mock("server-only", () => ({}));

describe("is the agent still replying?", () => {
  let db: Db;
  let groupId: string;
  let companyId: string;
  const now = new Date("2026-12-31T06:00:00Z");
  const ago = (min: number) => new Date(now.getTime() - min * 60_000);

  beforeEach(async () => {
    db = await freshDb();
    const co = await makeCompany(db);
    companyId = co.company.id;
    [{ id: groupId }] = await db.insert(s.whatsappGroups).values({ companyId, waGroupId: "120363000000000001@g.us", language: "en" }).returning({ id: s.whatsappGroups.id });
  });

  const out = (state: "queued" | "sent" | "failed", at: Date, n = 1) =>
    db.insert(s.whatsappOutbound).values(Array.from({ length: n }, (_, i) => ({ companyId, groupId, causeKey: `c-${state}-${at.getTime()}-${i}`, text: "x", state, error: state === "failed" ? "Periskope HTTP 500" : null, createdAt: at, updatedAt: at })));

  it("healthy: replies went out, nothing waiting long, an old failure doesn't count", async () => {
    await out("sent", ago(2));
    await out("queued", ago(3));
    await out("failed", ago(300), 5);
    expect(await agentHealth(db, now)).toMatchObject({ healthy: true, problems: [] });
  });

  it("a reply waiting more than 10 minutes, or 3 failures in an hour, is a problem", async () => {
    await out("queued", ago(15));
    await out("failed", ago(20), 3);
    const h = await agentHealth(db, now);
    expect(h.healthy).toBe(false);
    expect(h.problems).toEqual(["1 replies waiting more than 10 minutes to go out", "3 replies failed in the last hour (e.g. Periskope HTTP 500)"]);
  });
});
