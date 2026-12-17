# 0001. Append-only ledger; balances and stock are computed

- Status: Accepted
- Date: 2026-12 (recorded from existing code)

## Context
Traders need to trust pending balances and stock, and see who changed what when an entry was wrong.

## Decision
Orders, dispatches and bills are a header plus revisions. A correction is a new revision, never an
update in place. Pending balances and stock levels are always computed from lines, allocations and
stock movements (`src/ledger/state.ts`, `src/stock/service.ts`). Writes for a firm take a
transaction-scoped advisory lock (`pg_advisory_xact_lock` in `src/ledger/service.ts`).

## Consequences
- Full history and audit for free; corrections never lose data.
- No stored balance/stock columns, ever. Reports may need caching later if they get slow.
- Concurrent dispatches for one firm are serialised, so they can't over-allocate.
