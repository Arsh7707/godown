"use client";

import { messages } from "@/i18n/messages";
import { useOnline } from "@/client/use-online";
import { Icon } from "./ui/icons";

/** Strip in the top bar of every screen while there is no internet. */
export function OfflineNote() {
  const online = useOnline();
  if (online) return null;
  // Only ever drawn in the browser, so the page's own language is there to read.
  const t = messages(document.documentElement.lang);
  return (
    <p role="status" className="bg-ink px-4 py-2 text-sm text-ink-inverse">
      <span className="mx-auto flex max-w-lg items-start gap-2">
        <Icon name="wifiOff" size={18} className="mt-0.5 shrink-0" />
        {t.offlineNote}
      </span>
    </p>
  );
}
