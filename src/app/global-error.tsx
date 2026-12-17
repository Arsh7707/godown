"use client";

import "./globals.css";
import { messages } from "@/i18n/messages";
import { EmptyState } from "@/components/ui/feedback";
import { Button, buttonClass } from "@/components/ui/button";
import { Icon } from "@/components/ui/icons";

const hi = messages("hi");
const en = messages("en");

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
                  {hi.crash.title}
                  <span lang="en" className="block">
                    {en.crash.title}
                  </span>
                </>
              }
              hint={
                <>
                  {hi.crash.hint}
                  <span lang="en" className="mt-1 block">
                    {en.crash.hint}
                  </span>
                  {digest && (
                    <span className="mt-1 block">
                      {hi.crash.code} / {en.crash.code}: {digest}
                    </span>
                  )}
                </>
              }
              action={
                <div className="space-y-3">
                  <Button variant="primary" size="lg" block icon="undo" onClick={() => retry()}>
                    {hi.e.tryAgain} / {en.e.tryAgain}
                  </Button>
                  {/* eslint-disable-next-line @next/next/no-html-link-for-pages */}
                  <a href="/" className={buttonClass("secondary", "lg", true)}>
                    <Icon name="home" size={22} />
                    {hi.e.home} / {en.e.home}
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
