# Decisions: Invoice export to CSV

<!-- forge:doc decisions v1 -->

## Idea

Export the invoices of one month as a CSV file for the tax advisor (FIN-1234).

## Context

- The monthly report skips voided invoices today, src/Reports/ReportBuilder.cs:3
- VAT is rounded per line, src/Reports/ReportBuilder.cs:5

## Coverage

- goal: answered (D-001)
- actors: answered (D-005)
- main-flow: answered (D-001)
- states: answered (D-002)
- data-lifecycle: open (N-001)
- errors: answered (D-001, D-004)
- limits: assumed (A-001)
- time-money: answered (D-004)
- existing-data: not relevant (the export reads only)
- integrations: not relevant (file download only)
- rollout: answered (D-008)
- out-of-scope: answered (D-003)

## Log

- D-001 scope decided 2026-12-05 round-1
  Q: What is exported and in which form? A: One CSV file per month, one row per invoice.
  picked: recommended; basis: FIN-1234; check: n/a; carrier: R-001
- D-002 rule decided 2026-12-05 round-2
  Q: Are voided invoices exported? A: Only when "include voided" is ticked (b). Rejected: (a) never, (c) always.
  picked: other; rec: a; basis: src/Reports/ReportBuilder.cs:3; check: verified; carrier: R-002, BR-014; changes-today: yes
  checked: domain none (voided, storno); code src/Reports/ReportBuilder.cs:3 conflicts; ticket FIN-1234 description 2026-12-01 agrees
  resolved: user 2026-12-05 (over: code src/Reports/ReportBuilder.cs:3)
- D-003 scope decided 2026-12-05 round-1
  Q: PDF, schedule, e-mail? A: Out of scope.
  picked: recommended; basis: FIN-1234; check: n/a; carrier: no effect (non-goals only)
- D-004 rule decided 2026-12-05 round-2
  Q: How is VAT rounded? A: Per line, half up, 2 decimals, as today.
  picked: source; basis: BR-015; check: verified; carrier: R-003
  checked: domain BR-015 agrees; code src/Reports/ReportBuilder.cs:5 agrees; ticket FIN-1234 description 2026-12-01 agrees
- D-005 rule decided 2026-12-05 round-2
  Q: Who may export which office? A: Accountant own office; manager all.
  picked: recommended; basis: none; check: unverified; carrier: R-004, BR-017
- D-006 rule decided 2026-12-05 round-3
  Q: Is the export logged? A: Yes, one audit entry per export.
  picked: free; basis: none; check: unverified; carrier: R-005
- D-007 risk decided 2026-12-05 round-3
  Q: The file holds customer names. Accept that it leaves the system? A: Yes, accepted; the tax advisor needs them.
  picked: other; basis: none; check: n/a; carrier: AB-002
- D-008 default decided 2026-12-05 round-3
  Q: Rollout? A: Behind the existing "Reports" permission, no feature flag.
  picked: default; basis: src/Reports/ReportBuilder.cs:1; check: n/a; carrier: no effect (design)
- A-001 assumed 2026-12-05 round-2
  An export never holds more than 10,000 invoices. by: user-delegated; state: open
- N-001 open 2026-12-05 round-3
  How long are audit entries kept? state: open
