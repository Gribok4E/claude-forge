Used by: tier S, the whole path on one page: one document, the gates `spec` and `finish`
Reads: `spec.md` of the feature with its parts "Decisions" and "Plan", `docs/domain.md`
Exit: forgectl propose finish

Tier S has one document, `docs/<feature>/spec.md`. It has no `design.md`, no `plan.md`, no milestone gate and no plan-check agent. It is for one component, no data change, no contract change and at most 12 AC.

1. Discover: one round of questions at most (`forgectl guide asking`). Write the answers into the part "Decisions" of `spec.md`.
2. Write `spec.md` from `templates/spec-s.md` (`forgectl guide spec`). Fill its part "Plan":
   - "Design notes": at most 10 lines, or `none`. More design means tier M.
   - "Coverage": every AC in exactly one row with its level. `manual` and `nv` need a reason.
   - "Verify commands": the block `forge-verify` with `task`, `milestone`, `final` and `results`. No `cd`, no shell operators. `results` names the result file the commands write (`<glob> trx|junit`), never `none`. Node: see the comment of the template.
   - "Tasks": one line per task: `- [ ] T-001 <title> (files: <globs>)`.
3. Run `forgectl targets`, show the map to the user and wait. Then run `forgectl baseline env` and `forgectl baseline run`. Tests that fail at the baseline stay excluded: tell the user. Red and no tests ran: look at the base commit first. No test project, no test folder or an empty one: the verify block is not wrong. Ask the user "no tests?" now, before `forgectl propose spec`. On yes run `forgectl baseline run --none`. Then only the first task needs no red run. Every later task is test-first. Any other red: fix the verify block and run it again.
4. Commit `spec.md` and the domain file (when you wrote or changed it) with one docs commit. Verify and `forgectl task start` count an uncommitted domain file as uncommitted code. Then run `forgectl propose spec`. The gate checks the plan part and the tier. Show the summary and stop (`forgectl guide approval`). The user repeats the exact line that propose prints: `/forge:approve spec <id>`. This approval unlocks code.
5. The lint says `Tier S does not fit`: tell the user the reasons and ask. On yes run `forgectl change tier M`. `spec.md` keeps its approval. The gates `design` and `plan` are then required, so code is locked again. Go on with `forgectl guide design`.
6. Build each task in order (`forgectl guide build`): `forgectl task start <T>`, the failing test, `forgectl task red <T>`, the smallest code that passes, `forgectl task green <T>`, one commit. Each AC ID and each rule row ID of the spec (`BR-nnn.n`) is in the name of a test. Tier S task red does not check this; the final verify does. A reopened card that covers no IDs, when the behaviour did not change: `task red` passes with `restart` and needs no new failing test.
7. After the last task: finish (`forgectl guide finish`). Finish runs `forgectl verify --final`; do not run it before. Finish is: one review, `test-guide.md` from `templates/test-guide.md` (section `## Final`), the report, one commit of the documents, then `forgectl propose finish`. The user repeats the exact line that propose prints: `/forge:approve finish <id>`. The user pushes by hand.

Cases:
- A fix after the build (review finding, `/forge:fix`): the card goes into `docs/<feature>/fixes.md`, not into `spec.md`. The gate `spec` does not hash `fixes.md`. Example:
  ```
  ### T-002 Refuse an empty name
  - milestone: finish
  - covers: FD-001
  - files: src/Names/**, tests/Names.Tests/**
  - tests: an empty name is refused
  - size: S
  - risk: low
  - parallel-safe: no
  ```
- `task start` refuses while code is locked. A card added to `spec.md` by mistake: `forgectl change revert spec.md`.
- `spec.md` must change after its approval: the user types `/forge:change <text>` (`forgectl guide change`). An edit by mistake: `forgectl change revert spec.md`.
- The change is even smaller (a rename, a text, a few lines): tell the user about `/forge:quick`. It has no document and no gate.
- A new screen forces tier M. A small UI change stays in tier S and is part of the gate `spec`. With UI mode S the folder `docs/<feature>/ui/` must exist before `forgectl propose spec`; it is missing: `forgectl ui init --mode S`.
