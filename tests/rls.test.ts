import { describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import { freshDb } from "./helpers";

describe("row level security", () => {
  it("is on for every table, so Supabase's public Data API can't read or change anything", async () => {
    const db = await freshDb();
    const rows = (await db.execute(sql`select c.relname as name, c.relrowsecurity as rls from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' and c.relkind = 'r' order by 1`)) as unknown as
      | { rows: { name: string; rls: boolean }[] }
      | { name: string; rls: boolean }[];
    const tables = Array.isArray(rows) ? rows : rows.rows;
    expect(tables.length).toBeGreaterThan(30);
    // A new table needs its own migration line: ALTER TABLE … ENABLE ROW LEVEL SECURITY, plus the no_data_api policy (see 0014).
    expect(tables.filter((t) => !t.rls).map((t) => t.name)).toEqual([]);
  });

  it("the migration also closes the Data API roles where they exist (Supabase)", async () => {
    const db = await freshDb();
    // PGlite has no anon/authenticated roles: make them, re-run the migration's body, and check.
    for (const q of ["create role anon", "create role authenticated", "grant select, insert on all tables in schema public to anon, authenticated"]) await db.execute(sql.raw(q));
    const { readFileSync } = await import("node:fs");
    await db.execute(sql.raw(readFileSync("drizzle/0014_row_level_security.sql", "utf8")));
    const res = (await db.execute(
      sql`select count(*)::int as n from information_schema.role_table_grants where grantee in ('anon', 'authenticated') and table_schema = 'public'`,
    )) as unknown as { rows: { n: number }[] };
    expect(res.rows[0].n).toBe(0);
    const pol = (await db.execute(sql`select count(distinct tablename)::int as n from pg_policies where policyname = 'no_data_api' and schemaname = 'public'`)) as unknown as { rows: { n: number }[] };
    const all = (await db.execute(sql`select count(*)::int as n from pg_tables where schemaname = 'public'`)) as unknown as { rows: { n: number }[] };
    expect(pol.rows[0].n).toBe(all.rows[0].n);
  });
});
