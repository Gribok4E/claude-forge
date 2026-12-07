# Plan: shop orders

## Milestones

### M1 Place an order
- demo: via http: place one order (http/m1.http)

| Covers | Level | Note |
|---|---|---|
| AC-001.1, S-001, S-002, S-004 | e2e | |

### M2 Payment refusal
- demo: via http: a refused payment (http/m2.http)

| Covers | Level | Note |
|---|---|---|
| AC-002.1, S-005 | e2e | |

## Verify commands

```forge-verify
task: ./dev test
milestone: ./dev verify
final: ./dev verify
```

<!-- forge:tasks -->
## Tasks

### T-001 Orders endpoint
- milestone: M1
- files: src/Api/**
- tests: order tests
- size: M

### T-002 Refusal alert
- milestone: M2
- files: ops/alerts/**
- tests: refusal tests
- size: S
