Used by: phase finish: after the last milestone (tier S: after the build), before the pull request
Reads: the plan, the ledger (evidence, findings, base), `test-guide.md`, README.md, `git status`
Exit: forgectl propose finish

Do the steps in order. Nothing touches code after the last final verify.

1. Base. Read `forgectl guide git`, point 5. Run `forgectl base`. When it says "never fetched" or the fetch is older than a day, ask the user to fetch. Behind: ask the user "merge now or later". Now: follow `forgectl guide git`, points 6 and 7. Later: go on; the report will name how far the branch is behind.
<!-- forge:if tier=M,L -->
2. Gaps. Run `forgectl trace` and `forgectl trace --tests --all`. The second one reads the last verify of this exact code. It prints "no milestone or final verify ran on this code yet" (for example after a merge in step 1): that is no gap. Go on, and run it again when the final verify of step 4 ends. For each ID without code or without a test: add a task card with milestone `finish`, then build it with `forgectl task start`, `forgectl task red`, `forgectl task green`. At most 3 rounds, then ask the user.
<!-- forge:end -->
<!-- forge:if tier=S -->
2. Gaps. Run `forgectl trace` now. Run `forgectl trace --tests --all` once, but only when the final verify of step 4 ended: before it no test counts. An ID without a test is a `major` finding of the review in step 5. Fix it there with a card in `fixes.md` (`forgectl guide review`, step 6). Never add a card to `spec.md`: that locks code.
<!-- forge:end -->
<!-- forge:if tier=M,L -->
3. README.md and CLAUDE.md, now and not later: a change outside the docs folder makes the final evidence stale.
   - README.md: the block "Run locally" with the verify line of the launcher (`./dev verify`), and the runbook section.
   - CLAUDE.md: run `forgectl lessons list --facts`. Show the proposed lines. Ask the user once. Write them only after a yes.
   - One separate commit with only the lines of this feature.
<!-- forge:end -->
<!-- forge:if repo=existing -->
   - Existing repo: add only lines for what this feature changed.
<!-- forge:end -->
<!-- forge:if tier=M,L -->
   Sabotage: after the last commit of this phase run `forgectl sabotage plan`. `Start no saboteur`: run `forgectl sabotage run`. Faults due: follow `forgectl guide sabotage`. The done list needs this proof for the current code tree.
<!-- forge:end -->
<!-- forge:if tier=S -->
3. README.md and CLAUDE.md: change them only when a start command or a convention changed. One separate commit.
<!-- forge:end -->
4. Start `forgectl verify --final` in the background, in its own message.
5. While it runs: review round 1 (`forgectl guide review`, scope `branch`).
<!-- forge:if tier=M,L -->
   Also the final attack pass: `forgectl guide attack`.
<!-- forge:end -->
<!-- forge:if tier=S -->
   The attack pass runs only when the feature touches a rule with a sensitive tag: `forgectl guide attack`.
<!-- forge:end -->
<!-- forge:if depth=deep -->
   Deep: `forgectl deep start review` and `forgectl deep start attack --mode final` do both. Ask the user before each run.
<!-- forge:end -->
6. Follow the review loop until `forgectl review-check round` prints `READY` or `ASK`.
   - `ASK`: show the open findings. Ask the user per finding: fix, accept, defer, or one more round. Do not decide for the user.
   - After the last code change, run `forgectl verify --final` again and wait for green.
<!-- forge:if tier=M,L -->
7. Write the section `## Final` of `test-guide.md`: one short path through all milestones, the negative cases, a reset step, and the first 7 characters of the tree id that `forgectl verify --final` printed. Run every command step once against the running stack. Paste the real output as the expected result.
<!-- forge:end -->
<!-- forge:if tier=S -->
7. Write `test-guide.md` in the docs folder of the feature from `templates/test-guide.md` of the plugin: one section `## Final` with the start command, the exact steps, the negative cases and the first 7 characters of the tree id that `forgectl verify --final` printed. Run every step once. Paste the real output as the expected result. The file is missing: `forgectl propose finish` answers `REFUSED P05`.
<!-- forge:end -->
<!-- forge:if depth=deep -->
   Deep: `forgectl deep start final-verify` walks the guide.
