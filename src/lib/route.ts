/**
 * A typed boundary for JSON route handlers: the body is checked against a zod
 * schema before the handler runs, and the handler gets it typed.
 *
 *   export const POST = route({ schema: OrderCreate, context: requireUser, onError: knownError },
 *     async ({ body, ctx }) => ...);
 *
 * - Bad input answers 400 `{ ok: false, code, fields }`, where `fields` maps
 *   each problem's path ("lines.0.quantity") to its messages. The code is
 *   INCOMPLETE when everything wrong is a missing or empty field, otherwise
 *   INVALID_INPUT.
 * - `context` runs first (login, firm check), so a logged-out request still
 *   gets its 401 whatever the body; a Response it returns is sent as-is.
 * - `onError` turns known errors (rule violations) into responses. Anything
 *   else is rethrown: once the body is checked, a TypeError is a bug in our
 *   code, and it should show up as one (500, logged) rather than as "bad input".
 *
 * Framework-free (plain Request/Response), so it can be tested directly.
 */
import type { z } from "zod";

export interface RouteOptions<S extends z.ZodType, C> {
  schema: S;
  context?: (req: Request) => Promise<C | Response>;
  onError?: (e: unknown) => Response | null | undefined;
}

export type FieldErrors = Record<string, string[]>;

export function fieldErrors(error: z.ZodError): FieldErrors {
  const out: FieldErrors = {};
  for (const issue of error.issues) {
    const key = issue.path.map(String).join(".");
    (out[key] ??= []).push(issue.message);
  }
  return out;
}

function valueAt(input: unknown, path: PropertyKey[]): unknown {
  let v = input;
  for (const k of path) {
    if (v === null || typeof v !== "object") return undefined;
    v = (v as Record<PropertyKey, unknown>)[k];
  }
  return v;
}

const missing = (v: unknown) => v === undefined || v === null || v === "" || (Array.isArray(v) && v.length === 0);

/** INCOMPLETE when every problem is a field left out or empty; INVALID_INPUT otherwise. */
export function invalidCode(error: z.ZodError, input: unknown): "INCOMPLETE" | "INVALID_INPUT" {
  return error.issues.every((i) => missing(valueAt(input, i.path))) ? "INCOMPLETE" : "INVALID_INPUT";
}

/** The JSON body as an object; {} when it is missing, not JSON, or not an object. */
async function readBody(req: Request): Promise<Record<string, unknown>> {
  const b: unknown = await req.json().catch(() => null);
  return b && typeof b === "object" && !Array.isArray(b) ? (b as Record<string, unknown>) : {};
}

export function route<S extends z.ZodType, C = undefined>(
  opts: RouteOptions<S, C>,
  handler: (args: { body: z.output<S>; ctx: C; req: Request }) => Promise<Response>,
): (req: Request) => Promise<Response> {
  return async (req) => {
    let ctx = undefined as C;
    if (opts.context) {
      const c = await opts.context(req);
      if (c instanceof Response) return c;
      ctx = c;
    }
    const input = await readBody(req);
    const parsed = opts.schema.safeParse(input);
    if (!parsed.success) {
      return Response.json({ ok: false, code: invalidCode(parsed.error, input), fields: fieldErrors(parsed.error) }, { status: 400 });
    }
    try {
      return await handler({ body: parsed.data, ctx, req });
    } catch (e) {
      const known = opts.onError?.(e);
      if (known) return known;
      throw e;
    }
  };
}
