Used by: `/forge:change <text>` in tier S, M and L, when an approved document must change
Reads: the text the user typed (it is in the skill message), `decisions.md`, the approved documents
Exit: forgectl change status

1. Add a row to the log of `decisions.md` (tier S: the part "Decisions" of `spec.md`): the next `D-nnn`, kind, state `decided`, the date of today, origin `change`. `carrier` names the IDs that hold the answer (R, AC, BR, A). A `scope` decision may name a task card `T-nnn` that is in the plan. The answer holds the words of the user, unchanged. Business questions go to the user first (`forgectl guide asking`).
2. Run `forgectl change open D-nnn`. It prints the approved gates and the documents you may edit.
3. Edit the documents from the top down: `spec.md`, then `design.md`, then `plan.md`. Change only what the request needs. A new AC, AB, S or FL needs its coverage row and its task in `plan.md` now, in the same change (tier S: a new AC, in the plan part of `spec.md`). Without the row code stays locked after the other approvals, until the plan with the row is approved. Do not edit code: it stays locked. A done feature is reopened by `change open`: it ends with a new approval of `finish`.
4. Commit the documents (tier M and L): `git add docs/<feature>` and `git commit -m "docs: change D-nnn"` (the subject form of `forgectl guide git`, at most 72 characters; never the feature name in the subject).
5. Run `forgectl change impact`. Read the whole list. It names the changed IDs, the tasks and milestones whose proof is out of date, the tests to rewrite and the gates to approve again. A new ID without a row in the approved plan adds the gate `plan`. A line `before forgectl propose plan` names the missing rows: write them, commit, run `forgectl change impact` again. No new ID: no extra gate.
6. For each gate of the last line, in the printed order: run `forgectl propose <gate>`, show the summary, stop. The summary shows only the delta. The user repeats the exact line that propose prints: `/forge:approve <gate> <id>`. A document edited after the impact run: run `forgectl change impact` again first, the gate asks for it.
7. Run `forgectl change status`. It must print `closed`. Then run `forgectl next`.
8. After the approvals do what the impact list named: `forgectl task reopen-test <file> --reason "change D-nnn: <why>"` (10 characters or more) for each test that the list marks `(frozen)`, then each affected task again through red and green. A red task that the change hit needs this too: `task green` refuses its old red run. A new AC has its task card in the plan: start it. An affected milestone is verified again. You write `test-guide.md` and the request file again. A script writes `verify.md`.

Cases:
- An edit made by mistake: `forgectl change revert <file>` writes the approved text back (`spec.md`, `design.md` or `plan.md`; for `plan.md` only the part above the marker). No change record is needed.
- Only task cards below the marker of `plan.md` change: no gate closes and no change record is needed. To drop or merge a card: `forgectl guide plan`, the part "After the approval".
- A rule row moves to another rule (a split): remove the row from the old table, give it a new ID in the new table, and put the line `- BR-004.5 (withdrawn)` under the old table. Never write "(withdrawn)" inside a table row.
- Nothing is approved yet: edit the document and propose it. `forgectl change open` refuses.
- The change needs more than tier S allows (a data change, a contract, a second component, more than 12 AC): ask the user, then run `forgectl change tier M`. A lower tier is not possible in a running feature.
- Program documents (tier L): do steps 1 to 6 on the program branch with the gate `product`.
- A new ID is not wanted any more, and its document is approved: mark it there (`- AC-002.3 (withdrawn)`), commit, run `forgectl change impact`. Only the gate of that document is approved again.
- One change at a time. A second `/forge:change` waits until `forgectl change status` prints `closed`.
