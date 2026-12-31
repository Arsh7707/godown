import { notFound } from "next/navigation";
import { requireUser } from "@/auth/session";
import { AppHeader } from "@/components/app-header";
import { isPlatformAdmin } from "@/whatsapp/runtime";
import { whatsappMode } from "@/whatsapp/meta";
import { AdminWhatsApp } from "./admin-view";

/** For the people running Godown (PLATFORM_ADMIN_PHONES), across firms. English only. */
export default async function AdminWhatsAppPage() {
  const user = await requireUser();
  if (!isPlatformAdmin(user)) notFound();
  return (
    <>
      <AppHeader companyName={user.companyName} userName={user.name} back="/" title="WhatsApp agent" />
      <AdminWhatsApp mode={whatsappMode()} currentFirm={user.companyId} />
    </>
  );
}
