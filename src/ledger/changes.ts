/**
 * A mark that moves whenever something a firm's screens show is saved: every
 * change (orders, dispatches, stock, clients, items, team) writes an audit
 * row, in the firm itself or in a firm sharing its godown. Open screens check
 * the mark and reload only when it moves, so pages already visited can be
 * shown again instantly.
 *
 * It is asked often and the audit log only grows, so it never counts the whole
 * log: for each firm it reads the newest row and the rows just before it, both
 * straight from the (company_id, created_at) index. The count over that last
 * minute catches a save that was stamped before the newest one but finished
 * after it (rows are stamped when their transaction starts).
 */
import { sql } from "drizzle-orm";
import type { Db } from "@/db/types";
import { companies } from "@/db/schema";
import { stockOf, type Ctx } from "./service";

export async function changeMark(db: Db, ctx: Pick<Ctx, "companyId" | "stockId">): Promise<string> {
  const stockId = stockOf(ctx);
  // "companies"."id" is spelled out: drizzle drops the table name in a one-table select.
  const latest = sql<string>`(
    select concat(max(a.created_at), '/', count(*)) from audit_log a
    where a.company_id = "companies"."id" and a.created_at >= (
      select l.created_at from audit_log l where l.company_id = "companies"."id" order by l.created_at desc limit 1
    ) - interval '1 minute'
  )`;
  const firms = await db
    .select({ latest })
    .from(companies)
    .where(sql`${companies.id} = ${ctx.companyId} or ${companies.id} = ${stockId} or ${companies.stockCompanyId} = ${stockId}`)
    .orderBy(companies.id);
  return firms.map((f) => f.latest).join("|");
}
