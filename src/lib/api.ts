import "server-only";
import { NextResponse } from "next/server";
import { headers } from "next/headers";
import { LedgerError } from "@/lib/errors";
import { currentUser } from "@/auth/session";
import type { SessionUser } from "@/auth/login";
import type { z } from "zod";
import { route } from "@/lib/route";

export const json = (body: unknown, status = 200) => NextResponse.json(body, { status });
export const fail = (code: string, status = 400, extra: Record<string, unknown> = {}) => json({ ok: false, code, ...extra }, status);

/**
 * The request's JSON body as an object; {} when it is missing, not JSON, or
 * not an object (null, a list, a number), so handlers can read fields safely.
 */
export async function readJson<T extends object = Record<string, unknown>>(req: Request): Promise<Partial<T>> {
  const b: unknown = await req.json().catch(() => null);
  return b && typeof b === "object" && !Array.isArray(b) ? (b as Partial<T>) : {};
}

/** Postgres error code of a failed query, through drizzle's wrapper. */
function pgCode(e: unknown): string | undefined {
  const x = e as { code?: unknown; cause?: { code?: unknown } } | null;
  const code = x?.cause?.code ?? x?.code;
  return typeof code === "string" ? code : undefined;
}

/** Header the app sends with the firm its screen was opened in (see client/api.ts). */
export const FIRM_HEADER = "x-godown-firm";

/**
 * The logged-in user, or the response to send instead: 401 when logged out,
 * 409 when the request was made from a screen of another firm (the login
 * switched firm since, e.g. in another window), so nothing is saved into the wrong firm.
 */
export async function requireUser(): Promise<SessionUser | Response> {
  const user = await currentUser();
  if (!user) return fail("UNAUTHENTICATED", 401);
  const firm = (await headers()).get(FIRM_HEADER);
  if (firm && firm !== user.companyId) return fail("FIRM_CHANGED", 409, { firm: user.companyId, firmName: user.companyName });
  return user;
}

/** Ledger rule violations become 4xx with their code; values the database can't read become 400/422. Null for anything else. */
export function knownError(e: unknown): Response | null {
  if (e instanceof LedgerError) return fail(e.code, e.code === "FORBIDDEN" || e.code === "NOT_OWN_ENTRY" || e.code === "EDIT_WINDOW_CLOSED" ? 403 : 422, { message: e.message, details: e.details });
  // A malformed id or value the database can't read (e.g. "abc" for a record id): nothing of ours matches it.
  if (pgCode(e) === "22P02") return fail("INVALID_INPUT", 400);
  if (pgCode(e) === "22003") return fail("INVALID_QTY", 422);
  return null;
}

/** Runs an API handler for a logged-in user (see requireUser); known errors become 4xx with their code. */
export async function withUser(fn: (user: SessionUser) => Promise<Response>): Promise<Response> {
  const user = await requireUser();
  if (user instanceof Response) return user;
  try {
    return await fn(user);
  } catch (e) {
    const known = knownError(e);
    if (known) return known;
    // Handlers without a schema read fields unchecked, so a field of the wrong type (a list where
    // a name goes) fails on first use. The screens never send that; answer it as bad input, but log it.
    if (e instanceof TypeError) {
      console.error("bad request body", e);
      return fail("INVALID_INPUT", 400);
    }
    throw e;
  }
}

/**
 * A JSON POST handler for a logged-in user with the body checked against
 * `schema` (see lib/route.ts). Unlike withUser, a TypeError is not taken for
 * bad input: the body was already checked, so it is a bug and answers 500.
 */
export function userRoute<S extends z.ZodType>(schema: S, handler: (args: { body: z.output<S>; user: SessionUser; req: Request }) => Promise<Response>) {
  return route({ schema, context: () => requireUser(), onError: knownError }, ({ body, ctx, req }) => handler({ body, user: ctx, req }));
}
