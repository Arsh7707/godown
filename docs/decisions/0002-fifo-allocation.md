# 0002. Dispatches fill orders FIFO by same item and unit

- Status: Accepted
- Date: 2026-12 (recorded from existing code)

## Context
A dispatch to a party often doesn't name which order it fills.

## Decision
Dispatch lines are allocated to that party's open order lines oldest first, matching item and unit
(`allocations` table). Dispatches with nothing to fill show up as "unmatched".

## Consequences
- Predictable, no manual allocation. Partial dispatches (5 + 5 + 4 of 20) work naturally.
- Can't direct a dispatch at a specific newer order without editing.
