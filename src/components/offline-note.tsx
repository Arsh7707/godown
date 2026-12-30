"use client";

import { useMessages } from "@/i18n/provider";
import { useOnline } from "@/client/use-online";
import { Icon } from "./ui/icons";

/** Strip in the top bar of every screen while there is no internet. */
export function OfflineNote() {
  const online = useOnline();
  const { t } = useMessages();
  if (online) return null;
  return (
    <p role="status" className="bg-ink px-4 py-2 text-sm text-ink-inverse">
      <span className="mx-auto flex max-w-lg items-start gap-2">
        <Icon name="wifiOff" size={18} className="mt-0.5 shrink-0" />
        {t.offlineNote}
      </span>
    </p>
  );
}
