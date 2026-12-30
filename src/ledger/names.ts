/**
 * A firm's clients and items, which several parts of one screen need. React's
 * cache() reads each once per server-rendered page; outside a page render
 * (API routes, jobs, tests) it just calls through.
 */
import { cache } from "react";
import { eq } from "drizzle-orm";
import type { Db } from "@/db/types";
import { items, parties } from "@/db/schema";

export const firmParties = cache((db: Db, companyId: string) => db.select({ id: parties.id, name: parties.name }).from(parties).where(eq(parties.companyId, companyId)));

/** Takes the firm that holds the items (the stock firm). */
export const firmItems = cache((db: Db, stockId: string) => db.select().from(items).where(eq(items.companyId, stockId)));
