# 0008. Every row scoped by company; firms can share a godown

- Status: Accepted
- Date: 2026-12 (recorded from existing code)

## Context
Family businesses often run two or more firms (GST registrations) out of one godown.

## Decision
Every business table has `company_id`, and every query filters on it. A firm can point
`stock_company_id` at another firm to share its stock.

## Consequences
- Multi-tenant from day one; one deployment serves all customers.
- Stock code must always resolve the stock company, not the entry's company.
