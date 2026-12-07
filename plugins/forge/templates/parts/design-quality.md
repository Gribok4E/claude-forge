## DS-nn Quality profile

<!-- One row per check. The repo's own tool wins over the recipe row. source: `repo`, `recipe` or `user`. mode: `gate`, `report` or `none (reason)`. -->
<!-- command: one plain command, no pipe, no redirect, no ";" and no "&". A tool that needs an install goes to "Tools and downloads" first. -->

| check | tool | command | report | source | mode | threshold |
|---|---|---|---|---|---|---|
| format | <tool> | <command> | - | <source> | <mode> | - |
| lint | <tool> | <command> | - | <source> | <mode> | - |
| build-warnings | <tool> | <command> | - | <source> | <mode> | 0 warnings |
| complexity | <tool> | <command> | - | <source> | <mode> | <number> |
| architecture | <tool> | <command> | - | <source> | <mode> | - |
| unit-tests | <tool> | <command> | <glob of the result files> | <source> | <mode> | - |
| coverage | <tool> | <command> | <glob of the coverage report> | <source> | <mode> | <number 1-100> |
| mutation | <tool> | <command> | <glob of the report> | <source> | <mode> | <number> |
| dependencies | <tool> | <command> | - | <source> | <mode> | - |
| audit | <tool> | <command> | - | <source> | <mode> | no High or Critical |
| secrets | forgectl diffcheck | - | - | recipe | gate | - |
| schema | <tool> | <command> | - | <source> | <mode> | - |

## DS-nn Dependency rules

<!-- One row per rule on which part may use which part. Each rule is enforced by a test or a lint rule, not by review alone. -->

| rule | enforced by (test or lint rule) |
|---|---|
| <part A does not reference part B> | <test name or lint rule id> |

## DS-nn External calls

<!-- One row per call that leaves the process. timeout with a unit. idempotent: yes, no, or the key that makes it so. fake: a component of "Local stack". -->

| call | timeout | retries | idempotent | fake |
|---|---|---|---|---|
| <service: operation> | <n s> | <n, with backoff> | <yes, no or key> | <fake component> |
