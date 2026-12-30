"use client";

import { createContext, useContext } from "react";
import type { Lang, Messages } from "./messages";

const MessageContext = createContext<{ lang: Lang; t: Messages } | null>(null);

export function MessagesProvider({ lang, t, children }: { lang: Lang; t: Messages; children: React.ReactNode }) {
  return <MessageContext value={{ lang, t }}>{children}</MessageContext>;
}

export function useMessages() {
  const value = useContext(MessageContext);
  if (!value) throw new Error("useMessages requires a MessagesProvider");
  return value;
}
