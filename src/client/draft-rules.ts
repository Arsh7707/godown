/** Which unsaved entries are kept and how they are put back. Pure, so it can be tested without a browser. */
import { lineKey, type EntrySource, type FormKind, type FormState } from "@/components/entry/form-state";

export interface Draft {
  v: 1;
  /** New entry: its entryCaptureId, so saving it twice never counts twice. Correction: `edit:<order or dispatch id>`. */
  id: string;
  firm: string | null;
  kind: FormKind;
  form: FormState;
  source: EntrySource;
  /** Corrections only: the typed reason, and the version being corrected. */
  reason?: string;
  baseRev?: number | null;
  savedAt: number;
}

/** After a week an unfinished entry is more likely to confuse than to help. */
export const DRAFT_DAYS = 7;

export const draftKey = (firm: string | null, id: string) => `${firm ?? ""}:${id}`;

export function keepDraft(d: unknown, now: number): d is Draft {
  const x = d as Partial<Draft> | null;
  return !!x && typeof x === "object" && x.v === 1 && typeof x.id === "string" && typeof x.savedAt === "number" && !!x.source && Array.isArray(x.form?.lines) && now - x.savedAt < DRAFT_DAYS * 86_400_000;
}

/** The typed form, ready to edit: line keys restart after a reload, so old ones could clash with new lines. */
export const restoreForm = (d: Draft): FormState => ({ ...d.form, lines: d.form.lines.map((l) => ({ ...l, key: lineKey() })) });
