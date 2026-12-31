"use client";
import { useState } from "react";
import { useRouter } from "next/navigation";
import { formatDateTimeIST } from "@/lib/dates";
import { useMessages } from "@/i18n/provider";
import { fill } from "@/lib/text";
import { postJson } from "@/client/api";
import { Button, ButtonLink } from "@/components/ui/button";
import { inputClass } from "@/components/ui/field";

export interface WaDraftView {
  id: string;
  kind: "order" | "dispatch" | "stock" | "unclear";
  state: "pending" | "approved" | "edited" | "rejected" | "expired";
  flag: string | null;
  inputMethod: "photo" | "voice" | "text" | "form";
  summary: string | null;
  sourceText: string | null;
  senderName: string | null;
  senderPhone: string | null;
  confidence: number;
  at: string;
}

/** Below this, the card says to check carefully. */
const SURE = 0.8;

/** Entries read from the firm's WhatsApp group, waiting for someone to save or reject them. */
export function WhatsAppDrafts({ pending, recent, canEnter, auto }: { pending: WaDraftView[]; recent: WaDraftView[]; canEnter: boolean; auto: { on: boolean } | null }) {
  const { t } = useMessages();
  const router = useRouter();
  const [rejecting, setRejecting] = useState<string | null>(null);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [autoOn, setAutoOn] = useState(auto?.on ?? false);
  if (!pending.length && !recent.length && !auto) return null;

  async function toggleAuto(on: boolean) {
    setAutoOn(on);
    const r = await postJson("/api/whatsapp/settings", { autoApprove: on }).catch(() => null);
    if (!r?.ok) setAutoOn(!on);
  }

  async function reject(id: string) {
    setBusy(true);
    await postJson(`/api/whatsapp/drafts/${id}`, { action: "reject", reason: reason.trim() || null });
    setBusy(false);
    setRejecting(null);
    setReason("");
    router.refresh();
  }

  const label = (d: WaDraftView) => (d.kind === "order" ? t.inbox.orderLabel : d.kind === "dispatch" ? t.inbox.dispatchLabel : d.kind === "stock" ? t.inbox.stockLabel : "WhatsApp");
  const what = (d: WaDraftView) =>
    d.summary || (d.sourceText ? d.sourceText.slice(0, 140) : d.inputMethod === "photo" ? `📷 ${t.wa.photo}` : d.inputMethod === "voice" ? `🎤 ${t.wa.voice}` : "");
  const note = (d: WaDraftView) =>
    d.flag === "unknown_sender"
      ? fill(t.wa.unknownSender, { phone: d.senderPhone ?? "?" })
      : d.flag === "needs_manual"
        ? t.wa.needsManual
        : d.flag === "needs_review" || d.kind === "unclear"
          ? t.wa.needsReview
          : d.confidence < SURE
            ? t.wa.check
            : null;

  return (
    <section aria-labelledby="wa-title" className="space-y-3">
      <h2 id="wa-title" className="text-sm font-semibold uppercase tracking-wide text-ink-subtle">
        💬 {t.wa.title}
      </h2>
      {auto && (
        <label className="flex items-start gap-3 rounded-card bg-surface p-4 shadow-card">
          <input type="checkbox" className="mt-1 h-5 w-5 shrink-0" checked={autoOn} onChange={(e) => void toggleAuto(e.target.checked)} data-testid="wa-auto" />
          <span>
            <span className="block font-medium">{t.wa.autoTitle}</span>
            <span className="block text-sm text-ink-subtle">{t.wa.autoHelp}</span>
          </span>
        </label>
      )}
      {pending.map((d) => (
        <div key={d.id} className="space-y-2 rounded-card bg-surface p-4 shadow-card" data-testid="wa-draft">
          <div className="flex justify-between text-xs uppercase tracking-wide text-ink-subtle">
            <span>{label(d)}</span>
            <span>{formatDateTimeIST(d.at, t.date)}</span>
          </div>
          <p className="text-lg">{what(d)}</p>
          <p className="text-sm text-ink-subtle">
            {d.flag !== "unknown_sender" && d.senderName ? fill(t.wa.from, { name: d.senderName }) : null}
            {note(d) && <span className={`block ${d.flag ? "text-status-pending" : ""}`}>{note(d)}</span>}
          </p>
          {canEnter &&
            (rejecting === d.id ? (
              <div className="space-y-2">
                <input className={inputClass()} value={reason} onChange={(e) => setReason(e.target.value)} placeholder={t.wa.rejectWhy} aria-label={t.wa.rejectWhy} maxLength={300} />
                <div className="flex justify-end gap-2">
                  <Button variant="ghost" size="md" onClick={() => setRejecting(null)}>
                    {t.wa.cancel}
                  </Button>
                  <Button variant="destructive" size="md" disabled={busy} onClick={() => reject(d.id)}>
                    {t.wa.rejectConfirm}
                  </Button>
                </div>
              </div>
            ) : (
              <div className="flex flex-wrap items-center justify-end gap-2">
                <Button variant="ghost" size="md" onClick={() => setRejecting(d.id)}>
                  {t.wa.reject}
                </Button>
                {d.kind === "unclear" ? (
                  <>
                    <ButtonLink href={`/dispatch/new?wa=${d.id}`} variant="secondary" size="md">
                      {t.wa.asDispatch}
                    </ButtonLink>
                    <ButtonLink href={`/order/new?wa=${d.id}`} variant="primary" size="md">
                      {t.wa.asOrder}
                    </ButtonLink>
                  </>
                ) : (
                  <ButtonLink href={d.kind === "stock" ? `/stock/in?mode=receipt&wa=${d.id}` : `/${d.kind}/new?wa=${d.id}`} variant="primary" size="md">
                    {t.wa.review}
                  </ButtonLink>
                )}
              </div>
            ))}
        </div>
      ))}
      {recent.length > 0 && (
        <details className="rounded-card bg-surface p-4 shadow-card">
          <summary className="cursor-pointer text-sm font-semibold text-ink-subtle">{t.wa.recent}</summary>
          <ul className="mt-2 space-y-2 text-sm">
            {recent.map((d) => (
              <li key={d.id} className="flex justify-between gap-3">
                <span className="truncate">{what(d) || label(d)}</span>
                <span className="shrink-0 text-ink-subtle">{{ approved: t.wa.approved, edited: t.wa.edited, rejected: t.wa.rejected, expired: t.wa.expired, pending: "" }[d.state]}</span>
              </li>
            ))}
          </ul>
        </details>
      )}
    </section>
  );
}
