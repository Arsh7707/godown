import { describe, expect, it, vi } from "vitest";
import { shareText, whatsappUrl } from "@/entries/share";

vi.mock("server-only", () => ({}));

const lines = [
  { itemName: "D-4012", unit: "pcs", quantity: 500, balance: 98700 },
  { itemName: "Poplin", unit: "meter", quantity: 1250, balance: 0 },
];
const date = "2026-12-09";
const details = { date, transport: "  Patel Roadways ", lrNumber: " 007/A ", notes: "  Gate 2 & 3 " };

describe("WhatsApp entry details", () => {
  it.each([
    ["en", "Dispatch · 9 Dec 2026\nParty: Sharma", "Transport: Patel Roadways\nLR no.: 007/A", "Notes"],
    ["hi", "माल भेजा · 9 दिस 2026\nपार्टी: Sharma", "ट्रांसपोर्ट: Patel Roadways\nबिल्टी नं.: 007/A", "नोट"],
  ] as const)("shares only dispatched quantities in %s, even if lines carry balances", (lang, header, shipping, notes) => {
    const text = shareText(lang, "dispatch", "Sharma", lines, details);
    expect(text).toBe(`${header}\n\n• D-4012 — 5 pcs\n• Poplin — 12.5 meter\n\n${shipping}\n\n${notes}: Gate 2 & 3`);
    expect(text).not.toMatch(/987|0 meter|balance|stock|pending|remaining|बाकी|शेष|स्टॉक/i);
    const url = new URL(whatsappUrl(text));
    expect(url.origin).toBe("https://wa.me");
    expect(url.searchParams.get("text")).toBe(text);
  });

  it.each([
    ["en", "Order · 9 Dec 2026\nParty: Gupta", "Pending", "Notes"],
    ["hi", "ऑर्डर · 9 दिस 2026\nपार्टी: Gupta", "बाकी माल", "नोट"],
  ] as const)("keeps order balances per item and ignores dispatch fields in %s", (lang, header, pending, notes) => {
    expect(shareText(lang, "order", "Gupta", lines, details)).toBe(
      `${header}\n\n• D-4012 — 5 pcs (${pending}: 987 pcs)\n• Poplin — 12.5 meter (${pending}: 0 meter)\n\n${notes}: Gate 2 & 3`,
    );
  });

  it("omits empty sections and allows a bilty without a transporter", () => {
    const entry = { date, transport: " ", notes: null };
    const expected = "माल भेजा · 9 दिस 2026\nपार्टी: गुप्ता\n\n• D-4012 — 5 pcs";
    expect(shareText("hi", "dispatch", "गुप्ता", [lines[0]], entry)).toBe(expected);
    expect(shareText("hi", "dispatch", "गुप्ता", [lines[0]], { ...entry, lrNumber: "42" })).toBe(expected + "\n\nबिल्टी नं.: 42");
  });
});
