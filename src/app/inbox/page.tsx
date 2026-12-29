import { inArray } from "drizzle-orm";
import { requireUser } from "@/auth/session";
import { db } from "@/db/client";
import { users } from "@/db/schema";
import { messages } from "@/i18n/messages";
import { AppHeader } from "@/components/app-header";
import type { ExtractionResult } from "@/extraction/types";
import { inboxDrafts, type DraftRow } from "@/whatsapp/drafts";
import { InboxView } from "./inbox-view";
import { WhatsAppDrafts, type WaDraftView } from "./whatsapp-drafts";

export default async function InboxPage() {
  const user = await requireUser();
  const t = messages(user.language);
  const { pending, decided } = await inboxDrafts(db, user.companyId);
  const ids = [...new Set([...pending, ...decided].map((d) => d.senderUserId).filter((x): x is string => !!x))];
  const names = new Map(ids.length ? (await db.select({ id: users.id, name: users.name }).from(users).where(inArray(users.id, ids))).map((u) => [u.id, u.name]) : []);
  const view = (d: DraftRow): WaDraftView => {
    const r = d.result as ExtractionResult;
    return {
      id: d.id,
      kind: d.kind,
      state: d.state,
      flag: d.flag,
      inputMethod: d.inputMethod,
      summary: r.ok ? r.summary : null,
      sourceText: d.sourceText,
      senderName: d.senderUserId ? (names.get(d.senderUserId) ?? null) : null,
      senderPhone: d.senderPhone,
      confidence: (d.confidence as { overall?: number }).overall ?? 0,
      at: d.createdAt.toISOString(),
    };
  };
  const canEnter = user.role !== "viewer";
  return (
    <>
      <AppHeader companyName={user.companyName} userName={user.name} lang={user.language} back="/" title={t.inbox.title} />
      <InboxView lang={user.language} canEnter={canEnter} hasWhatsApp={pending.length > 0}>
        <WhatsAppDrafts lang={user.language} pending={pending.map(view)} recent={decided.map(view)} canEnter={canEnter} />
      </InboxView>
    </>
  );
}
