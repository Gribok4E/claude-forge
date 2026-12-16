Used by: finish (whole branch), the end of a milestone, a fix round, and `/forge:review`
Reads: the ledger (rounds, findings), the plan, `git log`, the lens files you write
Exit: forgectl review-check round

The loop. One round is steps 1 to 8. `<scope>` is `branch`, `milestone` (with `--milestone M<n>`), `fix` or `plain`.

1. Run `forgectl review-check pack --scope <scope>`. It prints the agents, their brief commands and the output paths.
2. Run each printed `forgectl brief ...` command yourself: an agent may not run it. Then start the printed agents in one message, each with its printed `brief: <path>` prompt. They read; they do not edit.
3. Write the JSON answer of each agent with the Write tool to its printed path (it is outside the repo). Run `forgectl review-check add <path>` for each file. Rejected items: send them back to the same reviewer once. Never repair them yourself. An answer `NO DIFF` or `NO BRIEF` is no review: write no file for it. Tell the user which command was refused, then start that reviewer again.
4. Verify each blocker and major. `add` prints the command, for example `forgectl brief reviewer --mode refute --part FD-007,FD-009`. Run it, then start a fresh `forge:reviewer` with the printed `brief: <path>` prompt. It gets the findings and the code, not the reasoning of the first reviewer. Its job is to prove each finding wrong. When it cannot, it names a failing test or a second place in the code. Write its answer to the printed path and run `forgectl review-check verdict <path>`.
5. Close refuted findings: `forgectl review-check close FD-nnn --rejected "<reason>"`. You may close a minor finding yourself, with a reason. A blocker or major with the verdict `unclear` goes to the user.
6. Fix confirmed findings test-first. One task card for each blocker or major (`covers: FD-nnn`, milestone `finish`), one card for all minor findings of the round. A card with `covers: FD-nnn` needs one failing test. A finding "missing test" on code that works: a card with `enabling: T-nnn` (the task that built the code) and no `covers`. Run `forgectl task start <T>`, `forgectl task red <T>`, `forgectl task green <T>`; one commit per task. Then run `forgectl review-check close FD-nnn --fixed <sha> --test <name>`. A wish for other behaviour is not a fix: the user types `/forge:change`.
   - Tier S: write the cards into `fixes.md` of the docs folder, never into `spec.md`. The gate `spec` hashes all of `spec.md`, so a card there locks code. A card of `fixes.md` is a full card (`### T-nnn` with the keys of a plan card), `milestone: finish`, and `covers:` only `FD-nnn`. An enabling card names its finding with `finding: FD-nnn`. `task start` refuses any other card.
7. Run `forgectl verify --final` (scope milestone: `forgectl verify --milestone M<n>`).
8. Run `forgectl review-check round`. It prints one decision:
   - `CONTINUE`: do what its `next:` line says, then step 1 again. The next brief holds only the new diff and the open findings.
   - `READY`: the review is done. Go back to the guide that sent you here.
   - `ASK`: stop. Show the open findings to the user. The user accepts or defers each one (a decision `D-nnn`: tiers M and L in `decisions.md`, tier S in the part "Decisions" of `spec.md`, which changes the approved `spec.md`: run `forgectl propose spec`, the user repeats the exact line that propose prints, `/forge:approve spec <id>`; then `forgectl review-check close FD-nnn --accepted D-nnn` or `--deferred D-nnn`), or grants one more round (`forgectl review-check round --more D-nnn`). Each of these decisions needs the record of the user (`forgectl guide asking`, "Recorded decision").

Agents per round (`pack` prints exactly these; do not start more):

| Scope, tier (size), depth | Round 1 | Later rounds | Who verifies |
|---|---|---|---|
| branch, S | 1 reviewer, all lenses | 1 reviewer | you: write the failing test. At most 2 rounds |
| branch, M or L, standard | 3 reviewers at once: correctness+tests, security+design, maintainability (with the practice table); plus `forge:ui-reviewer` when the feature has UI | 1 reviewer, all lenses, new diff only | 1 fresh reviewer for all blocker and major of the round. At most 3 rounds |
| branch, deep | the workflow that `forgectl deep start review` prints; its result file goes to `forgectl review-check add <path>` | the same on the new diff | inside the workflow. At most 5 rounds |
| milestone | 1 reviewer, with the practice table | 1 reviewer | you. At most 2 rounds. An open blocker or major is shown at the milestone gate |
| fix | 1 reviewer on the fix diff | 1 reviewer | you. At most 2 rounds |
| plain | 1 reviewer on the diff since the base branch, with the repo `CLAUDE.md` and the text of the user | none | none |

Rules:

- A finding is valid only with `file` and `line` of a file at HEAD, one ID in `refs` (a document ID or a practice ID `P-...`) and evidence of 20 characters or more. `add` refuses the rest.
- Severity: `blocker` = behaviour against an AC or BR, data loss, a security hole, a broken build. `major` = a likely bug on an edge case, a missing test for an AC, a broken design rule. `minor` = the rest. No layout or style findings.
- At most 10 findings per lens file. `add` keeps the 10 most severe.
- The practice table is part of the lens file in round 1 (scope branch) and in every milestone round. Each practice has one row: `ok` with file and line, `finding` with a finding that cites it, or `na` with a reason.
- A finding that was closed as `fixed` and is reported again by a later round is reopened with the same ID. Fix it again with a new commit and a new card. A repeat of a finding with another end (`refuted`, `accepted`, `deferred`) is recorded as `duplicate` and stays closed. The same holds for an old report: an answer of the round in which it was closed, or an attack file without a new attacker run.
- A reopened finding counts as new in its round, so the round limit still ends the loop. After the last round `round` says `READY` (all fixed) or `ASK` (the user decides).
- Tiers M and L, standard depth: `round` judges no round without a recorded run of `forge:reviewer` that ended before its answer was added. Never write the answer file yourself. Depth deep: only a warning at the gate `finish`, because forge cannot prove that it sees the agents of a workflow.
- A fixed blocker or major counts as open until its test is passed in a green verify of the current tree.
- A blocker or major is closed as rejected only after a verifier refuted it. Without that, only the user closes it (`--accepted D-nnn`).
- `refuted` counts only when the finding was in the refute brief (`--part FD-nnn`) and the verifier names a real `file:line` at HEAD.
- A `D-nnn` names each `FD-nnn` it accepts or defers. A finding the decision does not name stays open.
- One `D-nnn` grants only one more round. A second extra round needs a new decision.
- A rejected item keeps its lens unreported until the reviewer's repaired answer is added with `forgectl review-check add <path>`.
- You do not rule on your own code. You do not count rounds: `forgectl review-check round` reads them from the ledger.
- More than 2,500 changed code lines (branch, standard): `pack` splits the lens correctness+tests into at most 3 reviewers.
- The format of both JSON files is in `templates/findings.example.json` of the plugin. `forgectl review-check list --open` shows what is open.

`/forge:review` on a branch with a feature: one round of the scope the user named (`branch`, `M2`, or nothing: the diff since the last round), with records.

`/forge:review` on a branch without a feature (scope `plain`): `pack` and `add` record nothing. `add` checks the findings and prints them. Show them to the user. Fix only what the user asks for.
