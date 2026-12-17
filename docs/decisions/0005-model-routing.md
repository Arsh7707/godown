# 0005. Haiku first, escalate to Sonnet; Sonnet for photos

- Status: Accepted
- Date: 2026-12 (recorded from existing code)

## Context
Most entries are short text or voice; photos of handwritten slips are hard. AI cost decides pricing.

## Decision
Text and voice transcripts (Sarvam speech-to-text) go to Haiku; if it leaves fields unreadable the
entry escalates to Sonnet. Photos go straight to Sonnet (`src/extraction/routing.ts`). Every call is
logged in `ai_usage` with estimated cost, and a daily per-firm limit stops runaway spend.

## Consequences
- Low average cost per entry; cost per firm is measurable.
- Two prompts/paths to keep in step when the schema changes.
