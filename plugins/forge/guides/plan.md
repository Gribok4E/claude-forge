Used by: phase 5, plan, in tier M and for a feature of a program. Tier S has its plan part inside `spec.md` (`forgectl guide small`).
Reads: the section list of `design.md`, the IDs of AC, AB, S and FL, the last gap choices of the repo
Exit: forgectl propose plan

1. Run `forgectl trace --ids AC AB S FL DS`. You need every AC, AB, S and FL, and the sections of `design.md`. A prefix with no ID is listed as `not defined`: this is no error.
2. Copy `templates/plan.md` of the plugin to `docs/<feature>/plan.md`. Read the template with the Read tool. Its folder is the line `templates:` at the end of `forgectl next`. Do not read the plugin folder with the shell: the hook blocks it.
3. Cut milestones as vertical slices. Each one ends with one demo through the outer interface (`via http`, `ui`, `cli` or `job`) and makes one AC or more fully green from end to end. Put the slice with the highest risk first. Never cut by layer. "Tests pass" is not a demo.
4. New product: M1 holds the fixed scope (launcher, local stack, seed data, one e2e test, health, telemetry with a view and a tap, the check commands, the CI line, a green cold start, the verify canary; with UI the kit as real components) and one thin business slice. Fill the table "M1 scope". A row the user does not want is `out: <reason>`. It is shown as "Weakened" at the gate. A feature of a program after F-00 has no such table.
   Existing repo: fill the gap table: launcher level, monitoring, quality checks, old routes. Ask the user one choice per row, once per repo: `now (M0)`, `touched parts only` or `not verified`. The default is `touched parts only`. When the repo has earlier choices, show them and ask only "still right?".
5. Write the coverage rows per milestone: every AC, AB, S and FL in exactly one row, with its level (`e2e`, `integration`, `unit`, `manual`, `nv`). A flow (`FL-`) is always `e2e`. `manual` and `nv` need a reason in the note.
6. Write the verify block. Take the commands from the CI files first, then from the repo rules, then from the package scripts. Use the check form of a tool, never a form that changes files. No `cd` and no shell operators: use the keys `cwd` and `env`. The key `results` is required.
7. Write "Protected files" and "Budgets".
8. Keep the marker line of the template (the comment line that ends the contract part) alone at column 1, once. Write the tasks below it. Full cards for M0 and M1. Later milestones get stubs: title, milestone, covers. A key you do write there needs a right value too: `size: S|M|L`, `risk: low|high`, `parallel-safe: yes|no`. At most 6 tasks per milestone. List the test files of a card under `files:`. The line `tests:` is free text and opens no file. Every design section needs a task, or a line `no task: DS-nn (reason)` above the marker.
9. More than 4 milestones or 15 tasks: tell the user to split the feature (finish the first part, start the rest as a new feature) or to accept the size. An accepted size is a `D-nnn` row and the line `size-accepted: D-nnn` in the budgets block.
10. Data targets: run `forgectl targets`. Show the map to the user and wait. No command of the repo runs before the user confirmed the targets.
11. Run `forgectl baseline env`, then `forgectl baseline run`. When it says `still running`, go on with step 12 and run `forgectl baseline show` later. Tests that fail at the baseline: tell the user. They stay excluded. Red and no tests ran: look at the base commit first. No test project, no test folder or an empty one: the verify block is not wrong. Ask the user "no tests?" now, before step 14. On yes run `forgectl baseline run --none`. Then the first task card creates the test setup (the runner or the test project): only the first task needs no red run, every later task is test-first. The user wants no automated tests at all: give every AC the level `manual`. Any other red: fix the verify block and run it again. After the approval the verify block changes only with `/forge:change`.
12. Plan check: start one `forge:spec-checker` with the text of `forgectl guide plan-check` and the paths of `spec.md`, `design.md` and `plan.md`.
    Deep: two starts in one message, one for part A and one for part B of the brief.
    Drop a finding without an ID. Fix the valid ones. A question for the user is a new `D-nnn` row. Then run `forgectl note "plan-check: <n> findings, <n> fixed, <n> asked"`.
13. Commit the documents: `git add docs/<feature>` and `git commit -m "docs: plan"` (the subject form of `forgectl guide git`, at most 72 characters; never the feature name in the subject). The gate refuses a document that is not committed.
14. Run `forgectl propose plan`. A `REFUSED` line names the lint and its log: fix and run it again. A proposal: show the summary and stop (`forgectl guide approval`). The user repeats the exact line that propose prints: `/forge:approve plan <id>`. This approval unlocks code.

After the approval:
- The contract part above the marker is frozen. It changes only with `/forge:change <text>` (`forgectl guide change`).
- Task cards below the marker may change. A new task is a new card. The next gate lists the changed cards.
- Write the full cards of milestone N+1 when milestone N is approved.
- The gate checks the tier again. When the plan is too big, split it or record the accepted size (step 9). Tier L for a running feature is later than 1.0.
