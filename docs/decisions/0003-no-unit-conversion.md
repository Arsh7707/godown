# 0003. Units are never converted

- Status: Accepted (open question in Notion: does the pilot need conversion?)
- Date: 2026-12 (recorded from existing code)

## Context
Textile goods move in pcs, bora, dabba, than, metres. Pack sizes vary by item and by party.

## Decision
Quantities keep the unit they were entered in (`src/lib/units.ts`). An order in dabba is only
filled by dispatches in dabba; stock is kept per unit.

## Consequences
- A wrong conversion factor can never corrupt stock.
- "2 dabba sent" doesn't reduce a "24 pcs" order. Revisit only if the pilot shows real confusion;
  conversion would touch FIFO, stock and reports.
