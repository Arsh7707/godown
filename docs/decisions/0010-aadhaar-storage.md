# 0010. Aadhaar storage: last 4 digits or encrypted

- Status: Proposed
- Date: 2026-12-15

## Context
Parties can have an Aadhaar number stored in full (`parties.tax_id`, `tax_id_type = 'aadhaar'`),
masked only on display (`src/lib/india.ts`). The UI/UX checklist says both "last 4 only" (PRIV-01)
and "encrypt at rest" (PRIV-02).

## Options
1. Store only the last 4 digits. Simplest, lowest risk; can't print the full number on bills.
2. Encrypt the full number at rest, owner-only reveal, log every reveal.

## Decision
Pending the legal check (Notion → Business tasks). Implementation: Linear GOD-7.
