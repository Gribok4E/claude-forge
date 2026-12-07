# Domain

<!-- forge:doc domain v1 -->

## Glossary

- invoice: a bill to one customer (code: Invoice)
- customer: the company that pays an invoice (code: Customer)
- total: net amount plus tax (code: Invoice.Total)
- rowVersion: a counter for concurrent edits (code: Invoice.RowVersion)

## Rules

### Area: invoices

- BR-004 [money] The total of an invoice is the net amount plus tax.
  status: confirmed (D-001, 2026-01-10); source: user; area: invoices
- BR-007 [state] Only a draft invoice can be sent or deleted.
  status: confirmed (D-002, 2026-01-10); source: user; area: invoices
