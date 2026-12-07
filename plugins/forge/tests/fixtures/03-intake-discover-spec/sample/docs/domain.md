# Domain

<!-- forge:doc domain v1 -->

## Glossary

- invoice: a bill sent to a customer (code: Invoice, tblInvoice; also: bill)
- voided: an issued invoice that was cancelled (code: InvoiceStatus.Voided; also: cancelled, storno)
- branch office: an organisational unit that owns invoices (code: Office; also: branch)

## Rules

### Area: invoicing

- BR-014 [state] Voided invoices are exported only when the user ticks "include voided". Drafts are never exported.
  status: confirmed (D-002, 2026-12-05); source: user; area: invoicing
- BR-015 [money] VAT is rounded per line, half up, to 2 decimals.
  status: confirmed (D-004, 2026-12-05); source: code src/Reports/ReportBuilder.cs:5; area: invoicing
- BR-016 [state] One export holds at most 10,000 invoices.
  status: confirmed (D-001, 2026-12-05); source: user; area: invoicing

### Area: permissions

- BR-017 [permissions, personal-data] An accountant exports only his own branch office; a manager exports all.
  status: confirmed (D-005, 2026-12-05); source: user; area: permissions
