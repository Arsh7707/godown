import { describe, expect, it } from "vitest";
import { sameWaId, waIdCore } from "@/whatsapp/ids";

describe("WhatsApp message ids written differently", () => {
  it("takes the core out of WhatsApp Web ids, and leaves other ids alone", () => {
    expect(waIdCore("true_120363000000000000@g.us_3EB0C5A1F2D4B6E8A9C1")).toBe("3EB0C5A1F2D4B6E8A9C1");
    expect(waIdCore("false_120363000000000000@g.us_3EB0C5A1F2D4B6E8A9C1_919811111111@c.us")).toBe("3EB0C5A1F2D4B6E8A9C1");
    expect(waIdCore("false_919811111111@c.us_ABCDEF1234567890")).toBe("ABCDEF1234567890");
    expect(waIdCore("3EB0C5A1F2D4B6E8A9C1")).toBe("3EB0C5A1F2D4B6E8A9C1");
    expect(waIdCore("wamid.HBgLOTE5ODExMTExMTExFQIAERgS")).toBe("wamid.HBgLOTE5ODExMTExMTExFQIAERgS");
  });

  it("the bot's message is the same whoever looks at it", () => {
    expect(sameWaId("true_G@g.us_3EB0C5A1F2D4B6E8A9C1", "false_G@g.us_3EB0C5A1F2D4B6E8A9C1_14314462716@c.us")).toBe(true);
    expect(sameWaId("true_G@g.us_3EB0C5A1F2D4B6E8A9C1", "3EB0C5A1F2D4B6E8A9C1")).toBe(true);
    expect(sameWaId("true_G@g.us_3EB0C5A1F2D4B6E8A9C1", "true_G@g.us_3EB0C5A1F2D4B6E8A9C2")).toBe(false);
    expect(sameWaId(null, "x")).toBe(false);
  });
});
