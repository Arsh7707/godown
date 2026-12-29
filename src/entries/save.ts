import "server-only";
import { db } from "@/db/client";
import type { SessionUser } from "@/auth/login";
import { buildShareWith, saveEntryWith, type SaveBody } from "./save-core";
import type { Channel } from "@/ledger/service";

export type { SaveBody } from "./save-core";

export async function saveEntry(user: SessionUser, kind: "order" | "dispatch", b: SaveBody, opts: { channel?: Channel } = {}) {
  const { result, share } = await saveEntryWith(db, user, kind, b, opts);
  return { result, share: { text: share.text, url: share.url } };
}

/** Share line for a party's entry, with balances as they are now. */
export async function buildShare(user: SessionUser, kind: "order" | "dispatch", partyId: string, entryLines: { itemId: string; quantity: string; unit?: string | null }[]) {
  const { text, url } = await buildShareWith(db, user, kind, partyId, entryLines);
  return { text, url };
}
