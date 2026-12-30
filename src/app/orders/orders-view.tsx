"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { messages, type Lang } from "@/i18n/messages";
import type { OrderFilter, OrderPage } from "@/ledger/queries";
import { getJson, NetworkError } from "@/client/api";
import { ORDERS_PER_PAGE } from "@/lib/paging";
import { errorText } from "@/components/entry/entry-form";
import { OrderRow } from "@/components/order-bits";
import { Chips, SearchInput } from "@/components/ui/field";
import { EmptyState, LoadError, NoMatch } from "@/components/ui/feedback";
import { ActionBar, Page } from "@/components/ui/screen";
import { Button, ButtonLink } from "@/components/ui/button";
import { Icon } from "@/components/ui/icons";

/**
 * Orders a page at a time, open ones first by default; pending balance is the
 * big number on each row. The filter and search run on the server, over every
 * order.
 */
export function OrdersView({ lang, firstPage, canEnter }: { lang: Lang; firstPage: OrderPage; canEnter: boolean }) {
  const t = messages(lang);
  const [filter, setFilter] = useState<OrderFilter>("open");
  const [q, setQ] = useState("");
  /** What is on screen: may trail `filter` and `q` while the next answer is on its way. */
  const [page, setPage] = useState(firstPage);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  /** Goes up on "Try again". */
  const [attempt, setAttempt] = useState(0);
  const seq = useRef(0);
  const shownCount = useRef(firstPage.orders.length);
  const asked = useRef({ filter, q });
  useEffect(() => {
    shownCount.current = page.orders.length;
  }, [page]);

  const itemId = firstPage.itemId;
  const load = useCallback(
    async (params: { offset?: number; limit?: number }) => {
      const my = ++seq.current;
      setBusy(true);
      setErr(null);
      const query = new URLSearchParams({ filter, q });
      if (itemId) query.set("item", itemId);
      for (const [k, v] of Object.entries(params)) query.set(k, String(v));
      try {
        const r = await getJson<{ page: OrderPage }>(`/api/orders?${query}`);
        if (my !== seq.current) return;
        if (!r.ok) return setErr(errorText(t, r.code));
        // A later page adds to what is shown (skipping any that moved down as new orders came in).
        setPage((old) => {
          if (!params.offset) return r.page;
          const have = new Set(old.orders.map((o) => o.orderId));
          return { ...r.page, orders: [...old.orders, ...r.page.orders.filter((o) => !have.has(o.orderId))] };
        });
      } catch (e) {
        if (my === seq.current) setErr(e instanceof NetworkError ? t.err.NETWORK : t.err.UNKNOWN);
      } finally {
        if (my === seq.current) setBusy(false);
      }
    },
    [filter, q, itemId, t],
  );

  // The server rendered the first page; ask again when the filter or search changes, or the screen is refreshed.
  const rendered = useRef(firstPage);
  useEffect(() => {
    const newFilter = asked.current.filter !== filter || asked.current.q !== q;
    if (!newFilter && !attempt && rendered.current === firstPage) return;
    const id = setTimeout(
      () => {
        asked.current = { filter, q };
        rendered.current = firstPage;
        // A refresh keeps as many rows as were showing.
        void load({ limit: newFilter ? ORDERS_PER_PAGE : Math.max(ORDERS_PER_PAGE, shownCount.current) });
      },
      newFilter ? 200 : 0,
    );
    return () => clearTimeout(id);
  }, [filter, q, firstPage, attempt, load]);

  const { orders: shown, counts, itemName, nextOffset } = page;

  // Nothing under this filter: with no orders at all, or no open ones, the next step is a new order.
  const offerNew = canEnter && !shown.length && !page.q && (page.filter === "open" || !counts.all);
  const newOrder = (
    <ButtonLink href="/order/new" variant="primary" size="lg" block icon="plus">
      {t.newOrder}
    </ButtonLink>
  );

  return (
    <Page>
      {itemName && (
        <div className="flex items-center justify-between gap-3 rounded-card bg-brand-soft px-4 py-2 text-brand-strong">
          <span className="font-semibold break-words">
            {t.ui.orders.forItem} {itemName}
          </span>
          <Link href="/orders" className="flex min-h-12 shrink-0 items-center gap-1 font-semibold underline">
            <Icon name="close" size={18} />
            {t.ui.orders.clear}
          </Link>
        </div>
      )}
      <SearchInput value={q} onChange={(e) => setQ(e.target.value)} placeholder={t.ui.orders.search} aria-label={t.ui.orders.search} />
      <Chips
        label={t.ui.orders.filter}
        value={filter}
        onChange={setFilter}
        options={(["open", "done", "cancelled", "all"] as const).map((f) => ({ value: f, label: `${t.ui.orders[f]} · ${counts[f]}` }))}
      />
      {err && <LoadError t={t} text={err} onRetry={() => setAttempt((n) => n + 1)} />}
      <div aria-busy={busy} className={`space-y-3 ${busy ? "opacity-60" : ""}`}>
        {shown.length ? (
          <ul className="space-y-3">
            {shown.map((o) => (
              <li key={o.orderId}>
                <OrderRow t={t} o={o} />
              </li>
            ))}
          </ul>
        ) : page.q || (!offerNew && counts.all > 0) ? (
          <NoMatch
            t={t}
            onClear={() => {
              setQ("");
              setFilter("all");
            }}
          />
        ) : (
          <EmptyState icon="orders" title={t.ui.orders.none} hint={page.filter === "open" ? t.p.nothingPending : t.ui.orders.noneHint} action={offerNew && newOrder} />
        )}
        {nextOffset !== null && (
          <Button variant="secondary" size="lg" block disabled={busy} onClick={() => void load({ offset: nextOffset })}>
            {t.ui.orders.loadMore}
          </Button>
        )}
      </div>
      {/* One New order button at a time: in the empty list, or pinned at the bottom. */}
      {canEnter && !offerNew && <ActionBar>{newOrder}</ActionBar>}
    </Page>
  );
}
