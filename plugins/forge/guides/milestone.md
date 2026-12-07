Used by: phase build, the close of a milestone and the rework after a rejection
Reads: the demo scenario of the milestone in `plan.md`, the verify log, `templates/test-guide.md`, `templates/request.http`
Exit: forgectl propose <m>

Evidence is for committed code. Every fix is a task: a card, a red run, a green run, one commit. Tier S does not use this guide: it goes from the last task to `forgectl verify --final`.

1. In one message start both:
   - `forgectl review-check pack --scope milestone --milestone <M>`, then start the agents it prints (`forgectl guide review`, steps 1 to 3).
   - `forgectl verify --milestone <M>`. When the baseline says the run takes more than 8 minutes, start it with `run_in_background` and go on when the notice arrives.
<!-- forge:if depth=deep -->
   - Deep: step 1 starts the review workflow (`forgectl guide deep`). The verify steps are the same.
<!-- forge:end -->
2. Verify is red: fix inside a task. Add a card for the milestone, `forgectl task start <T>`, a failing test, `forgectl task red <T>`, the fix, `forgectl task green <T>`, commit. Never edit code outside a task. Then run verify again.
3. Review findings: follow `forgectl guide review` from step 3 (`forgectl review-check add <path>`). Fix blocker and major findings as tasks of this milestone. `forgectl review-check round` says when the review is done. At most 2 rounds, then ask the user.
   - A finding "missing test" on code that works: a card with `enabling: T-nnn` and no `covers` (no red record; listed at the gate).
4. Write the part of the milestone in `test-guide.md` from the template, and the request file `http/<m>.http`.
   - Take every step from the demo scenario of the plan.
   - Use only URLs, ports and names that the verify log or `.dev/run.json` shows.
   - Every step has a line that starts with `Expected:`.
   - Tokens and passwords are variables. Secret values go to `http/http-client.private.env.json`. That file must be git-ignored.
   - The runner refuses `https` URLs and every host that is not local.
<!-- forge:if repo=new -->
   - New product, M1: the guide starts from a fresh clone and `./dev up`.
<!-- forge:end -->
5. Run `forgectl verify --milestone <M>` again. The last code change must be before it. It prints `reused` when the code did not change.
<!-- forge:if tier=M,L -->
   - Green: start `forgectl coldstart` in the background and do the sabotage run (`forgectl guide sabotage`).
   - Run `forgectl rules lint` and `forgectl signals lint`. The gate asks for both.
<!-- forge:end -->
<!-- forge:if repo=existing -->
   - Existing repo without a `./dev` launcher: run `forgectl coldstart --if-needed`. It records the cold start as skipped; the gate lists it under "Not verified".
<!-- forge:end -->
6. Run `forgectl retro`. Then commit the docs folder: docs only, explicit paths.
7. Run `forgectl propose <m>`. Show the summary to the user. Stop. Do not start the next milestone. While the user tests, only read.
8. The user writes what is wrong, and no approval: `forgectl rework --reason "<the feedback in one line>"`. Then follow the steps it prints (`forgectl next` shows the feedback until a task starts; the gate refuses a new proposal with no commit since the feedback):
   - reproduce the case of the user,
   - a failing test for it, the fix, a review of the fix,
   - verify, update the guide, propose again.
   On the third rejection stop. Ask the user what is wrong at the root.

What the commands refuse, and what to do:
- `open task` or `tasks of <M> not done`: finish the tasks first (`forgectl guide build`).
- `uncommitted code`: commit the green task. Do not stash and do not reset.
- `the baseline is not fresh`: `forgectl baseline run`.
- `verify is already running`: wait for it. Do not start a second run.
- `RESULT: mixed`: a test failed and passes now with no code change. Run verify once more. The test is then listed as flaky at the gate.
- `RESULT: invalid`: a file changed during the run. Stop every tool that writes files, then run it again.
- `lint failed: evidence`: the code changed after the last green verify. Run verify again.
- `lint failed: standards`: the line names the missing proof and the command that gives it.
- `REFUSED P07 ... and <n> more`: fix the named reasons, then propose again. It then names the next ones.
- `STOP after this run: the verify budget ... is used`: tell the user now.

A step that says `skip` did not run. It is never green. It is listed under "Not verified" at the gate.
You cannot edit `verify.md`: forge writes it after every verify run and every approval.
