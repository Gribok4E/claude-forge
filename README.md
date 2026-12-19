# Forge

Forge is a plugin for Claude Code. One command takes an idea to a branch that is ready for a pull request.
It asks questions, writes a spec, a design and a plan, and waits for your approval at each gate.
Until you approve, a hook blocks code edits. After that it builds with tests first and verifies each milestone.
At the end it reviews the whole branch and prints the push command and the pull request text.
Forge never pushes and installs nothing. Read [Limits](#limits) before you rely on it.

## Requirements

- Claude Code 2.1.332 or newer. Terminal: `claude --version`. Desktop app: type `/status` (the app has its own copy).
- Node 22 or newer on the PATH that Claude Code sees.
- git.
- Windows: Git for Windows.
- Optional: Docker with Compose, for products that start with containers.
- Optional: Chrome, Chromium or Edge, for the browser checks of a feature with screens. Forge finds the browser itself. To pick one, set the environment variable `FORGE_UI_BROWSER` to the browser file. The value `none` switches the browser checks off; they are then reported as "not run".

## Install

Install a tag, with the full URL (not `owner/repo`):

```
claude plugin marketplace add https://github.com/Gribok4E/claude-forge.git#forge--v1.2.5
claude plugin install forge@forge
```

Auto-update stays off. That is the default.

Then turn on the sandbox for Bash. Only then is an approval protected against the model.
Forge writes no settings file. You add the block yourself:

1. In the repository, type `/forge:doctor`. The line `sandbox` prints the block with the exact paths of this machine.
2. Put the block in `.claude/settings.local.json` of the project (this project only) or in `~/.claude/settings.json` (every project). Merge it with what the file holds.
3. Open a new session. `/forge:doctor` must print `sandbox on`.

The block has this form. `<git common dir>` is the output of `git rev-parse --git-common-dir`, as an absolute path. `<personal>` is `~/.claude/forge`, written as an absolute path:

```
{
  "sandbox": {
    "enabled": true,
    "failIfUnavailable": true,
    "allowUnsandboxedCommands": false,
    "filesystem": {
      "allowWrite": ["<personal>"],
      "denyWrite": ["<git common dir>/forge/approvals", "<personal>/approved"]
    }
  }
}
```

Claude Code keeps `.git/worktrees` read-only for Bash. When `forgectl clean` cannot remove a worktree, it prints the git commands for your own terminal.

Without the block forge still runs, but status and every gate proposal print `Weakened: sandbox off`. Windows has no sandbox: there the line is always printed.

## Verify

Open a new session and type `/forge:doctor`. It is not the built-in `/doctor`.
No line may say `fail`.

## Nothing happens

A forge command prints no block, or `/forge:doctor` prints nothing. Check in this order:

1. The setting `disableSkillShellExecution` is on. Then no forge command can run. Forge does not change it. You decide.
2. Node is not on the PATH that Claude Code sees. Terminal: `node --version` must print 22 or newer.
3. The plugin is disabled or not installed. Terminal: `claude plugin list` must show `forge@forge` as enabled.
4. The session is older than the install. Open a new session.

Then type the command again, alone on one line.

## Permissions

Forge changes no setting of yours.

- Outside a typed forge command, Claude Code asks before each `forgectl` call. To stop these questions, add the allow rule `Bash(forgectl *)` to your own settings. `/forge:doctor` prints the rule.
- The switch `selfApprove` in `~/.claude/forge/config.json` is `false` as shipped. Only you can set it to `true`, by hand. Then a forge hook allows a plain `forgectl` call with no question.

## Commands

You type every command. Claude cannot start one.

| Command | What it does |
|---|---|
| `/forge:start <idea>` | Starts a feature. With no text it resumes the feature of the branch. |
| `/forge:approve <gate> <id>` | Approves the gate that was proposed. Type the exact line that propose printed. The id is required. `/forge:approve adopt` adopts a feature from a clone. |
| `/forge:approve D-nnn <id>` | Records your decision. Forge asks for it when a decision lets a check pass. Type the exact line that forge printed. |
| `/forge:change <text>` | Changes an approved document. The gate closes until you approve again. |
| `/forge:pause` | Switches the gate off for the feature of this branch. `/forge:start` resumes it. |
| `/forge:status` | Prints the phase, the open gate and the next step. |
| `/forge:doctor` | Checks this machine and the install. |
| `/forge:lessons` | Lists your lessons. You accept or retire each one. |
| `/forge:quick <text>` | A small change with no documents and no gate. |
| `/forge:review` | Reviews the whole branch. |
| `/forge:attack` | Runs the attacker against the business rules. |
| `/forge:fix <text>` | Handles a bug that escaped, a review comment or a CI failure. |

## What runs in every project

Forge registers hooks for edits, shell commands, skills, session start, compaction, subagents and stop.
In a project with no active forge feature a hook ends at once. The cost is about 85 ms per tool call.

The gate fails closed. Where Node cannot start, every Edit, Write and shell call is blocked in every project.
It stays blocked until Node works again or forge is disabled. See the next section.

## Switch forge off

- One feature: `/forge:pause`. `/forge:start` switches it on again.
- One repository: run `claude plugin disable forge@forge --scope local` in that repository. Then open a new session.
- The whole machine: `claude plugin disable forge@forge`.

Do not use `disableAllHooks`: it also stops your own hooks.

## Update

Read [Changes](#changes) first. A pinned install cannot be changed in place, so an update is three commands:

```
claude plugin marketplace remove forge
claude plugin marketplace add https://github.com/Gribok4E/claude-forge.git#forge--v<new version>
claude plugin install forge@forge
```

Then open a new session. Your lessons and the features in work are not touched. A new version can ask for one new approval: [Changes](#changes) says when.
`claude plugin update forge@forge` alone does nothing on a pinned install.

## Uninstall

Remove the leftovers first, because the cleanup command leaves with the plugin.

1. In each repository with a forge feature: finish it or run `forgectl clean`. `/forge:doctor` lists leftovers of old features.
2. `claude plugin uninstall forge@forge`
3. `claude plugin marketplace remove forge`
4. Optional: back up your lessons before deleting the personal folder (`FORGE_HOME`, otherwise `CLAUDE_CONFIG_DIR/forge/`, otherwise `~/.claude/forge/`). After stopping the launchers, check for leftovers in `<git common dir>/forge/`, `<os temp>/forge-<repo hash>/`, `<os temp>/forge-norepo/` and each checkout’s `.dev/`. Remove only files you no longer need.

What stays: `docs/<feature>/` in your repositories (plain documents) and your commits.
After the uninstall `/forge:approve` is plain text for Claude.

## Your data

Nothing is sent anywhere.

| Data | Place | Details |
|---|---|---|
| Lessons, pending lessons, taste, metrics, config and caches | `~/.claude/forge/` | `FORGE_HOME` takes precedence over `CLAUDE_CONFIG_DIR/forge/` and the default. The last doctor run is saved in `cache/doctor.json`. |
| Ledger, approvals and evidence | `<git common dir>/forge/` | Local to the repository and its worktrees. |
| Command output | `<git common dir>/forge/<feature>/logs/` or `<os temp>/forge-<repo hash>/logs/` | Outside a repository, logs go to `<os temp>/forge-norepo/logs/`. Check logs before sharing them. |
| Temporary files | `<os temp>/forge-<repo hash>/` | Temporary checkouts and run files for this repository. |
| Launcher state | `<checkout>/.dev/` | Run files, secrets, logs, test results and traces. |
| Hook input and environment | Process memory | Scripts read named variables. A report for pasting is redacted first. |
| Home paths, user name, host name, git identity, account ids, e-mail | This machine | A release test fails when a tracked file holds one. |

## Support

"Tested" means that a person ran the checks there. Nothing else is called supported.

| System | Session | State | Note |
|---|---|---|---|
| macOS | Terminal CLI | tested | probes on Claude Code 2.1.332 |
| macOS | Desktop app, local | not tested | run: forgectl guide machine-check |
| Windows | Terminal CLI | script tests only | the script tests pass in CI; run: forgectl guide machine-check |
| Windows | Desktop app, local | not tested | run: forgectl guide machine-check |
| Linux | Terminal CLI | script tests only | the script tests pass in CI; run: forgectl guide machine-check |
| every system | Cloud, claude.ai, Cowork | not supported | no user plugins |

## Limits

1. The gate prevents mistakes. It is not a security boundary. The shell guard is best effort: it reads the common write forms (`>`, `>>`, `tee`, `sed -i`, `cp`, `mv`, `git apply`), not what a program such as `node -e` writes.
2. One repository per feature. Edits in a second repository or a submodule are not gated.
3. Forge never pushes and opens no pull request. It prints the command and the text.
4. Where Node cannot start, every Edit, Write and shell call is blocked in every project until Node is fixed or forge is disabled.
5. Forge installs nothing. A missing tool turns checks into "not verified".
6. The data-target check reads config files and listed environment names. A host that code builds at run time is not seen.
7. Linux and Windows: the script tests pass in CI, but no person ran the guide `machine-check` there. Windows has no sandbox, so the approvals of forge are not protected against a model there. The browser checks ran with a real browser on macOS and, in the script tests, on Linux: forge talks to the browser through a pipe.
8. Not supported: claude.ai, Cowork, cloud sessions, desktop SSH and WSL sessions, `claude -p --bare`.
9. Headless runs: every question of the shell guard is a deny.
10. Lessons are personal and stay on one machine. They are not synced.
11. Evidence is valid for the machine that ran it. A teammate adopts a feature and verifies again.
12. A hook or formatter of your own that rewrites an approved document closes the gate. Approve again.
13. Deep mode needs workflows. Without them forge uses standard depth.
14. Every collaborator of a personal GitHub repository can push. Install a tag and read "Changes" before an update.
15. Later than 1.0: features across several repositories, push and pull request by forge, a hash-chained ledger, a file watch, replay tests for lessons.

## Report a problem

Run `forgectl doctor --report` and paste the output. Home paths, names, e-mail addresses and ids are redacted in it.

## For maintainers

- Develop on a branch of the source checkout. Keep the checkout outside `~/.claude`. Normal sessions load only the installed release.
- Test: `node plugins/forge/tests/run.js`. A part of a file name runs only the matching files: `node plugins/forge/tests/run.js portability`.
- Release:
  1. Raise `version` in `plugins/forge/.claude-plugin/plugin.json`. Add `### <version>` with the changes under "Changes". List each change of `hooks/` and `scripts/`.
  2. Merge to `main`. Run `node tools/release.js`.
  3. Push `main` and the tag yourself. Then run `node tools/release.js --verify-install`.
  4. Update your own install like every user (see "Update").
- The rules for a change of forge itself are in `CLAUDE.md`.

## Changes

### 1.2.5

- The launcher stops a stack only if verification called `up` and the stack was down before the run. If shutdown fails, the run files and secrets stay in place for the next attempt.
- The data table and uninstall steps list the log folders, temporary files and personal folder overrides.

Changes of the code:

- `scripts/lib/taskloop.js` looks for a task commit after the start of the current round. A damaged held test index stops the command before it replaces any files.
- `scripts/lib/launcher.js` lists unreadable test reports. `scripts/lib/coldstart.js` fails the test step or the dead target check if any report is unreadable.
- `scripts/lib/doctor.js` reports a failed check when it cannot read the checks folder. `scripts/cli.js` keeps extra check lines out of JSON and redacted reports.
- `scripts/lib/proc.js` keeps collecting child output when a write to the log fails.
- `hooks/` did not change.

### 1.2.4

A test fix only. Forge itself behaves as in 1.2.3.

- Tests: a test that needs the pid of a process that has ended uses 2147483645. No system gives this pid to a process. Before, the tests used the pid of a child that had ended, and Windows sometimes gave that pid to a new process during the test. Then two clean tests failed on Windows.

Changes of the code:

- `hooks/` and `scripts/` did not change.

### 1.2.3

The script tests pass on Windows now. Forge itself behaves as in 1.2.2.

- Support: Windows with the terminal CLI is "script tests only", like Linux. `/forge:doctor` on Windows prints "script tests only here". No person ran the guide `machine-check` on Windows or Linux yet.
- Limits: item 7 names Windows with Linux, and says that Windows has no sandbox.
- CI: the Windows jobs must be green too. Their time limit is 60 minutes.

Changes of the code:

- `hooks/` and `scripts/` did not change.
- `rules/support.json`: the Windows row of the terminal CLI.

### 1.2.2

Two fixes of `forgectl clean`, and a first set of fixes for Windows. Linux is now "script tests only".

- `forgectl clean --drop <worktree>` under the sandbox: forge refuses and deletes nothing, also when the worktree has no changes. Before, git deleted the folder with its uncommitted files and then stopped at the record. The output prints the git commands for a terminal outside Claude Code, also for the branches of these worktrees.
- `forgectl clean --drop <branch>` for a branch whose worktree is still there: the message names the real reason and the command that drops both. Before, it said "is never deleted by forge". That text stays for what forge never deletes, such as the main worktree, the current branch and the base branches.
- A cold start no longer fails when a temp folder cannot be deleted at the end. The record names the folder under `left`. A folder in the temp root of forge stays in the list, and `forgectl clean` removes it later. On Windows a process that has not ended yet holds its folder.
- Support: Linux with the terminal CLI is "script tests only". The script tests pass in CI there. Windows stays "not tested".
- Windows tests: the CI run uses a temp folder with a long path, and tests no longer expect a sandbox, a letter case of `.cmd`, a launcher named `dev` or a process start time there. The run on Windows is still not required to be green.

Changes of the code:

- `hooks/` did not change.
- `scripts/commands/clean.js`, `scripts/lib/cleaner.js`: the two fixes of `forgectl clean`.
- `scripts/lib/coldstart.js`: the delete of the temp folders never throws.
- `scripts/lib/ctx.js`, `scripts/lib/protected-sandbox.js`: the ctx holds the platform, and the sandbox line reads it. The behaviour does not change.
- `rules/support.json`: the Linux row.

### 1.2.1

The repository is public and has a licence. Two small fixes for Linux and Windows. On macOS forge behaves as in 1.2.0.

- Licence: MIT. The file `LICENSE` is new.
- The install needs no stored credential any more. The section "Check your access" is gone.
- The tests run on every push to `main` and on every pull request. Before, they ran by hand only. macOS and Linux must be green. Windows runs too, but some tests still fail there and do not stop the run.
- `lib/coverage.js`: a coverage report that names a file in another letter case is matched on a file system that tells case apart (Linux).
- `lib/selfwalk.js`: the global git config is `/dev/null`. Git for Windows refuses the Windows name of the null device.
- Tests: the case checks, the real-browser checks and one cold start check hold on Linux. The four real-browser tests are skipped on a runner where the browser does not start in 8 seconds.
- `tests/canary.test.js`: one test used a `node --test` line that works on Node 26 only. It now works from Node 22.

Changes of the code:

- `hooks/` did not change. In `scripts/` only `lib/coverage.js` and `lib/selfwalk.js` changed, as written above.
- `tests/release.test.js`: the release tests expect the file `LICENSE`, the new licence line, and a CI file with pinned actions that starts by itself.

### 1.2.0

Read this before you update with a feature in work:

- The gate `spec` closes once when the feature touches domain rules, because the hash of a rule also holds its area name now. `forgectl status` says so. Claude runs `forgectl propose spec`, then you type the line that it prints.
- A feature at the gate `ui-kit` or `ui-flows` needs one recorded UI review. A review round of size M or L needs a recorded run of `forge:reviewer`. At depth deep forge only warns.
- An accepted risk, a destructive data change or an accepted size can ask once for the record of your decision.

What you notice:

- The id in `/forge:approve <gate> <id>` is required. Without it forge refuses and prints the full line. Only `/forge:approve adopt` works without an id.
- A decision that lets a check pass counts only after you record it. Forge prints `/forge:approve D-nnn <id>`. Type that line, then Claude runs the command again. This covers `task red` and `task hold` with `--unchanged`, `task retry`, `task reopen-test --decision`, `review-check` with `--accepted`, `--deferred` and `--more`, `targets confirm --accept`, `risk D-nnn`, a destructive data change and `size-accepted`. The gate `finish` lists every ID that passed with `--unchanged`.
- While code is locked, the shell may not write a code file, in the main session and in a subagent, with `>`, `>>`, a heredoc, `tee`, `sed -i`, `cp`, `mv` or `git apply`. Documents of the feature and files outside the repo stay allowed: send a log there. `git commit -n` is refused like `--no-verify`.
- Forge remembers the git folder of an armed feature. After you move, rename or copy the repository, code is locked until you adopt the feature again: `forgectl propose adopt <feature>`, then `/forge:approve adopt`. Git worktrees keep working. When another repository sits in the folder now, type `/forge:pause`.
- One repository under two paths with one personal folder (for example a dev container that mounts `~/.claude`) counts as moved. Use another `FORGE_HOME` in the container.
- An adoption does not take over the approvals of a milestone or of `finish` without fresh final evidence on this machine.
- A change that adds an AC, AB, S or FL with no coverage row in the approved plan also needs a new approval of the gate `plan`. `forgectl change impact` names the missing rows. The same holds for an ID that was written by hand, with no `/forge:change`: after the approval of its document, `forgectl next` names it. A change that adds no ID gets no extra gate.
- A finding that is reported again after its fix is opened again under the same ID.
- `forgectl clean --keep prune,<ids>` keeps the worktree records and branches that the sandbox blocks. The finish report lists what you keep, with one command and your reason for each. A command that deletes work is marked. `forgectl clean --check` names your commands first when the sandbox blocks the removal.
- When the sandbox stops `git worktree remove` after git deleted the folder, `forgectl clean` says so: it lists each deleted folder and how many uncommitted files were lost. Before, it printed `removed 0` and counted the worktree as blocked.
- The gate `spec` says who closed a checker finding: Claude alone, or Claude with your answer in `D-nnn`. The finish report says who rejected a review finding: Claude or a verifier.
- `forgectl cite` shows the form of a `checked:` entry that it cannot read. When an entry is missing, `cite` and `lint` name the entry and the `check:` text to write after it.
- The list "Not verified" has one line for a skipped step, with its milestones, runs and reason. It names `./dev` only in a repository that has it.
- `/forge:lessons accept <n>` refuses a candidate that you did not see in `/forge:lessons`.
- Size M and L: a scope decision may name a task card of `plan.md` as its carrier. A card that was withdrawn while its task is open gets a refusal with the way back.
- Size S with UI mode S: `propose spec` refuses while the folder `docs/<feature>/ui/` is missing.
- A red run shows what failed: the failed tests with their messages, or the last lines of the output. A line that looks like a secret is hidden. This holds for `task`, `verify`, `wave merge`, `coldstart` and failed background jobs. A refused `propose` prints the lines of the red checks, and a proposal prints the items that its summary lines leave out.
- After a change, a changed ID of a red task needs a new failing test, also after `task reopen-test`.
- `task start` takes a new test file of its card also when the task before it was committed but not yet recorded as done.
- A test that you reopen stays open after `task start` until the next red run. `task red` names the way out when no test can fail.
- A plan that is approved again in the middle of a milestone does not move the start of the milestone any more. The sabotage run, `diffcheck` and the review see all its code. A sabotage run with no planted fault prints the reason, not `PASS`, and the gate summary shows it.
- `lint plan` refuses a `rules:` line with rows, and rows of a later milestone whose rule is in no card there. It prints the right form.
- `lint plan` takes a fix card with `covers: FD-nnn` when the finding is recorded. An unknown finding ID is refused with the way out.
- `review-check close --fixed` takes every commit name that git knows: `HEAD~1`, a tag, a short id.

Changes of the code:

- `hooks/hooks.json` did not change.
- `scripts/lib/evidence.js`, `sabotage`, `diffcheck`, `reviewpack`, `taskloop`, `scripts/gates/milestone.js`: one start commit per milestone, and no empty sabotage proof. `scripts/lib/plandoc.js`: the rows of rules, and finding IDs in `covers`. `scripts/lib/findings.js`: commit names.
- `scripts/lib/decisions.js` (new), `scripts/typed/approve.js`, `taskloop`, `findings`, `targets`, `rules`, `designdoc`, `plandoc`, `tiercheck`: the sealed event `decision.recorded` and the checks that ask for it.
- `scripts/lib/pins.js` (new), `hook-entry`, `registry`, `armed`, `ctx`, `store`, `scripts/typed/pause.js`: the pin of the git folder, in the protected part of the personal folder.
- `scripts/lib/shellwrites.js` (new), `scripts/hooks/pre-shell.js`, `scripts/hooks/pre-write.js`, `scripts/lib/shellguard.js`, `rules/danger.json`: the shell write check and the rule `git-commit-n`. A relative path to a folder of forge is read from the folder of the shell. The quoted text of `forgectl note` may name such a folder.
- `scripts/lib/specdoc.js`, `state`, `check`, `gate`, `card`: the new hash of a domain rule and the texts of the update.
- `scripts/lib/changeimpact.js`, `control`, `events`, `scripts/commands/change.js`, `propose.js`, `scripts/typed/approve.js`, `check`: new IDs without a coverage row hold the gate `plan`. `scripts/lib/tracelib.js`: the carrier rule T21.
- `scripts/lib/adopt.js`, `scripts/gates/adopt.js`, `spec.js`, `ui-kit.js`, `ui-flows.js`, `finish.js`: the new refusals.
- `scripts/lib/findings.js`, `reviewpack`, `ui-packet`, `cleaner`, `finalreport`, `lesson-write`, `lessons-typed`: reopened findings, the recorded reviewer, kept items, the list of shown lessons.
- `scripts/lib/failfacts.js` (new), `taskloop`, `steps`, `wavemerge`, `bg`, `scripts/cards/jobs.js`, `scripts/commands/task.js`, `verify.js`, `propose.js`, `wave.js`, `coldstart.js`: failures on the screen, reopened tests, one way out per refusal.
- `scripts/lib/cleaner.js`, `finalreport`, `verifymd`, `notverified`, `coverage`, `cites`, `speclint`, `done`, `scripts/commands/clean.js`, `lint.js`, `scripts/gates/spec.js`, `finish.js`: the texts of cleanup, findings, cites and "Not verified".
- `scripts/lib/treeid.js`: an edit of the same size in the second of the last `git add` was not seen, so old evidence could count as fresh. `scripts/lib/baseline-worker.js`: the event is written before the job ends.

### 1.1.0

Fixes from an attack test of the plugin and from real runs.

What you notice:

- `propose` prints the approve line with an id, for example `/forge:approve spec cbf51c`. Type that line. The id is optional, but with it you approve exactly the text you saw.
- Tier S needs a baseline run before the spec gate. In a repository with no tests forge asks you first.
- Tier S: the decisions log does not count in the budget of 120 lines.
- The sandbox block has no entry for `.git/worktrees` any more. `forgectl clean` prints the git commands for your terminal when the sandbox blocks it.
- A task card of an approved plan can be withdrawn: `### T-004 (withdrawn)` with the line `- merged-into: T-003`. A deleted card is refused at the milestone, not only at the end.
- `propose` refuses a document that is already approved with the same text. Before, it printed a line that `/forge:approve` refused.
- `forgectl clean --keep` also keeps a branch that forge could remove. The branch stays after the approval of finish too.
- `forgectl lint design`, `quality` and `plan` run the checks of these gates without a proposal.

Changes of the code:

- `scripts/`, approval: the approval hashes the documents themselves. Adopt builds the approvals again from `verify.md`.
- `scripts/`, hooks: the shell guard refuses more ways around the gate and fewer harmless commands. The end of a spec-checker run stores its rows, and an open blocker row stops the spec gate.
- `scripts/`, task loop: an ID that moved to another card, a test shared by two cards and a card with tests only can be finished. After a baseline with no tests only the first task needs no red run.
- `scripts/`, task loop: a failing test counts for the card of the first ID in its name. The test author does not start when it could store nothing. A new test file of the card may exist before `task start`.
- `scripts/`, baseline: "no tests" is asked once per base commit.
- `scripts/`, evidence: an edit of the same size in the same second as the last `git add` is seen now. Before, old evidence could count as fresh.
- `scripts/`, verify: files outside the task cards are red at every level. The files that forge writes itself are accepted only when they equal the approved rules.
- `scripts/`, review and finish: stricter rules for rejected and refuted findings. The finish report says if the attacker ran again after the last code change.

### 1.0.0

First release.

- `hooks/`: the gate for edits, the shell guard, the proof of a typed command, the resume card, the role rules for subagents.
- `scripts/`, core loop: the `forgectl` CLI, the control folder with the ledger, typed approval, proposals, status and next, doctor, the data-target check, the task loop, verify, the done list, the finish gate with the report and the pull request text.
- `scripts/`, hardening: quick changes, review rounds, the attacker, fixes, lessons, the quality and start-up checks.
- `scripts/`, screens: the gates `ui-kit` and `ui-flows` with the browser checks.
- `scripts/`, scale: waves of parallel builders, deep mode, programs of tier L.

## Licence

MIT. See [LICENSE](LICENSE).
