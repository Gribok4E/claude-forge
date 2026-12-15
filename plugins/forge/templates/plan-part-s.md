## Plan

<!-- Tier S: this part replaces the section "## Plan" of spec.md. No design.md and no plan.md exist. -->

### Design notes

<!-- At most 10 lines. "none" is allowed. More design means tier M. -->
none

### Coverage

<!-- Every AC is in exactly one row. Level: e2e, integration, unit, manual or nv. manual and nv need a reason in the note. -->
| Covers | Level | Note |
|---|---|---|
| AC-001.1..2 | unit | |

### Verify commands

<!-- No shell: no "cd", no "&&", no pipe. Use the keys cwd and env. -->
<!-- results is required: "<glob> trx|junit", the result file that the test command writes. "none" is refused at the baseline. -->
<!-- .NET: the block below. Node: each command is node --test --test-reporter=junit --test-reporter-destination=TestResults/node.xml test/ and results is TestResults/*.xml junit. Other stacks: see the recipe (recipes/<stack>/recipe.md). -->
```forge-verify
task: ./dev test
milestone: ./dev verify
final: ./dev verify
results: TestResults/**/*.trx trx
```

### Tasks

<!-- A reopened card that covers no IDs passes task red with "restart" when the behaviour did not change. -->
- [ ] T-001 <title> (files: <globs>)
