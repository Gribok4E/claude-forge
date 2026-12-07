'use strict';

const FEATURE = 'inv-export';
const MARKER = '<!-- forge:tasks -->';

const DOMAIN = `# Domain

<!-- forge:doc domain v1 -->

## Glossary

- export: a file with the invoices of one month

## Rules

### Area: Export

- BR-001 [money] An export holds only invoices of the tenant of the user.
  status: confirmed; area: Export
- BR-002 [permissions] Only an accountant may export.
  status: confirmed; area: Export
`;

const DECISIONS = `# Decisions: Invoice export

<!-- forge:doc decisions v1 -->

## Idea

Export invoices as a file.

## Context

- Orders are handled by one class per use case. src/Orders/OrderHandler.cs:1

## Coverage

- goal: answered (D-001)
- actors: answered (D-001)
- main-flow: answered (D-001)
- states: not relevant (an export has no state)
- data-lifecycle: answered (D-006)
- errors: answered (D-001)
- limits: not relevant (no limit in this feature)
- time-money: not relevant (the export only reads)
- existing-data: answered (D-010)
- integrations: not relevant (no other system)
- rollout: answered (D-010)
- out-of-scope: answered (D-001)

## Log

- D-001 scope decided 2026-12-01 round-1
  Q: Which format? A: CSV first.
  picked: recommended; basis: none; check: n/a; carrier: R-001
- D-006 rule decided 2026-12-02 round-2
  Q: Where is an export stored? A: In a table.
  picked: other; topic: storage; basis: none; check: unverified; carrier: R-001
- D-008 default decided 2026-12-02 gate-design
  Q: Which file name? A: export-<date>.csv
  picked: default; topic: file-name; basis: none; check: n/a; carrier: R-001
- D-010 risk decided 2026-12-02 round-2
  Q: May the old app run on the new schema? A: Yes.
  picked: recommended; basis: none; check: n/a; carrier: R-001
`;

const SPEC = `# Spec: Invoice export

<!-- forge:doc spec v1 -->

## Summary

An accountant can export the invoices of a month, so that the tax office gets a file.

Shape: features=1, areas=1, data=additive, contract=new, component=no, ui=none, routes=yes

## Goals

- The tax office gets the invoices of a month as one file.

## Non-goals

- no export as PDF

## Users

- accountant: exports the invoices of the own tenant

## Requirements

### R-001 Export as CSV
source: D-001
user-visible: yes
Signals: ok=export.done; fail=export.failed
- AC-001.1: Given invoices in May, when the accountant exports May, then the file holds them.
- AC-001.2 [fail]: Given no invoice in May, when the accountant exports May, then the answer is 404.

### R-002 Filter by customer
source: D-001
user-visible: no
Signals: none (same events)
- AC-002.1: Given a customer filter, when the accountant exports, then the file holds only that customer.
- AC-002.2 [manual: needs a real printer]: Given a printed export, when it is read, then the totals are readable.

## Rule changes

- BR-001 relied on

## Rules by example

no table: BR-001 (a fact without conditions)

## State machines

none

## Abuse cases

| id | category | actor | case | touches | ends as |
|---|---|---|---|---|---|
| AB-001 | value-tamper | insider | An accountant of tenant A sends the id of tenant B. | BR-001 | AC-001.2 |
n/a: replay (the export only reads)
n/a: race (the export only reads)
n/a: limit-bypass (no limit in this feature)
n/a: time (no deadline in this feature)
n/a: reversal (nothing to undo)
n/a: audit-gap (the request log names the user)

## Personal data and secrets

none

## Assumptions

none

## Not yet specified

none
`;

const DESIGN = `# Design: Invoice export

## DS-01 Context and components

The export of R-001 and R-002 is one new handler in the Api project.

| Concern | Standard | Example file:line |
|---|---|---|
| handler | one class per use case | src/Orders/OrderHandler.cs:1 |

## DS-02 Costly decisions

| D | Decision | Options | Choice | Why | Undo cost |
|---|---|---|---|---|---|
| D-006 | storage of an export | SQL table; blob store | SQL table | it follows the patterns | a data migration |

## DS-03 Data model and data changes

| Change | Kind | Rollback | Data lost on rollback | D |
|---|---|---|---|---|
| new table Export | additive | drop the table | the export rows | - |

## DS-04 Contracts

| Contract | Kind | File | Screens | Consumers | Change kind |
|---|---|---|---|---|---|
| GET /export | http | docs/api.yaml | - | the web client | new |

## DS-05 Local stack

n/a: no new component

## DS-06 Observability

Mode: adopt

### Health

| Service | Live | Ready | Hard dependencies |
|---|---|---|---|
| api | /health/live | /health/ready | - |

### Signals

| ID | Kind | Name | Attributes | For | Alert | e2e |
|---|---|---|---|---|---|---|
| S-001 | metric | export.done | result{ok\\|fail} | R-001 | no | yes |

## DS-07 Quality profile

n/a: the profile of the repo stays

## DS-08 Dependency rules

n/a: no new project

## DS-09 External calls

n/a: no external call

## DS-10 Security

Only an accountant may call the export. The tenant comes from the token.

n/a: Trust boundaries (no new boundary)
n/a: Authorization matrix (the route keeps the role check of the repo)
n/a: Secrets (no new secret)
n/a: Personal data (no new field)
n/a: Supply chain (no new dependency)
n/a: Critical operations (the export only reads)
n/a: Server-set fields (no new field)

## DS-11 Tools and downloads

| Name | Kind | Version | Size | Sends out | Licence | Here | Install | Needed | For |
|---|---|---|---|---|---|---|---|---|---|
| node | command | 22.11.0 | 80 MB | nothing | MIT | yes | installed by the user | must | the tests |
| playwright chromium | browser | 1.49.0 | 300 MB | one download | Apache-2.0 | no | npx playwright install chromium | optional | browser tests |

## DS-12 Migration and rollback

Deploy order: schema first, then the app.
old app on new schema: yes (D-010)
Rollback: drop the table.

## DS-13 Risks

| Risk | Likelihood | Impact | Answer |
|---|---|---|---|
| a large month | low | medium | the export runs in pages |

## DS-14 Forge decided

| D | Detail | Chosen | Undo cost |
|---|---|---|---|
| D-008 | file name pattern | export-<date>.csv | 1 line |
`;

