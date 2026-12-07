Used by: phases Discover, Design, Plan and Build, when the code quality checks are set up or run (tiers S, M, L)
Reads: the tool config and CI files of the repo, "Quality profile" of `design.md`, "Protected files" of `plan.md`, `rules/quality.json`
Exit: forgectl diffcheck

The rule order. A higher row wins:

| # | Source | Example |
|---|---|---|
| 1 | Tool config and CI of the repo | `.editorconfig`, `eslint.config.js`, the CI file |
| 2 | Written rules of the repo | `CONTRIBUTING.md`, the repo `CLAUDE.md` |
| 3 | The user's own `CLAUDE.md` | personal style rules |
| 4 | Neighbour code | the files next to the change |
| 5 | The forge recipe | `recipes/<stack>/quality.json` |

A conflict among rows 1 to 3 is one question to the user. Ask it once and record the answer as `D-nnn`.

Steps:

1. Discover: run `forgectl diffcheck conventions`. It prints one line per tool of the repo (check, tool, config file, command) and the commit message format. It reads files only. It runs no code of the repo.
2. Discover, once per machine: the user's `CLAUDE.md` may hold rules that forge has as personal checks. Run `forgectl diffcheck personal list`. Show the list to the user and ask. On yes run `forgectl diffcheck personal on <ids>`. Only the user turns a check off.
3. Design: fill "Quality profile" from `templates/parts/design-quality.md`. One row per check.
   - The repo has the tool: the row comes from the repo (`source` is `repo`). If not: from the recipe.
   - A tool that needs an install goes to "Tools and downloads" first. Without the OK of the user its row gets the mode `none (not installed)`.
   - `command` is one plain command. No pipe, no redirect, no `;`, no `&`.
   - The row `coverage` needs a number from 1 to 100 in `threshold` and a glob in `report`.
   - Fill "Dependency rules" and "External calls" too.
4. Plan: put the quality config files, the CI file and the attack guard into "Protected files". Existing repo: the baseline records the warning count.
5. Build, per task: `forgectl task green` runs the diff check of the task by itself. A file outside the task card is red (`out-of-scope`): add it to the card, or take it out of the change.
6. Build, per milestone: `forgectl verify --milestone` runs `forgectl diffcheck`, the check line, `forgectl coverage` and, when due, the canary.
   - Fix every red item.
   - For each weakened item decide: remove it, or give a reason with `forgectl diffcheck reason <key> <text>`.
   - Never hide a weakened item (another marker, a moved file). The user sees the list at the gate. The typed approval is the OK.
7. Coverage below the threshold: add tests for the missed lines. Do not add a coverage exclusion. It is a suppression, and it is listed as weakened.

What `forgectl diffcheck` reports:

| Class | Kinds | Effect |
|---|---|---|
| red | `secret`, `conflict-marker`, `build-output`, `whitespace-only`, `case-clash`, `forge-input-file`, `commit-message`, `migration-changed`, `dependency-not-in-design`, `out-of-scope`, `attack-host`, `personal`, `new-warning`, `ci-line-mismatch` | exit 1. Fix it |
| weakened | `test-deleted`, `test-removed`, `test-skipped`, `test-edited`, `suppression`, `protected-changed` | exit 0. Shown at the next gate |
| warn | `binary-added`, `long-summary`, `mostly-whitespace`; in an existing repo `ci-line-mismatch README.md` | shown only |

`ci-line-mismatch`: a CI file, or at `--final` README.md, does not hold the `final:` line of the verify block. The output names the line (`must hold the line: ...`). The README.md part is red only in a new repo.

Scopes: `--task T-nnn` (HEAD to the working tree), `--milestone` (the open milestone, clean tree), `--final` (the whole feature, clean tree, also the history of the branch for secrets), `--staged` (the index: secrets and hygiene only).

`forgectl coverage` counts only the added lines of code files. A changed file that is in no report counts as 0%. A file with declarations only is not counted. A report older than the code is refused: run the check step again. The threshold lives in the approved `design.md`. No flag lowers it.

A false hit of the secret scan: use a placeholder (`<password>`, `${DB_PASSWORD}`, `changeme`). Only when that is not possible, put the allow marker on the line: the word `allow-secret` right after `forge:`, with no space. It is listed as weakened.

Differences:

- Tier S: no `design.md`, so skip steps 3 and 4. Use the repo's own verify command. `forgectl diffcheck` runs for the task and at finish. Coverage is a report only. No canary, no new tool, no new pipeline.
- New product: the tasks of M1 build the pipeline from `recipes/<stack>/quality.json`. Then the canary runs once.
- Existing repo: forge checks apply to changed lines only. Gaps of the repo go to the gap table of the plan gate.
- The canary plants a violation only for a check with mode `gate` in the approved profile. A check with mode `report` or `none` gets no canary and is listed under Not verified.
- Depth deep: the canary runs for every gate step.
