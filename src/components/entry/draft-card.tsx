"use client";

import { dropDraft } from "@/client/drafts";
import type { Draft } from "@/client/draft-rules";
import type { Catalog } from "@/client/catalog";
import type { Messages } from "@/i18n/messages";
import { formatDateTimeIST } from "@/lib/dates";
import { unitLabel } from "@/lib/units";
import { words } from "@/lib/text";
import { Button } from "../ui/button";

/** "You were typing this": what an unsaved entry held, to carry on with or remove. */
export function DraftCard({ t, draft, catalog, onContinue }: { t: Messages; draft: Draft; catalog: Catalog; onContinue: () => void }) {
  const f = draft.form;
  const party = catalog.parties.find((p) => p.id === f.partyId)?.name ?? f.partyMention;
  const lines = f.lines.flatMap((l) => {
    const item = catalog.items.find((i) => i.id === l.itemId);
    const name = item?.name ?? l.mention;
    return name || l.quantity.trim() ? [words(name ?? "?", l.quantity.trim(), l.quantity.trim() ? unitLabel(l.unit, item?.unit ?? "") : "")] : [];
  });
  return (
    <section aria-label={t.e.draftTitle} className="space-y-2 rounded-card border-2 border-status-pending/40 bg-surface p-4 shadow-card">
      <p className="flex items-baseline justify-between gap-3 text-sm">
        <span className="font-semibold text-status-pending">{t.e.draftTitle}</span>
        <span className="text-ink-subtle">{formatDateTimeIST(draft.savedAt)}</span>
      </p>
      {party && <p className="text-lg font-bold break-words">{party}</p>}
      {lines.length > 0 && <p className="break-words text-ink-muted">{lines.join(", ")}</p>}
      <div className="flex gap-2 pt-1">
        <Button variant="ghost" size="md" className="text-ink-muted" onClick={() => dropDraft(draft.id)}>
          {t.inbox.discard}
        </Button>
        <Button variant="primary" size="md" icon="edit" className="flex-1" onClick={onContinue}>
          {t.e.draftContinue}
        </Button>
      </div>
    </section>
  );
}
