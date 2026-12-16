Used by: every gate, from the proposal to the typed approval (all tiers; S has the gates `spec` and `finish`, M adds `design`, `plan`, `m<N>` and the UI gates, L adds `product`)
Reads: the summary that `forgectl propose <gate>` printed
Exit: forgectl propose <gate>

1. Finish the document of the gate. Run `forgectl propose <gate>`.
2. `REFUSED`: fix what the line names, run it again. Do not show a half proposal.
3. Show the printed summary to the user as it is. Add at most 5 lines of your own: what you are least sure about.
4. The id is required. Last line of your reply: the exact approve line that `forgectl propose <gate>` printed, `/forge:approve <gate> <id>`. The user repeats that exact line alone on one line. Then stop. Do not ask with a question card. "ok" or "yes" is not an approval: say so and repeat the line.
5. Behind the gate: standard depth runs scripts only; deep depth may run read-only preparation (C17). Never edit a presented document while you wait. If you must, propose again.
6. The user writes feedback instead: change the work, run `forgectl propose <gate>` again. Milestone: `forgectl rework` first. After the note "rejected 3 times": stop and ask what is wrong at the root.
7. After `FORGE OK approve`: run `forgectl next`. `FORGE OK approve D-nnn` records a decision: run the command that asked for it again.
8. After `FORGE REFUSED`: tell the user the reason in one sentence and do what the text names. Never run `typed.js` yourself and never call the Skill tool for it.
9. Existing repo with a committed feature and no control folder: run `forgectl propose adopt`, show it, the user repeats the exact line that propose prints: `/forge:approve adopt <id>`.
