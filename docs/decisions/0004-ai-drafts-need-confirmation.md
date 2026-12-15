# 0004. AI output is a draft until a person confirms

- Status: Accepted
- Date: 2026-12 (recorded from existing code)

## Context
Reading handwritten slips and voice notes is error-prone, and a wrong entry corrupts balances.

## Decision
`/api/extract` only produces a draft. Output is validated against a Zod schema; the person reviews
the form and saves through the normal path (`/api/orders`, `/api/dispatches`).

## Consequences
- The ledger only ever contains confirmed data.
- Any future channel (e.g. WhatsApp) must keep a confirmation step.
