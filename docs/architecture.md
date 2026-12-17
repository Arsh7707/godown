# Godown architecture

Godown is a phone-first PWA for small Indian textile manufacturers and wholesalers.
It tracks **orders → dispatches → stock → bills**, and lets people enter data by
slip photo, voice note (Hindi, Punjabi, Hinglish, English), typed text or a plain form.

Why things are the way they are lives in [`decisions/`](decisions/). This page is the map.

## Stack

| Layer | Choice |
|---|---|
| App | Next.js 16 (App Router; `src/proxy.ts` replaces middleware), React 19, TypeScript, Tailwind 4 |
| Data | Postgres on Supabase, Drizzle ORM, migrations in `drizzle/` |
| AI reading | Claude (Haiku for text/voice, Sonnet for photos and escalation), Sarvam speech-to-text |
| Hosting | Vercel (`bom1`), crons in `vercel.json` |
| Phone | PWA, service worker `public/sw.js`, IndexedDB outbox, Web Push |
| Tests | Vitest + PGlite, fast-check, Playwright (360 px, Chrome + Safari), axe, Stryker |

## Request flow (an entry)

```
Entry screen (components/entry/entry-screen.tsx)
  → /api/uploads            store photo / voice note
  → /api/extract            AI reads it → draft only, nothing saved
  → person checks the form
  → /api/orders | /api/dispatches
  → entries/save.ts
  → ledger/service.ts       one transaction + audit row, per-firm advisory lock
  → notify/hooks.ts         push notifications
  → /api/changes            other open screens refresh
```

Offline: the phone queues the save in `client/outbox.ts` with a `captureId`; the server
treats a repeated `captureId` as the same entry, so retries never duplicate.

## Modules

| Folder | Job |
|---|---|
| `src/ledger/` | Orders, dispatches, revisions, FIFO allocation, history, unmatched dispatches |
| `src/stock/` | Stock computed from movements; shared godown across firms |
| `src/billing/` | Tax-invoice bills from dispatches, numbering per firm |
| `src/extraction/` | AI reading pipeline, model routing, deterministic name matching, "change" requests |
| `src/entries/` | Save path shared by all entry types, share text, AI usage limits |
| `src/masters/` | Firms, parties, items and their aliases |
| `src/auth/` | OTP login (WhatsApp in production), sessions, roles |
| `src/notify/` | Push, daily digest and stock-keeper reminders |
| `src/import/` | Spreadsheet import of parties and items |
| `src/client/` | Browser-side: outbox, local catalog cache, media capture |
| `src/i18n/` | English + Hindi strings (`messages.ts`) |
| `src/lib/` | Dates (IST), units, quantities, Indian formats, transliteration |

## Data model (one line each)

- `companies`: a firm. `stock_company_id` points at the firm whose godown it shares.
- `users`, `sessions`, `otp_challenges`: people, roles (owner / staff / viewer, plus supervisor and stock-keeper flags), login.
- `parties`, `party_aliases`, `items`, `item_aliases`: customers and products, with the other names people use for them.
- `orders` → `order_revisions` → `order_lines` → `order_line_versions`: an order and every change to it.
- `dispatches` → `dispatch_revisions` → `dispatch_lines`: goods sent, and every change.
- `allocations`: which dispatch line filled which order line (FIFO).
- `stock_movements`, `stock_alert_state`: stock in/out; levels are summed, never stored.
- `bills` → `bill_revisions` → `bill_lines`, `bill_counters`: invoices and their numbering.
- `captures`, `attachments`, `ai_usage`: raw inputs, files, and AI cost per firm.
- `audit_log`: who changed what.
- `push_subscriptions`: phones to notify.

Every business table carries `company_id`.

## Rules the code must never break

1. Never add a stored balance or stock column. Derive it from the ledger. ([0001](decisions/0001-append-only-ledger.md))
2. Never save what the AI read without a person confirming. ([0004](decisions/0004-ai-drafts-need-confirmation.md))
3. Never convert units. ([0003](decisions/0003-no-unit-conversion.md))
4. Every query is scoped by `company_id`. ([0008](decisions/0008-company-scoped-multi-tenancy.md))
5. Every save is idempotent on `captureId`. ([0007](decisions/0007-offline-first-idempotent-saves.md))