<!-- forge:end -->
8. Run `forgectl clean`. Kept or unknown items: ask the user once with the list, then `forgectl clean --drop <ids>` or `forgectl clean --keep <id> --reason "<text>"`. Images: show the sizes, ask, and run `forgectl clean --images` only after a yes. When it or `forgectl clean --check` prints git commands for a terminal outside Claude Code, ask the user to choose: run the commands now, or keep the records and branches for later with the printed `forgectl clean --keep prune,<ids> --reason "<text>"`. Never choose for the user. Then run `forgectl clean --check`. The finish report lists what was kept, with one command and the reason for each. Do not ask the user to delete a thing that the user keeps. Branches that nobody keeps: `forgectl clean` removes them after the prune.
<!-- forge:if tier=M,L -->
9. Run `forgectl retro --scope finish`. Show the candidates. They never block.
<!-- forge:end -->
<!-- forge:if tier=L -->
   Tier L: do the roadmap checkpoint now: `forgectl guide program`, step 7.
<!-- forge:end -->
10. Commit the docs folder: one docs-only commit with explicit paths. It holds `verify.md` and `test-guide.md`. Do not run `forgectl verify` after this commit: it writes `verify.md` again. Run `forgectl done`: every item is green except the approval of `finish`.
11. Run `forgectl propose finish`. Show the summary as printed. Stop.
    - `REFUSED P07`: the reason names what is missing (final verify, review loop, cleanup). Do that step, then propose again.
    - `REFUSED P06`: a lint is red. Open the log that the line names. Fix what it says, then propose again.
12. The user repeats the exact line that propose prints: `/forge:approve finish <id>`. Feedback in place of the approval: make the change, then go back to the step the change touches. A code change: back to step 6.
13. After the approval: commit `verify.md` (the approval wrote it again). Run `forgectl pr`, then `forgectl pr --body`. Show the push command and the pull request text, each in one code block. Do not type the push command into the shell. Stop.

What the gate checks before it shows the proposal:

| Lint | Red when |
|---|---|
| `rework` | `forgectl rework` ran for `finish` and no commit came after it |
| `done` | an item of `forgectl done` is open, other than the approval of `finish` |
| `evidence` | the green final verify is for another approved plan or baseline: run `forgectl verify --final` again |
| `review` | `forgectl review-check round` does not say `READY`. Tiers M and L at standard depth: also when no run of `forge:reviewer` is recorded for the round |
| `reviewer` | never: a warning at depth deep when no run of `forge:reviewer` is recorded for the round. Tell the user |
| `findings` | a finding has no end, or a practice row is missing |
| `fix` | a fix is open and a fixed finding does not name the check that missed it |
| `clean` | `forgectl clean --check` is not green |
| `committed` | `git status` shows a change that was not there at intake |
| `subjects` | a commit subject breaks the stored form, is longer than 72 characters, or starts with `wip` or `fixup!` |
| `test-guide` | the section `## Final` is missing or names another tree id (tier S: the file is missing) |
| `readme` | the repo has a launcher and README.md does not hold its verify line (existing repo: a warning) |
| `retro` | no `forgectl retro --scope finish` ran (tiers M and L) |
| `ui-compare` | the feature has UI and the last compare run is not green for this code and all cells: `forgectl ui check --built --all --sabotage --base-url <loopback url>` |

The line `base` is never red. A base that was not checked, or a branch that is behind, goes to "Not verified".

Words for the report: say what was run and what was not. Never write "100%". The list always holds one line about CI: forge does not push, so CI was not run.
<!-- forge:if tier=L -->
Tier L: the report holds the fixed line "not verified together with the other features of the program".
<!-- forge:end -->
