# Decision records

One short file per decision that shapes the code. Business and product decisions
live in Notion (Godown HQ → Decisions Log); anything that constrains how code is
written goes here too, so it is reviewed in PRs and versioned with the code.

New decision: copy `0000-template.md`, take the next number, open a PR.
To change a decision, add a new record that supersedes the old one; don't edit history.

| # | Decision | Status |
|---|---|---|
| [0001](0001-append-only-ledger.md) | Append-only ledger; balances and stock are computed | Accepted |
| [0002](0002-fifo-allocation.md) | Dispatches fill orders FIFO by same item and unit | Accepted |
| [0003](0003-no-unit-conversion.md) | Units are never converted | Accepted |
| [0004](0004-ai-drafts-need-confirmation.md) | AI output is a draft until a person confirms | Accepted |
| [0005](0005-model-routing.md) | Haiku first, escalate to Sonnet; Sonnet for photos | Accepted |
| [0006](0006-deterministic-name-matching.md) | Name matching is deterministic; only exact matches auto-pick | Accepted |
| [0007](0007-offline-first-idempotent-saves.md) | Offline outbox with idempotent capture IDs | Accepted |
| [0008](0008-company-scoped-multi-tenancy.md) | Every row scoped by company; firms can share a godown | Accepted |
| [0009](0009-hand-rolled-i18n.md) | Hand-rolled typed i18n (English + Hindi) | Accepted |
| [0010](0010-aadhaar-storage.md) | Aadhaar storage: last 4 or encrypted | Proposed |
