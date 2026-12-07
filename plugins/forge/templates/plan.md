# Plan: <feature>

<!-- Budget: 200 prose lines above the marker, 16 rows per table. The part above the marker is the contract: it is approved and then frozen. -->

## Milestones

<!-- Vertical slices, the riskiest first. Each milestone has one demo through the outer interface and one e2e row or more. -->
<!-- Every AC, AB, S and FL is in exactly one row. Level: e2e, integration, unit, manual or nv. manual and nv need a reason in the note. -->

### M1 <goal>
- demo: via http: <scenario> (http/m1.http)

| Covers | Level | Note |
|---|---|---|
| AC-001.1..2 | e2e | |

## M1 scope

<!-- New product only. Delete this section in an existing repo. A row is a task of M1 or "out: <reason>" (shown as "Weakened"). -->
| Key | Task or out |
|---|---|
| launcher | T-001 |
| stack | T-001 |
| seed | T-002 |
| e2e | T-002 |
| health | T-002 |
| telemetry | T-003 |
| check-pipeline | T-003 |
| ci-line | T-003 |
| cold-start | T-003 |
| verify-canary | T-003 |

## Gap table

<!-- Existing repo only. Delete this section in a new product. Rows: templates/parts/gap-table.md. -->
<!-- Choice: "now (M0)", "touched parts only" or "not verified". A row "now (M0)" needs a milestone M0. -->
| Area | Found | Choice | Note |
|---|---|---|---|
| <area> | <what the repo has now> | touched parts only | |

## Verify commands

<!-- No shell: no "cd", no "&&", no pipe. Use the keys cwd and env. Use check forms that change no file. -->
<!-- A service needs the lines tap and monitor-ui. A CLI or a library has none: delete both lines. -->
<!-- More keys: baseline, attack, smoke, env, local-setup, cwd, timeout, disposable-db, rules-export, attack-tests, route-dump. -->
```forge-verify
task: ./dev test
milestone: ./dev verify
final: ./dev verify
results: TestResults/**/*.trx trx
tap: <OTLP address of the collector, for example http://localhost:4318>
monitor-ui: <address of the monitoring UI, for example http://localhost:18888>
```

## Protected files

<!-- One glob per item: the launcher, the stack files, the CI file, the config files of the quality profile. -->
- dev
- dev.cmd

## Budgets

```forge-budgets
tasks-per-milestone: 6
lines-per-milestone: 1500
verify-minutes: 20
```

no task: DS-nn (<reason>)

<!-- forge:tasks -->
## Tasks

<!-- Full cards for M0 and M1. Later milestones may hold stubs: title, milestone, covers. -->

### T-001 <title>
- milestone: M1
- covers: AC-001.1, S-001
- design: DS-04
- rules: BR-003
- files: src/Api/**, tests/Api.Tests/**
- tests: <tests to write first>
- size: M
- risk: low
- parallel-safe: yes
- example: src/Orders/OrderHandler.cs:12

### T-002 <title>
- milestone: M1
- enabling: T-001
- files: <globs>
- tests: <tests to write first>
- size: S
- risk: low
- parallel-safe: no

### T-003 <title of a stub>
- milestone: M2
- covers: AC-002.1
