Used by: phase build, the milestone start and the task loop
Reads: the task cards of `plan.md` (tier S: the part "Plan" of `spec.md`), the held tests, the lessons that `forgectl task start` prints
Exit: forgectl guide milestone

Code is written only inside a task. Every task ends with one commit, and every commit is green. Agents start only with a brief from `forgectl brief`.

1. Run `forgectl next`. It names the milestone and the next task.
<!-- forge:if tier=M,L -->
2. Do the contracts task first. It is the enabling task of the milestone: `forgectl task start <T>`. Write the interfaces, the DTOs, routes that answer "not implemented" and the migration skeleton. Then `forgectl task green <T>` and commit.
3. Run `forgectl brief test-author --part <M>`. Start `forge:test-author` with the two lines it prints (`brief:` and `base:`).
   - Standard depth: one author. Deep: one author per test level, in parallel.
   - When it returns: `forgectl task hold <M> --from <worktreePath>`.
   - On a refusal send the exact message back to the author. At most 2 rounds, then ask the user.
   - A question of the author about a missing value goes to the user. Never choose the value yourself.
<!-- forge:end -->
4. Per task, in plan order:
   1. `forgectl task start <T>`. Read the card lines and the lessons it prints.
   2. Write the missing tests (unit level). Each test name carries its ID, for example `AC-012.3 rejects a negative amount`.
   3. `forgectl task red <T>`. It needs a result file and a failing test for every ID of the card. It freezes the test files.
   4. Write the code. Stay inside the `files` of the card.
   5. `forgectl task green <T>`. On the second failed run read `forgectl guide debug`. On `STOP` stop and ask the user.
   6. Commit: one commit, the subject starts with the task ID, in the message format of the repo. Stage explicit paths.
5. A frozen test looks wrong: do not edit it. Compare it with the spec.
   - The spec supports you: `forgectl task reopen-test <file> --reason "<why>"`. It is listed at the gate. The third one in a milestone needs a decision of the user.
   - The spec is unclear: ask the user.
6. A needed file is outside the card: add the path to the card in `plan.md`, below the line `<!-- forge:tasks -->`. Then run green again. Never edit the part above that line.
7. Three failed runs: the user decides. Write the answer as `D-nnn` into `decisions.md`, then `forgectl task retry <T> --decision D-nnn`.
<!-- forge:if tier=M,L -->
8. All tasks of the milestone are done: `forgectl guide milestone`.
<!-- forge:end -->
<!-- forge:if tier=S -->
8. All tasks are done: `forgectl verify --final`. Then `forgectl guide finish`. Tier S has no held tests and no milestone gate.
<!-- forge:end -->

What the commands refuse, and what to do:
- `uncommitted code`: commit the green task first. Forge accepts a commit only when it holds the code that was green.
- `the commit of <T> does not hold the code that was green`: run `forgectl task green <T>` again, then commit only that code.
- `files outside the card`: remove the change, or add the path to the card (step 6).
- `the code changed during the run`: stop every tool that writes files, then run green again.
- `mixed`: a test failed and passes now with no code change. Run green once more. The test is then listed as flaky at the gate.
- `error`: the command did not start or ran too long. It does not count as a failed run. Twice in a row: `/forge:doctor`, and tell the user.
- `data targets are not confirmed`: run `forgectl targets`, show the map to the user and wait.

Cases:
- An enabling task (a card with `enabling: T-nnn` and no `covers`) needs no red record: start, code, green, commit.
- A new test needs a stub to build: the stub is code, not a test file. It must be inside the `files` of the card.
<!-- forge:if repo=existing -->
- Existing repo: tests that failed at the baseline do not count. With a baseline of level `none` (the user chose "no tests") every task is an enabling task, and every summary starts with `No automated tests in this repo.`
<!-- forge:end -->
- Parallel builders (`forgectl guide parallel`): the main session runs `forgectl brief builder --task <T>` for each builder. The builder reads the `brief:` file and runs step 4 in its own worktree. Nothing else changes.
