# Spec: VAT rounding per line

<!-- forge:doc spec v1 -->

## Summary

The library rounds VAT once per invoice. The tax advisor needs it rounded per line.
This change rounds each line half up to 2 decimals and sums the lines.

Shape: features=1, areas=1, data=none, contract=none, component=no, ui=none, routes=no

## Non-goals

- Changing stored amounts of old invoices.

## Requirements

### R-001 VAT is rounded per line
source: D-001, BR-015
user-visible: yes
Signals: none (a pure calculation, no new event)
- AC-001.1 [calc]: Given an invoice with several lines, when the VAT is computed, then VAT is rounded per line, half up, to 2 decimals. Example: rows BR-015.1-3.
- AC-001.2 [fail]: Given a line with a negative net amount, when the VAT is computed, then the call stops and names the invoice.

## Rule changes

- BR-015 changed

## Rules by example

<!-- forge:rule BR-015 calc -->
- net: 0..0 | 0.01..

| row | net | result | kind |
|---|---|---|---|
| BR-015.1 | 0 | VAT 0.00 | edge |
| BR-015.2 | 0.01 | VAT 0.00 (20% of 0.01 = 0.002) | edge |
| BR-015.3 | 0.03 | VAT 0.01 (0.006 half up) | edge |

## Abuse cases

| id | category | actor | scenario | end |
|---|---|---|---|---|
| AB-001 | value-tamper | user | n/a (the amounts come from stored invoices) | n/a |

## Assumptions

none

## Not yet specified

none

## Decisions

### Idea

Round VAT per line.

### Coverage

- goal: answered (D-001)
- main-flow: answered (D-001)
- errors: answered (D-001)
- out-of-scope: not relevant (one calculation only)

### Log

- D-001 rule decided 2026-12-06 round-1
  Q: How is VAT rounded? A: Per line, half up, 2 decimals.
  picked: recommended; basis: src/vat.js:4; check: verified; carrier: R-001, BR-015
  checked: domain BR-015 agrees; code src/vat.js:4 agrees

## Plan

### Design notes

none

### Coverage

| Covers | Level | Note |
|---|---|---|
| AC-001.1..2 | unit | |

### Verify commands

```forge-verify
task: ./dev check
milestone: ./dev check
final: ./dev verify
results: .dev/results/**/*.xml junit
```

### Tasks

- [ ] T-001 Round per line (files: src/**, tests/**)
