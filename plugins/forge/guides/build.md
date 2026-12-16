Used by: phase build, the milestone start and the task loop
Reads: the task cards of `plan.md` (tier S: the part "Plan" of `spec.md`), the held tests, the lessons that `forgectl task start` prints
Exit: forgectl guide milestone (tier S: forgectl guide finish)

Code is written only inside a task. Every task ends with one commit, and every commit is green. Agents start only with a brief from `forgectl brief`.

1. Run `forgectl next`. It names the milestone and the next task.
   Once, before the first task (after the plan gate; tier S after the spec gate): run `forgectl rules export`. It writes the rule files of the approved spec into the folder of the plan line `rules-export:` (default `tests/rules/`). Commit them in one commit of their own, in the message format of the repo. Without them the milestone verify is red at `rules-export`. Never edit these files by hand.
<!-- forge:if tier=M,L -->
2. Do the contracts task first. It is the enabling task of the milestone: `forgectl task start <T>`. Write the interfaces, the DTOs, routes that answer "not implemented" and the migration skeleton. Then `forgectl task green <T>` and commit.
3. Commit `plan.md`: the author works from the last commit. Run `forgectl brief test-author --part <M>`. Start `forge:test-author` with the two lines it prints (`brief:` and `base:`).
   - Standard depth: one author. Deep: one author per test level, in parallel.
   - When it returns: `forgectl task hold <M> --from <worktreePath>`.
   - A card of the milestone is a stub: write the full cards first (`templates/task-card.md`). The author needs the `files` and `tests` lines.
   - On a refusal send the exact message back to the author. At most 2 rounds, then ask the user.
   - A question of the author about a missing value goes to the user. Never choose the value yourself.
<!-- forge:end -->
4. Per task, in plan order:
   1. `forgectl task start <T>`. Read the card lines and the lessons it prints.
   2. Write the missing tests (unit level). Each test name starts with its ID, for example `AC-012.3 rejects a negative amount`. The first ID in the name decides which card the test belongs to.
   3. `forgectl task red <T>`. It needs a result file and a failing test for every ID of the card. It freezes the test files.
      A task that was done before and starts again (after `/forge:change` or a rework) needs a failing test only for the IDs that are new or changed. `forgectl task start` prints them.
      No honest failing test exists for an ID when the change did not change what it does (a fixed example, a moved row), or when code from before this task already does it (an ID moved between cards, a test-only card). Ask the user, write the answer as `D-nnn`, the user records it (`forgectl guide asking`, "Recorded decision"), then `forgectl task red <T> --unchanged <IDs> --decision D-nnn`. Those IDs need a passing test. They are listed at the gate. Run it before you change code: code of this task is no reason for `--unchanged`.
   4. Write the code. Stay inside the `files` of the card.
   5. `forgectl task green <T>`. On the second failed run read `forgectl guide debug`. On `STOP` stop and ask the user.
   6. Commit: one commit, the subject starts with the task ID, in the message format of the repo. Stage explicit paths. Then `forgectl next`.
5. A frozen test looks wrong: do not edit it. Compare it with the spec.
   - The spec supports you: `forgectl task reopen-test <file> --reason "<why>"` (10 characters or more). It is listed at the gate. The third one in a milestone needs a decision of the user.
     Change the test inside its task: `forgectl task start <T>` leaves a reopened file open while nobody changed it, and `forgectl task red <T>` freezes it. Code that was written after the first red run may stay: a test that was red before needs no new failure.
   - The spec is unclear: ask the user.
<!-- forge:if tier=M,L -->
6. A needed file is outside the card: add the path to the card in `plan.md`, below the line `<!-- forge:tasks -->`. Then run green again. Never edit the part above that line.
7. Three failed runs: the user decides. Write the answer as `D-nnn` into `decisions.md`, the user records it (`forgectl guide asking`, "Recorded decision"), then `forgectl task retry <T> --decision D-nnn`.
<!-- forge:end -->
<!-- forge:if tier=S -->
6. A needed file is outside the card: remove the change. If the file is really needed, the user types `/forge:change`. The plan part of `spec.md` is approved: do not edit it.
7. Three failed runs: the user decides. Write the answer as `D-nnn` into the part "Decisions" of `spec.md`, the user records it (`forgectl guide asking`, "Recorded decision"), then `forgectl task retry <T> --decision D-nnn`.
<!-- forge:end -->
<!-- forge:if tier=M,L -->
8. All tasks of the milestone are done: `forgectl guide milestone`.
<!-- forge:end -->
<!-- forge:if tier=S -->
8. All tasks are done: `forgectl verify --final`. Then `forgectl guide finish`. Tier S has no held tests and no milestone gate.
<!-- forge:end -->

What the commands refuse, and what to do:
- `no test failed`: the answer names the way out. Code of this task is there already: take it out, run red, write it again. Code from before the task does it already: `--unchanged`, or an enabling card when the card names no IDs.
- `uncommitted code`: commit the green task first. Forge accepts a commit only when it holds the code that was green.
- `the commit of <T> does not hold the code that was green`: run `forgectl task green <T>` again, then commit only that code.
- `files outside the card`: remove the change, or follow step 6.
<!-- forge:if tier=M,L -->
- `held test would overwrite <file>`: the test file changed after the test author ran. Run the test author again (step 3). A reopened file that another task of the same file changed and committed is kept as it is.
<!-- forge:end -->
- `the code changed during the run`: stop every tool that writes files, then run green again.
- `mixed`: a test failed and passes now with no code change. Run green once more. The test is then listed as flaky at the gate.
- `error`: the command did not start or ran too long. It does not count as a failed run. Twice in a row: `/forge:doctor`, and tell the user.
- `data targets are not confirmed`: run `forgectl targets`, show the map to the user and wait.

Cases:
- An enabling task (a card with `enabling: T-nnn` and no `covers`) needs no red record: start, code, green, commit.
- A review finding "missing test" on code that works: the new test cannot fail first. Write its card with `enabling: T-nnn` (the task that built the code) and no `covers`. It is listed at the gate as a task without a red proof. The task is already started: the same card edit works, as long as only test files changed. Then run green.
<!-- forge:if tier=M,L -->
- The test author may extend a test file that exists at the base commit. `forgectl task start` then replaces the file with the held version.
<!-- forge:end -->
- A new test needs a stub to build: the stub is code, not a test file. It must be inside the `files` of the card.
<!-- forge:if repo=existing -->
- Existing repo: tests that failed at the baseline do not count. After the gate is approved, a new `forgectl baseline run` cannot excuse a test that passed at the approved baseline: it is listed as "not excused". Fix it, or the user types `/forge:change`.
<!-- forge:end -->
- No tests in the repo before the feature (the user said so, `forgectl baseline run --none` recorded level `none`): only the first task is an enabling task. It creates the test setup. Every later task is test-first, and the tests that tasks add are fine. Only the baseline run itself is red when the repo already has tests. The user wants no automated tests at all: every AC has the level `manual`. Then no task needs a red record, and every gate summary starts with `No automated tests in this repo.`
- Parallel builders (`forgectl guide parallel`): the main session runs `forgectl brief builder --task <T>` for each builder. The builder reads the `brief:` file and runs step 4 in its own worktree. Nothing else changes.
