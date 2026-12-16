Used by: discover, spec, the UI rounds, change and fix, whenever the user must decide something (all tiers and depths)
Reads: the open questions, the sources already read, the glossary of `docs/domain.md`, the decisions log
Exit: forgectl lint decisions

1. Before a round: drop every question that a source already answers without conflict. State it as a fact with its source under `Taken from sources`. The user may say no.
2. Ask all open questions whose earlier answers are settled, in one round. Order: scope cuts first, then questions that remove other questions, then choices that are costly to change, details last.
3. Form. Up to 4 questions: one question card. More than 4: a numbered list in chat. Each question:
   - one sentence, words of the glossary only; an ID always with its title;
   - 2 to 4 options, lettered; one line per option that says what changes in the product. No change in the product: do not ask;
   - `today: <behaviour> at <path:line>` when an option changes present behaviour; `changes BR-014 <title>` when it breaks a rule;
   - `Recommended: <letter>, because <basis>`. The basis is a rule ID, a `path:line`, a ticket, or `common practice, no source`. No basis at all: no recommendation, neutral order.
4. First line of a round: `Round <n> of about <m>. <k> questions.` Last line of a list round: `Answer like: 1a 2c 3: your own text. "rec" takes every recommended answer.`
5. `rec` is recorded per decision as `picked: recommended` with the basis. A decision with the basis `common practice, no source` goes to `Needs your eyes` in the gate summary.
6. A card that closed with no choice, a half-filled card and a bare "ok" to a list are not answers. Ask again. Write nothing to `decisions.md`.
7. Free text: split it into single statements, record each, and show them back as the first lines of the next round: `I recorded: ... Say so if wrong.`
8. Every answer goes through the business check of the discover guide before a document changes (rule 10).
9. Round limits: tier S 1 round, tier M 4, tier L 6. At the limit ask one question: `Answer the last <n> now, or take my recommended answers as assumptions? They are shown at the spec gate.`
10. Subagents never ask. Their `Questions:` rows join the next round.
11. Technical details that are cheap to change are not asked: decide, log with `forgectl note "<text>"`, and they appear under `Decided by forge` at the gate.

Recorded decision: a decision that lets a check pass (`--unchanged`, `task retry`, `reopen-test --decision`, `--accepted`, `--deferred`, `--more`, `targets confirm --accept`, `risk D-nnn`, a destructive data change, `size-accepted`) counts only when the user records it.
- Write the answer as a `D-nnn` row and run the command. It refuses and prints the line `/forge:approve D-nnn <id>`. Show the user the text of the row and that line, then stop.
- The user types the line alone on one line. Then run the same command again. A later change of the row needs a new record. Every other decision needs no record.

New product: round 1 always holds goal, users, in scope, out of scope, first slice.
Existing repo: round 1 confirms the area and the word map (the user's word = the code name = the ticket word).
Depth deep and depth standard use the same style.
