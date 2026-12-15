import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { route } from "@/lib/route";
import { DispatchCreate, OrderCreate } from "@/contracts/orders";
import { emptyForm, emptyLine, payload, type EntrySource } from "@/components/entry/form-state";

const post = (body: unknown) =>
  new Request("http://x/api/test", { method: "POST", headers: { "content-type": "application/json" }, body: typeof body === "string" ? body : JSON.stringify(body) });

const Thing = z.object({ name: z.string().min(1), count: z.number().int(), tags: z.array(z.string()).optional() });

describe("route(): the typed request boundary", () => {
  it("hands the checked body to the handler", async () => {
    const handler = vi.fn(async ({ body }: { body: z.output<typeof Thing> }) => Response.json({ ok: true, got: body }));
    const res = await route({ schema: Thing }, handler)(post({ name: "Sharma", count: 3 }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, got: { name: "Sharma", count: 3 } });
  });

  it("answers 400 INCOMPLETE with the fields when something is left out", async () => {
    const handler = vi.fn();
    for (const body of [{}, { name: "", count: 1 }, { name: "a" }, "not json", [1, 2], null]) {
      const res = await route({ schema: Thing }, handler)(post(body));
      expect(res.status, JSON.stringify(body)).toBe(400);
      const j = await res.json();
      expect(j.ok).toBe(false);
      expect(j.code, JSON.stringify(body)).toBe("INCOMPLETE");
    }
    const res = await route({ schema: Thing }, handler)(post({ name: "a" }));
    expect((await res.json()).fields).toEqual({ count: [expect.any(String)] });
    expect(handler).not.toHaveBeenCalled();
  });

  it("answers 400 INVALID_INPUT, with paths, for values of the wrong type", async () => {
    const res = await route({ schema: Thing }, vi.fn())(post({ name: ["a list"], count: 1.5, tags: ["ok", 7] }));
    expect(res.status).toBe(400);
    const j = await res.json();
    expect(j.code).toBe("INVALID_INPUT");
    expect(Object.keys(j.fields).sort()).toEqual(["count", "name", "tags.1"]);
  });

  it("does not take a bug in the handler for bad input", async () => {
    const h = route({ schema: Thing }, async () => {
      // e.g. reading a property of something that turned out undefined
      throw new TypeError("Cannot read properties of undefined");
    });
    await expect(h(post({ name: "a", count: 1 }))).rejects.toBeInstanceOf(TypeError);
  });

  it("maps known errors through onError and rethrows the rest", async () => {
    class RuleError extends Error {}
    const onError = (e: unknown) => (e instanceof RuleError ? Response.json({ ok: false, code: "RULE" }, { status: 422 }) : null);
    const rule = route({ schema: Thing, onError }, async () => {
      throw new RuleError("no");
    });
    expect((await rule(post({ name: "a", count: 1 }))).status).toBe(422);
    const other = route({ schema: Thing, onError }, async () => {
      throw new RangeError("boom");
    });
    await expect(other(post({ name: "a", count: 1 }))).rejects.toBeInstanceOf(RangeError);
  });

  it("runs the context (login) first: its response wins over a bad body", async () => {
    const loggedOut = route({ schema: Thing, context: async () => Response.json({ ok: false, code: "UNAUTHENTICATED" }, { status: 401 }) }, vi.fn());
    expect((await loggedOut(post({}))).status).toBe(401);
    const h = route({ schema: Thing, context: async () => ({ userId: "u1" }) }, async ({ ctx, body }) => Response.json({ user: ctx.userId, name: body.name }));
    expect(await (await h(post({ name: "a", count: 1 }))).json()).toEqual({ user: "u1", name: "a" });
  });
});

describe("order and dispatch contracts", () => {
  const src: EntrySource = { entryCaptureId: "capture-12345678", captureId: null, inputMethod: "form", sourceAttachmentId: null, sourceText: null };
  const form = () => ({
    ...emptyForm("2026-10-08"),
    partyId: "party-1",
    partyMention: "sharma",
    lines: [{ ...emptyLine(), itemId: "item-1", mention: "4012", quantity: " 12.5 ", unit: "thaan" }, { ...emptyLine(), itemId: "item-2", quantity: "3", orderLineId: "ol-1" }],
  });

  it("accepts exactly what the entry screen sends, keeping every field", () => {
    for (const [kind, schema] of [["order", OrderCreate], ["dispatch", DispatchCreate]] as const) {
      const body = payload(kind, form(), src, false);
      const r = schema.safeParse(JSON.parse(JSON.stringify(body)));
      expect(r.success, kind).toBe(true);
      // Nothing the screen sends is dropped (orderLineId on dispatch lines, learn, etc.).
      expect(r.data).toEqual(JSON.parse(JSON.stringify(body)));
    }
  });

  it("refuses an entry without a party, date or lines", () => {
    expect(OrderCreate.safeParse(payload("order", { ...form(), partyId: null }, src, false)).success).toBe(false);
    expect(OrderCreate.safeParse(payload("order", { ...form(), date: "" }, src, false)).success).toBe(false);
    expect(DispatchCreate.safeParse(payload("dispatch", { ...form(), lines: [emptyLine()] }, src, false)).success).toBe(false);
  });

  it("leaves value rules to the ledger (they answer with their own codes)", () => {
    const base = JSON.parse(JSON.stringify(payload("order", form(), src, false)));
    for (const quantity of ["0", "-5", "1.234", "1e3", 2]) expect(OrderCreate.safeParse({ ...base, lines: [{ itemId: "i", quantity }] }).success).toBe(true);
    expect(OrderCreate.safeParse({ ...base, date: "2026-02-30" }).success).toBe(true);
  });
});
