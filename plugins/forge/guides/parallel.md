Used by: every phase of tiers S, M and L, at standard and deep depth; the map of what runs at the same time
Reads: the output of `forgectl next` (jobs, results), `rules/parallel.json` (the job table), the plan cards
Exit: forgectl next

Rule: scripts go to the background. Agents run in the foreground, all in ONE message.

1. Start all agents of one step in ONE message, each with `run_in_background: false`. They run at the same time and all results come back in the same turn.
   - Discover: scouts (tier S: 1; M: 2; L: up to 5).
   - Gates `spec` and `design`, tiers M and L: `forge:spec-checker` and `forge:attacker` in one message. Neither sees the brief of the other. Tier S: one `forge:spec-checker`.
   - UI design: directions, component groups and flows, one message each (`forgectl guide ui`).
   - Finish: the agents of each step of the review loop in one message (`forgectl guide finish`).
2. Scripts behind a gate start by themselves. `forgectl propose <gate>` starts the jobs of the table below: detached, no model turn, results in files. You start nothing. Show the gate summary and stop. After the approval `forgectl next` shows the results.

   | Gate proposed | Jobs (condition) |
   |---|---|
   | `spec` | `forgectl facts` (always), `forgectl targets` (always; the read-only map) |
   | `ui-kit`, `ui-flows`, `plan` | none |
   | `design` | `forgectl baseline run` (the targets are confirmed), `forgectl stacklint` (a launcher exists) |
   | `m1`, `m2`, ... | `forgectl coldstart` (a launcher exists), `forgectl retro` (always), `forgectl clean --check` (always) |
   | `finish` | `forgectl clean --check` (always) |
   | `product` | `forgectl facts` (always) |

3. Read the job lines of `forgectl next` and `forgectl status`:
   - `running`: do not wait for it and do not start it again.
   - `failed`: read the log file that the line names. Fix the cause or tell the user. Run the command again in the foreground.
   - `lost`: the job was stopped before its end. Run its command again.
   - A line `check: the background job <job> did not stay alive`: run the printed command with the Bash option `run_in_background: true`.
<!-- forge:if tier=M,L -->
4. Milestone close: first run `forgectl verify --milestone` with the Bash option `run_in_background: true`. Then start one `forge:reviewer` on the commit range in the foreground. When it has returned: `forgectl verify --status`. The reviewer reads `git diff A..B` and `git show`. It runs no build and no test.
5. Early review of one task: only for a task with `risk: high`, right after its commit, one `forge:reviewer` with `run_in_background: true`. At depth deep: every task of size M or L. When the result arrives in a later turn: give it to `forgectl review-check`, say one line to the user and go on with the current task. Handle the findings at the next task border. Only "the contract is wrong" stops the current task.
<!-- forge:end -->
<!-- forge:if depth=deep -->
6. Depth deep, behind a gate: after `forgectl propose <gate>` run `forgectl deep start prep --gate <gate>`, make the Workflow call, show the gate summary and stop. When the result arrives: `forgectl deep done prep --file <path>`, one line to the user, stop. Never write a document of the next phase before the approval (`forgectl guide deep`).
<!-- forge:end -->
<!-- forge:if tier=M,L -->
7. While the user tests milestone N (gate `mN` proposed): only the jobs of step 2, the retrospective and, at depth deep, the preparation of step 6. No task of milestone N+1: `forgectl task start` and `forgectl wave start` refuse.
8. Tasks that the plan proves independent may run as a wave of builders: `forgectl guide wave`.
<!-- forge:end -->

Never at the same time:
- two `forgectl verify` runs in one checkout;
- `./dev up` twice in one checkout;
- two agents that write the same files in one checkout.

Cases:
- Tier S: only steps 1, 2 and 3.
- Tier L, two features of a program at the same time: `forgectl guide program-parallel`.
- A new product has no launcher yet. The jobs that need a launcher are skipped until it exists. An existing repo follows the same map.
- A background job is still running at the approval: the approval does not wait. A job that a later gate needs (the baseline) is checked by that gate.
- The session ended while a job ran: the job goes on and writes its result. `forgectl next` shows it in the next session.
