# 0006. Name matching is deterministic; only exact matches auto-pick

- Status: Accepted
- Date: 2026-12 (recorded from existing code)

## Context
Parties and items are spoken in Hindi, Punjabi, Hinglish or English, spelt many ways.

## Decision
The AI returns names as heard; matching to parties/items is done in code (`src/extraction/matcher.ts`,
`src/lib/translit.ts`). Only an exact name or alias match is picked automatically; otherwise up to
3 sound-alike candidates are offered.

## Consequences
- Never silently attaches an entry to the wrong party.
- Aliases matter: onboarding should load common spellings.
