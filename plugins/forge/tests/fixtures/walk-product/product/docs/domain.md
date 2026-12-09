# Domain

<!-- forge:doc domain v1 -->

## Glossary

- invoice: a bill sent to a customer (code: lines; also: bill)
- line: one position of an invoice with a net amount (code: line.net)

## Rules

### Area: invoicing

- BR-015 [money] VAT is rounded per line, half up, to 2 decimals.
  status: confirmed (D-001, 2026-12-05); source: code src/vat.js:4; area: invoicing
