"use client";

import "./globals.css";
import { EmptyState } from "@/components/ui/feedback";
import { Button, buttonClass } from "@/components/ui/button";
import { Icon } from "@/components/ui/icons";

/**
 * The whole app couldn't load (e.g. the database is down). It replaces the
 * root layout, so nothing is known about the person: both languages are shown.
 */
export default function GlobalError({ error, retry }: { error: unknown; retry: () => void }) {
  const digest = (error as { digest?: string } | null)?.digest;
  return (
    <html lang="hi" className="h-full antialiased">
      <body className="flex min-h-full flex-col">
        <title>Godown</title>
        <main className="mx-auto flex w-full max-w-lg flex-1 flex-col justify-center px-4 py-8">
          <div role="alert">
            <EmptyState
              icon="alert"
              title={
                <>
                  यह स्क्रीन नहीं खुली
                  <span lang="en" className="block">
                    This screen couldn&apos;t open
                  </span>
                </>
              }
              hint={
                <>
                  फिर कोशिश करें। दोबारा ऐसा हो तो कुछ मिनट रुकें। सेव की हुई एंट्री सुरक्षित है।
                  <span lang="en" className="mt-1 block">
                    Try again. If it happens again, wait a few minutes. Entries already saved are safe.
                  </span>
                  {digest && (
                    <span className="mt-1 block">
                      कोड / Code: {digest}
                    </span>
                  )}
                </>
              }
              action={
                <div className="space-y-3">
                  <Button variant="primary" size="lg" block icon="undo" onClick={() => retry()}>
                    दोबारा कोशिश करें / Try again
                  </Button>
                  {/* eslint-disable-next-line @next/next/no-html-link-for-pages */}
                  <a href="/" className={buttonClass("secondary", "lg", true)}>
                    <Icon name="home" size={22} />
                    होम / Home
                  </a>
                </div>
              }
            />
          </div>
        </main>
      </body>
    </html>
  );
}
