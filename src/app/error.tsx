"use client";

import { usePathname } from "next/navigation";
import { messages } from "@/i18n/messages";
import { useOnline } from "@/client/use-online";
import { EmptyState } from "@/components/ui/feedback";
import { Button, buttonClass } from "@/components/ui/button";
import { Icon } from "@/components/ui/icons";

/** A screen that crashed or couldn't load: say so, try again, or go home. The tab bar stays. */
export default function ErrorScreen({ error, retry }: { error: unknown; retry: () => void }) {
  const online = useOnline();
  // A party looking at a bill link has no login, so no home to go to.
  const isPublic = usePathname().startsWith("/b/");
  const t = messages(typeof document === "undefined" ? null : document.documentElement.lang);
  const e = error as { name?: string; digest?: string } | null;
  return (
    <main className="mx-auto flex w-full max-w-lg flex-1 flex-col justify-center px-4 pt-[max(2rem,env(safe-area-inset-top))] pb-[calc(var(--tabbar-space)+2rem)]">
      <div role="alert">
        <EmptyState
          icon={online ? "alert" : "wifiOff"}
          title={online ? t.crash.title : t.err.NETWORK}
          hint={
            <>
              {!isPublic && t.crash.hint}
              {/* The same code is in the server log. */}
              {e?.digest && (
                <span className="mt-1 block">
                  {t.crash.code}: {e.digest}
                </span>
              )}
            </>
          }
          action={
            <div className="space-y-3">
              {/* Part of the app is missing after an update: only a full reload fetches the new one. */}
              <Button variant="primary" size="lg" block icon="undo" onClick={() => (e?.name === "ChunkLoadError" ? window.location.reload() : retry())}>
                {t.e.tryAgain}
              </Button>
              {!isPublic && (
                // A plain link on purpose: a full load also clears whatever broke in this one.
                // eslint-disable-next-line @next/next/no-html-link-for-pages
                <a href="/" className={buttonClass("secondary", "lg", true)}>
                  <Icon name="home" size={22} />
                  {t.e.home}
                </a>
              )}
            </div>
          }
        />
      </div>
    </main>
  );
}
