import Link from "next/link";
import { notFound } from "next/navigation";
import { db } from "@/db/client";
import { isUuid } from "@/lib/ids";
import { ctxFor, requireUser } from "@/auth/session";
import { dispatchDetail } from "@/ledger/queries";
import { LedgerError } from "@/lib/errors";
import { formatQty } from "@/lib/qty";
import { formatDateTimeIST, formatDay } from "@/lib/dates";
import { messages } from "@/i18n/messages";
import { AppHeader } from "@/components/app-header";
import { CancelButton } from "@/components/order-actions";
import { ButtonLink } from "@/components/ui/button";
import { billForDispatch, canMakeBills } from "@/billing/service";
import { formatRupees } from "@/billing/compute";


export default async function DispatchPage({ params }: PageProps<"/dispatches/[id]">) {
  const { id } = await params;
  if (!isUuid(id)) notFound();
  const user = await requireUser();
  const t = messages(user.language);
  const ctx = ctxFor(user);
  const d = await dispatchDetail(db, ctx, id).catch((e) => {
    if (e instanceof LedgerError && e.code === "NOT_FOUND") notFound();
    throw e;
  });
  const bill = await billForDispatch(db, ctx, id);
  const lineOf = (itemId: string, unitCode: string | null) => d.lines.find((l) => l.itemId === itemId && (l.unitCode ?? null) === (unitCode ?? null)) ?? d.lines.find((l) => l.itemId === itemId);
  return (
    <>
      <AppHeader companyName={user.companyName} userName={user.name} lang={user.language} back="/dispatches" title={d.partyName} />
      <main className="mx-auto w-full max-w-lg flex-1 space-y-4 px-4 pt-4 pb-[calc(var(--tabbar-space)+1.5rem)]">
        <div className="space-y-2 rounded-card bg-surface p-4 shadow-card">
          <div className="flex justify-between">
            <span className="font-semibold">🚚 {formatDay(d.dispatchDate, t.date, { year: true })}</span>
            {d.status === "cancelled" && <span className="font-semibold text-danger">{t.d.cancelled}</span>}
          </div>
          {d.lines.map((l, i) => (
            <div key={i} className="flex justify-between text-lg">
              <span>{l.itemName}</span>
              <span className="font-bold tabular-nums">
                {formatQty(l.quantity)} {l.unit}
              </span>
            </div>
          ))}
          <p className="text-sm text-ink-muted">{[d.takenBy && `${t.e.takenBy}: ${d.takenBy}`, d.transport && `${t.e.transport}: ${d.transport}`, d.lrNumber && `LR ${d.lrNumber}`].filter(Boolean).join(" · ")}</p>
          {d.notes && <p className="rounded-lg bg-sunken p-2 text-sm">📝 {d.notes}</p>}
        </div>

        {bill ? (
          <Link href={`/bills/${bill.id}`} className="flex items-center justify-between rounded-card bg-surface p-4 shadow-card">
            <span className="font-semibold">
              🧾 {t.b.bill} {bill.number}
              {bill.status === "cancelled" && <span className="text-danger"> · {t.b.cancelled}</span>}
            </span>
            <span className="num font-bold">{formatRupees(bill.total)}</span>
          </Link>
        ) : (
          canMakeBills(ctx) &&
          d.status === "active" && (
            <ButtonLink variant="primary" size="lg" block icon="bill" href={`/bills/new?dispatch=${id}`}>
              {t.b.makeBill}
            </ButtonLink>
          )
        )}

        {d.status === "active" && (
          <div className="space-y-2">
            <h2 className="font-semibold text-ink-muted">{t.d.countedAgainst}</h2>
            {d.goesTo.map((g, i) => (
              <Link key={i} href={`/orders/${g.orderId}`} className="flex justify-between rounded-control bg-surface p-3 shadow-card">
                <span>
                  {t.d.orderOf} {formatDay(g.orderDate, t.date, { year: true })}
                </span>
                <span className="tabular-nums">
                  {lineOf(g.itemId, g.unitCode)?.itemName} {formatQty(g.quantity)} {lineOf(g.itemId, g.unitCode)?.unit}
                </span>
              </Link>
            ))}
            {d.unmatched > 0 && (
              <p className="rounded-control bg-status-pending-bg p-3 text-status-pending">
                {formatQty(d.unmatched)} {t.d.unmatched}
              </p>
            )}
          </div>
        )}

        {d.canChange && (
          <div className="flex flex-wrap items-start gap-2">
            <Link href={`/dispatches/${id}/edit?back=/dispatches/${id}`} className="rounded-control border-2 border-line-strong px-5 py-3 font-semibold">
              {t.e.edit}
            </Link>
            <CancelButton t={t} url={`/api/dispatches/${id}/cancel`} baseRev={d.rev} label={t.o.cancelDispatch} confirmText={t.o.cancelDispatchConfirm} />
          </div>
        )}

        <h2 className="font-semibold text-ink-muted">{t.d.history}</h2>
        <ol className="space-y-1 text-sm text-ink-muted">
          {d.history.map((h) => (
            <li key={h.rev}>
              {h.rev === 1 ? t.d.created : h.status === "cancelled" ? t.d.cancelled : t.d.corrected} · {h.by} · {formatDateTimeIST(h.at, t.date)}
              {h.reason && <span className="text-ink-subtle"> · “{h.reason}”</span>}
            </li>
          ))}
        </ol>
      </main>
    </>
  );
}
