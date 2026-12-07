# Spec: Invoice export to CSV

<!-- forge:doc spec v1 -->

## Summary

Accountants export the invoices of one month as a CSV file for the tax advisor.
Today they copy rows by hand from the monthly report. The export holds one row per invoice
with net, VAT and gross amounts. Voided invoices are left out unless the user asks for them.
A user sees only the invoices of his own branch office; a manager sees all offices.
Out of scope: PDF export, scheduled exports, e-mail delivery.

Shape: features=1; areas=2; data=none; contract=add; component=no; ui=existing; routes=yes

## Goals

- Replace the manual copy of the monthly report by one export action.
- The tax advisor can load the file without changes.

## Non-goals

- PDF or Excel output.
- Scheduled or e-mailed exports.

## Users

- Accountant: exports invoices of his own branch office.
- Manager: exports invoices of all branch offices.

## Requirements

### R-001 Export one month as CSV
source: D-001, FIN-1234
user-visible: yes
Signals: ok=export created (rows, office); fail=export failed (reason)
- AC-001.1: Given invoices exist for the month, when the accountant starts the export, then a CSV file with one row per invoice is downloaded.
- AC-001.2 [fail]: Given no invoice exists for the month, when the accountant starts the export, then the message "No invoices for this month" is shown and no file is created.
- AC-001.3 [limit]: Given more than 10,000 invoices match, when the export starts, then it is refused with the message "Too many invoices: narrow the period". Example: 10,000 -> file; 10,001 -> refused (rows BR-016.1-2).

### R-002 Voided invoices
source: D-002, BR-014
user-visible: yes
Signals: ok=export created (voided included yes/no); fail=none
- AC-002.1 [state]: Given a voided invoice in the month, when the export runs without "include voided", then the invoice is not in the file. Example: row BR-014.1.
- AC-002.2 [state]: Given a voided invoice in the month, when the export runs with "include voided", then the invoice is in the file with status "Voided". Example: row BR-014.2.
- AC-002.3 [fail]: Given a draft invoice in the month, when the export runs, then the draft is never in the file. Example: row BR-014.3.

### R-003 Amounts and rounding
source: D-004, BR-015
user-visible: yes
Signals: ok=none; fail=amount mismatch detected (invoice)
- AC-003.1 [calc]: Given an invoice with several lines, when it is exported, then VAT is rounded per line, half up, to 2 decimals, and the row shows the sums. Example: rows BR-015.1-4.
- AC-003.2 [fail]: Given an invoice whose stored gross differs from net plus VAT, when it is exported, then the export stops and names the invoice.

### R-004 Own branch office only
source: D-005
user-visible: yes
Signals: ok=none; fail=export denied (user, office)
- AC-004.1 [perm]: Given an accountant of office A, when he exports, then only invoices of office A are in the file. Example: rows BR-017.1-2.
- AC-004.2 [perm]: Given a manager, when he exports with office "all", then invoices of every office are in the file. Example: row BR-017.3.
- AC-004.3 [perm, fail]: Given an accountant of office A, when he asks for office B, then the request is refused with "Not allowed" and nothing is exported. Example: row BR-017.2.

### R-005 Export is logged
source: D-006
user-visible: no
Signals: ok=export audit entry written; fail=none
- AC-005.1: Given a finished export, when it ends, then an audit entry holds user, office, month, row count and time.

## Rule changes

- BR-014 new
- BR-015 relied on
- BR-016 new
- BR-017 new

## Rules by example

<!-- forge:rule BR-014 -->
- status: Draft | Issued | Paid | Voided
- includeVoided: yes | no

| row | status | includeVoided | result | kind |
|---|---|---|---|---|
| BR-014.1 | Voided | no | not exported | normal |
| BR-014.2 | Voided | yes | exported, status "Voided" | edge |
| BR-014.3 | Draft | * | not exported | edge |
| BR-014.4 | Issued | * | exported | normal |
| BR-014.5 | Paid | * | exported | normal |

<!-- forge:rule BR-015 calc -->
- net: 0..0 | 0.01..

| row | net | result | kind |
|---|---|---|---|
| BR-015.1 | 0 | VAT 0.00 | edge |
| BR-015.2 | 0.01 | VAT 0.00 (20% of 0.01 = 0.002) | edge |
| BR-015.3 | 0.03 | VAT 0.01 (0.006 half up) | edge |
| BR-015.4 | 100.00 | VAT 20.00 | normal |

<!-- forge:rule BR-016 -->
- count: 0..0 | 1..10000 | 10001..

| row | count | result | kind |
|---|---|---|---|
| BR-016.1 | 10000 | file created | edge |
| BR-016.2 | 10001 | refused: "Too many invoices: narrow the period" | edge |
| BR-016.3 | 0 | message "No invoices for this month", no file | edge |
| BR-016.4 | 1 | file created | normal |

<!-- forge:rule BR-017 -->
- role: Accountant | Manager | Anonymous
- office: own | other | all

| row | role | office | result | kind |
|---|---|---|---|---|
| BR-017.1 | Accountant | own | exported, own office only | normal |
| BR-017.2 | Accountant | other | refused: "Not allowed" | abuse |
| BR-017.3 | Manager | * | exported | normal |
| BR-017.4 | Accountant | all | refused: "Not allowed" | abuse |
| BR-017.5 | Anonymous | * | refused: sign-in needed | abuse |

## State machines

<!-- forge:states Export.status initial=Requested -->
- states: Requested | Running | Done | Failed
- events: start | finish | fail

| from | event | to |
|---|---|---|
| Requested | start | Running |
| Running | finish | Done |
| Running | fail | Failed |

## Abuse cases

| id | category | actor | scenario | end |
|---|---|---|---|---|
| AB-001 | authz-horizontal | insider | An accountant changes the office parameter to another office. | BR-017.2 |
| AB-002 | data-leak | careless-user | The file holds customer names and is left in a shared folder. | risk D-007 |
| AB-003 | enumeration | insider | A leaving employee exports every month of every year. | R-005 |
| AB-004 | state-skip | user | n/a (the export changes no invoice state) | n/a |

## Personal data and secrets

- customer name: pii (in the file; never in logs)
- tax number: pii (in the file; never in logs)

## Assumptions

- A-001: An export never holds more than 10,000 invoices. risk: low. check: count per month on the test data in M1. affects: R-001.

## Not yet specified

- N-001: How long are audit entries kept? owner: compliance officer. due: plan. blocks: R-005.
