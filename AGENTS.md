<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->

# Godown: notes for coding agents

Phone-first PWA for small Indian textile manufacturers and wholesalers. It tracks
orders -> dispatches -> stock -> bills. People enter data by slip photo, voice note
(Hindi, Punjabi, Hinglish, English), typed text or a plain form. Users are on cheap
Android phones, often on 2G or no signal, so the app must keep working offline.

Stack: Next.js 16 App Router (`src/proxy.ts` replaces middleware), React 19, TypeScript,
Tailwind 4, Postgres (Supabase) + Drizzle, Claude + Sarvam for reading inputs, Vercel.

## Commands

| What | Command |
|---|---|
| Everything the push hook runs (types, lint, tests) | `npm run check` |
| Unit + database tests (in-memory Postgres via PGlite, no setup) | `npm test`, or `npx vitest run tests/<file>.test.ts` |
| Types only | `npm run typecheck` (runs `next typegen` first) |
| Lint | `npm run lint` |
| Browser tests (needs a local `godown_e2e` database, see TESTING.md) | `npm run test:e2e` |
| More random histories | `npm run test:deep` |
| AI reading eval on `fixtures/` (spends real API credit) | `npm run eval:fixtures` |
| Real Claude calls (needs keys) | `npm run test:live` |
| New migration after editing `src/db/schema.ts` | `npm run db:generate` |

Tests need no `.env` file; vitest sets a dummy `SESSION_SECRET`. Never read or print
`.env.local`. Anything that spends money (eval, live tests) needs the owner's say-so.

## Rules the code must never break

1. **Append-only ledger.** Orders, dispatches, stock movements and bills are never
   updated in place or deleted; a correction is a new revision/version. Never add a
   stored balance, pending or stock column: derive it from the ledger.
2. **AI output is a draft.** Nothing read from a photo, voice note or message is saved
   until a person has seen it in the form and pressed Save. `/api/extract` only
   returns a draft; saving goes through `/api/orders`, `/api/dispatches`, `/api/stock`.
3. **No unit conversion.** Quantities are saved in the unit said (pcs, nag, dabba, bora,
   thaan, meter). Never convert between units; group by item *and* unit.
4. **Every query is scoped by `company_id`.** Every business table carries it. Take it
   from the session (`user.companyId`, or `user.stockId` for items/stock shared across
   firms), never from the request body.
5. **Saves are idempotent on `captureId`** (`entryCaptureId` in save bodies). The outbox
   resends after timeouts and across deploys; the same id must never save twice.

Also: dates are Asia/Kolkata (`src/lib/dates.ts`); quantities are exact decimals held as
centi-units (`src/lib/qty.ts`), never floats; user-facing text is in English and Hindi
(`src/i18n/messages.ts`, both languages for every string).

These come from `docs/architecture.md` and `docs/decisions/` (ADRs), which are not on
`main` yet; until they are, this list is the reference.

## Where things live

| Folder | Job |
|---|---|
| `src/app/` | Screens (`page.tsx`) and API route handlers (`src/app/api/**/route.ts`) |
| `src/ledger/` | Orders, dispatches, revisions, FIFO allocation, history, unmatched dispatches |
| `src/stock/` | Stock from movements; a firm can share another firm's godown |
| `src/billing/` | Tax-invoice bills from dispatches, numbering per firm |
| `src/extraction/` | AI reading pipeline, model routing, deterministic name matching |
| `src/entries/` | Save path shared by entry types, share text, AI usage and cost (`usage.ts`) |
| `src/masters/` | Firms, parties, items and their aliases |
| `src/auth/` | OTP login (WhatsApp in production), sessions, roles |
| `src/notify/` | Push, daily digest, reminders |
| `src/import/` | Spreadsheet import of parties and items |
| `src/client/` | Browser only: `api.ts` (fetch with timeouts), `outbox.ts` (IndexedDB queue), `retry.ts` |
| `src/contracts/` | zod request schemas shared by screens and routes |
| `src/lib/` | Dates, units, quantities, Indian formats, `api.ts` (route helpers), `route.ts`, `ai-prices.ts` |
| `src/db/schema.ts`, `drizzle/` | Schema and SQL migrations |
| `public/sw.js` | Service worker (page copies for offline, push) |
| `tests/` | Vitest; `tests/helpers.ts` has `freshDb()` and `makeCompany()` |
| `e2e/`, `smoke/` | Playwright: browser tests, read-only live-site checks |
| `fixtures/` | Sample slips / messages with expected readings for the eval |

## Conventions

- **Mutations are route handlers, not Server Actions.** The offline outbox stores a
  request and replays it later, possibly after a new deploy; Server Action ids change
  per build, a URL and a JSON body don't. Keep request bodies backward compatible
  (old queued entries must still be accepted).
- **zod at the boundaries.** New or touched JSON routes check their body with a schema
  from `src/contracts/` via `userRoute(schema, handler)` (`src/lib/api.ts`, built on
  `route()` in `src/lib/route.ts`): bad input answers 400 with field errors, and a
  TypeError is a bug (500), not bad input. Older routes still use `withUser` +
  `readJson`. Use `z.looseObject` for bodies the outbox sends, so unknown fields pass.
  AI output is checked with zod too (`src/extraction/schema.ts`).
- **Services take `db` as their first argument** (`createOrder(db, ctx, input)`), with no
  Next.js imports, so tests call them directly against PGlite. Route handlers stay
  thin: auth, parse, call a service, shape the response.
- Rule violations are `LedgerError` with a stable code; the client shows the matching
  message from `messages.ts`. Add a message in both languages for a new code.
- Client code calls the API through `src/client/api.ts` (`postJson`, `getJson`,
  `upload`), never bare `fetch`, so timeouts, firm checks and retry marking apply.
- Claude model ids come from env (`EXTRACTION_MODEL_SIMPLE` / `_COMPLEX`); prices for
  cost tracking are in `src/lib/ai-prices.ts`. Add a model there when it is adopted.
- Comments explain why, in plain words. Match the surrounding style.

## Definition of done

- `npm run check` passes: typecheck, lint (no new warnings) and all vitest tests.
- New behaviour has a test; a bug fix has a test that fails without the fix. Database
  behaviour is tested against PGlite (`freshDb()`), not mocks.
- Screens: works at 360 px wide, in English and Hindi, and offline where it already did;
  run the relevant `e2e/` spec if you changed a screen.
- Schema changes come with a new generated migration. **Never edit a migration after
  it is committed**; write a new one.
- No secrets in code, logs or commit messages; the repository is public.
