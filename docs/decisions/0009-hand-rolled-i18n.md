# 0009. Hand-rolled typed i18n (English + Hindi)

- Status: Accepted
- Date: 2026-12 (recorded from existing code)

## Context
Users mostly prefer Hindi; two languages, strings written by the founders.

## Decision
`src/i18n/messages.ts` holds an `en` object and a `hi` object typed as `typeof en`, so a missing
Hindi string fails the build. Screens call `messages(user.language)`.

## Consequences
- No dependency; compile-time completeness check.
- Both languages ship to the phone today (~25 KB gzipped). Tracked in Linear (GOD-11, GOD-12).
  Revisit with a library such as next-intl if more languages or outside translators arrive.
