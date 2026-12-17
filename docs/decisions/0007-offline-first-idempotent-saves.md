# 0007. Offline outbox with idempotent capture IDs

- Status: Accepted
- Date: 2026-12 (recorded from existing code)

## Context
Godowns have patchy signal; staff must be able to enter data anyway.

## Decision
Saves go through an IndexedDB outbox on the phone (`src/client/outbox.ts`) and carry a `captureId`.
The server treats a repeated `captureId` as the same entry. Dates are checked on the server in IST.

## Consequences
- Retries and flaky connections never create duplicates.
- Two people editing the same order offline is not yet handled by an explicit conflict rule.
