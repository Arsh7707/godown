/**
 * Matching WhatsApp message ids that are written differently.
 *
 * Periskope (WhatsApp Web) writes a message id as
 * `<fromMe>_<chat>_<core>` or, in a group, `<fromMe>_<chat>_<core>_<sender>`.
 * The `true`/`false` at the front depends on who is looking: the bot's own
 * read-back is `true_…` when sent, but a member's reply quotes it as
 * `false_…`, and a delivery update may carry yet another form, or only the
 * core (Periskope's `unique_id`). The core is the one part that never
 * changes, so ids are matched on it. Meta's ids (`wamid.…`) have no such
 * parts and match only exactly.
 */
import { eq, like, or, type SQL } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";

const SERIALIZED = /^(?:true|false)_[^_]+_([^_]+)(?:_.+)?$/;

/** The part of a message id that is the same however it is written. */
export function waIdCore(id: string): string {
  return SERIALIZED.exec(id)?.[1] ?? id;
}

/** Whether two ids name the same message. */
export function sameWaId(a: string | null | undefined, b: string | null | undefined): boolean {
  return !!a && !!b && waIdCore(a) === waIdCore(b);
}

const escapeLike = (s: string) => s.replace(/[\\%_]/g, (c) => `\\${c}`);

/** A condition: this column holds the same message as `id`, written any of these ways. */
export function waIdMatches(column: AnyPgColumn, id: string): SQL {
  const core = waIdCore(id);
  // Too short to be a real WhatsApp core: exact matches only, so "1" never matches "…_1".
  if (core.length < 8) return eq(column, id);
  const c = escapeLike(core);
  return or(eq(column, id), eq(column, core), like(column, `%\\_${c}`), like(column, `%\\_${c}\\_%`))!;
}
