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
```forge-verify
task: ./dev test
milestone: ./dev verify
final: ./dev verify
results: TestResults/**/*.trx trx
```

### Tasks

- [ ] T-001 <title> (files: <globs>)
