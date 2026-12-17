import { describe, expect, it } from "vitest";
import { DRAFT_DAYS, draftKey, keepDraft, restoreForm, type Draft } from "@/client/draft-rules";
import { emptyForm, emptyLine } from "@/components/entry/form-state";

const now = Date.UTC(2026, 11, 16);
const draft = (over: Partial<Draft> = {}): Draft => ({
  v: 1,
  id: "11111111-aaaa",
  firm: "f1",
  kind: "order",
  form: { ...emptyForm("2026-12-16"), notes: "jaldi", lines: [{ ...emptyLine(), itemId: "i1", quantity: "5", unit: "dabba" }] },
  source: { entryCaptureId: "11111111-aaaa", captureId: null, inputMethod: "form", sourceAttachmentId: null, sourceText: null },
  savedAt: now - 1000,
  ...over,
});

describe("unsaved entries kept on the phone", () => {
  it("keeps a recent one, also after being written out and read back", () => {
    expect(keepDraft(JSON.parse(JSON.stringify(draft())), now)).toBe(true);
  });

  it("drops old, damaged and foreign ones instead of crashing on them", () => {
    expect(keepDraft(draft({ savedAt: now - DRAFT_DAYS * 86_400_000 }), now)).toBe(false);
    for (const bad of [null, undefined, 5, "x", {}, { ...draft(), v: 2 }, { ...draft(), form: {} }, { ...draft(), source: undefined }]) expect(keepDraft(bad, now)).toBe(false);
  });

  it("restores what was typed, with the unit as said", () => {
    const f = restoreForm(draft());
    expect(f).toMatchObject({ notes: "jaldi", lines: [{ itemId: "i1", quantity: "5", unit: "dabba" }] });
  });

  it("gives restored lines fresh keys, so a line added next can't share one", () => {
    const taken = draft();
    const form = restoreForm(taken);
    const keys = [...form.lines, emptyLine()].map((l) => l.key);
    expect(new Set(keys).size).toBe(keys.length);
    expect(keys).not.toContain(taken.form.lines[0].key);
  });

  it("keeps firms apart", () => {
    expect(draftKey("f1", "x")).not.toBe(draftKey("f2", "x"));
  });
});
