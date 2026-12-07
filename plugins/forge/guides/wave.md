Used by: build in tier M and in the features of tier L; never in tier S or quick mode; the same at standard and deep depth
Reads: the approved plan (task cards with `files`, `size`, `parallel-safe`), the wave record, the ledger
Exit: `forgectl wave merge` printed MERGED or FAILED, and every task that was handed back is built in the main thread

A wave builds 2 to 4 independent tasks at the same time. Each builder works in its own agent worktree. Forge decides if a wave is possible. Do not ask the user.

## Test authors (before the first task of a milestone)

1. When the contracts task is done, run `forgectl wave authors`.
2. Run each printed `forgectl brief test-author --part "..."` command.
3. Start the agents in ONE message: `forge:test-author`, `run_in_background: false`, the printed prompt unchanged.
4. For each returned agent run `forgectl task hold <M> --from <worktreePath>`.

## Wave

1. Run `forgectl wave plan`.
2. It prints `none`: build the tasks in sequence (guide `build`). Do not ask the user. Stop reading here.
3. It lists a wave: run `forgectl wave start`. In default permission mode tell the user once: "Builders ask for each edit in this mode. Accept-edits mode avoids that." Never change the mode yourself.
4. Run each printed `forgectl brief builder --task <T>`. Start the agents in ONE message: `forge:builder`, `run_in_background: false`, the printed prompt unchanged.
5. While builders run, change no code file in the main checkout. Docs files are fine.
6. When all agents returned: `forgectl wave merge`. If a result came later as a notification: run `forgectl wave status` first. Merge only when no task is `started`.
7. For each task the merge hands back (`conflict`, `guilty`, `dead`):
   - Its branch has a commit: run the printed `git cherry-pick --no-commit ...` in the main checkout. Resolve the conflicts.
   - The test is red: write the failing test first. Then `forgectl task green <T>`. Commit.
   - Build a task from zero only when its branch is empty or its design is wrong.
8. Build the "main thread" tasks (hot files, size S, protected paths) in sequence. For protected paths the user must be present.
9. Run `forgectl wave plan` again. After 2 failed waves in the milestone it answers `none`.

## What the merge does

- It puts each ready task as one commit into a throwaway worktree. Your checkout does not change until the test is green.
- It runs the `task` row of the verify block once for the whole wave.
- A red test: it finds the guilty task with `git bisect`, drops it, and tests the rest again. At most 2 rounds.
- A green test: it moves the feature branch forward (fast-forward only). Then it removes the worktrees and branches of the merged tasks.
- It prints the gain: builder time divided by wall time. Two waves with a gain under 1.2 switch waves off for the feature.

## When something goes wrong

- A builder ends with NEEDS_CONTEXT or BLOCKED: run `forgectl incident` (cause `plan.wrong-order`, or the one that fits). Fix the card. Build that task in the main thread.
- `refused: the main checkout changed during the wave`: commit or restore the named files. Run `forgectl wave merge` again.
- `refused: the wave test is red at the base`: the feature branch is broken without the wave. Fix it first. Nothing was merged and the wave stays open.
- `refused: task <T> is still running`: wait. If the agent is lost, run `forgectl wave abort`.
- After a crash or in a new session: `forgectl wave status`, then `forgectl wave merge` or `forgectl wave abort`.
- `forgectl wave abort` removes the worktrees. It keeps every branch that holds a commit and prints its name. An aborted wave is not a failed wave.

## Rules for the main thread

- Never write code of a wave task yourself while its builder runs.
- Never start a wave in tier S or in quick mode. The command refuses.
- Never pick the base commit yourself. `forgectl wave start` and `forgectl brief` record it.
- Stage files by path. Do not use `git add -A` while agent worktrees exist.
