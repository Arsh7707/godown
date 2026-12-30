import { db } from "@/db/client";
import { ctxFor, requireUser } from "@/auth/session";
import { orderPage } from "@/ledger/queries";
import { messages } from "@/i18n/messages";
import { AppHeader } from "@/components/app-header";
import { OrdersView } from "./orders-view";

export default async function OrdersPage({ searchParams }: PageProps<"/orders">) {
  const user = await requireUser();
  const t = messages(user.language);
  const sp = await searchParams;
  const one = (v: string | string[] | undefined) => (typeof v === "string" ? v : undefined);
  const itemId = one(sp.item);
  const firstPage = await orderPage(db, ctxFor(user), { itemId });
  return (
    <>
      <AppHeader companyName={user.companyName} userName={user.name} lang={user.language} title={t.ui.orders.title} />
      <OrdersView lang={user.language} firstPage={firstPage} canEnter={user.role !== "viewer"} />
    </>
  );
}