const PLAN = `# Plan: Invoice export

## Milestones

### M1 Export CSV
- demo: via http: GET /export?month=2026-05 returns the file (http/m1.http)

| Covers | Level | Note |
|---|---|---|
| AC-001.1..2 | e2e | |
| AB-001 | integration | |
| S-001 | e2e | |

### M2 Customer filter
- demo: via http: GET /export?customer=7 returns one customer (http/m2.http)

| Covers | Level | Note |
|---|---|---|
| AC-002.1 | e2e | |
| AC-002.2 | manual | needs a real printer |

## Gap table

| Area | Found | Choice | Note |
|---|---|---|---|
| launcher | level 2 | touched parts only | |
| old routes | no tests | not verified | asked once |

## Verify commands

\`\`\`forge-verify
task: ./dev test
milestone: ./dev verify
final: ./dev verify
results: TestResults/**/*.trx trx
tap: http://localhost:4318
monitor-ui: http://localhost:18888
\`\`\`

## Protected files

- dev
- dev.cmd

## Budgets

\`\`\`forge-budgets
tasks-per-milestone: 6
lines-per-milestone: 1500
verify-minutes: 20
\`\`\`

no task: DS-10, DS-11, DS-13, DS-14 (no code of their own)

${MARKER}
## Tasks

### T-001 Export handler
- milestone: M1
- covers: AC-001.1, AC-001.2, S-001
- design: DS-01, DS-02, DS-03, DS-04, DS-06, DS-12
- rules: BR-001
- files: src/Api/**, tests/Api.Tests/**
- tests: Ac_001_1 and Ac_001_2 over http
- size: M
- risk: low
- parallel-safe: yes
- example: src/Orders/OrderHandler.cs:1

### T-002 Tenant check
- milestone: M1
- covers: AB-001
- rules: BR-001
- files: src/Api/**, tests/Api.Tests/**
- tests: Ab_001 with two tenants
- size: S
- risk: high
- parallel-safe: no

### T-003 Customer filter
- milestone: M2
- covers: AC-002.1, AC-002.2
`;

const SPEC_S = `# Spec: Rounding

<!-- forge:doc spec v1 -->

## Summary

The report rounds VAT per line.

Shape: features=1, areas=1, data=none, contract=none, component=no, ui=none, routes=no

## Non-goals

- no new report

## Requirements

### R-001 Round per line
source: D-001
user-visible: yes
Signals: none (no new event)
- AC-001.1: Given a line of 0.125, when the report runs, then the VAT is 0.13.
- AC-001.2 [fail]: Given a negative line, when the report runs, then the line is refused.

## Rule changes

- BR-001 relied on

## Rules by example

no table: BR-001 (a fact without conditions)

## Abuse cases

n/a: value-tamper (the report only reads)
n/a: replay (the report only reads)
n/a: race (the report only reads)
n/a: limit-bypass (no limit in this feature)
n/a: time (no deadline in this feature)
n/a: reversal (nothing to undo)
n/a: audit-gap (the report writes nothing)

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
- out-of-scope: not relevant (one rounding rule)

### Log

- D-001 rule decided 2026-12-06 round-1
  Q: How is VAT rounded? A: Per line, half up.
  picked: recommended; basis: none; check: unverified; carrier: R-001

## Plan

### Design notes

none

### Coverage

| Covers | Level | Note |
|---|---|---|
| AC-001.1..2 | unit | |

### Verify commands

\`\`\`forge-verify
task: ./dev test
milestone: ./dev verify
final: ./dev verify
results: TestResults/**/*.trx trx
\`\`\`

### Tasks

- [ ] T-001 Round per line (files: src/Reports/**, tests/Reports.Tests/**)
`;

/** The good documents of a tier M feature in an existing repo. Each call returns fresh strings. */
function good() {
  return { spec: SPEC, decisions: DECISIONS, domain: DOMAIN, design: DESIGN, plan: PLAN };
}

/** A text with one part replaced. Throws when the part is not there, so a test never passes by a typing mistake. */
function swap(text, from, to) {
  if (!text.includes(from)) throw new Error('fixture text has no part: ' + from);
  return text.replace(from, to);
}

module.exports = { FEATURE, MARKER, DOMAIN, DECISIONS, SPEC, DESIGN, PLAN, SPEC_S, good, swap };
