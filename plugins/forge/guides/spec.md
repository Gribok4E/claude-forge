Used by: phase 2 (spec), all tiers; size S writes one document with a short plan part
Reads: the decisions, the domain file, `templates/spec.md` (tier S: `templates/spec-s.md`), the output of `forgectl cite show --all`
Exit: forgectl propose spec

Words for the user: "size" for tier. An ID always goes with its title, for example `R-002 Voided invoices`.

1. Create `spec.md` in the docs folder of the feature from `templates/spec.md`. The Summary is the confirmed playback text and ends with the `Shape:` line. Size S: `spec.md` exists already (from `templates/spec-s.md`); its Summary says the change in at most 6 lines.
2. Requirements. Each `### R-nnn <title>` gets three lines: `source:` (a `D-`, a confirmed `BR-`, the ticket key or `idea`), `user-visible: yes|no`, and `Signals: ok=...; fail=...` in business words or `Signals: none (reason)`.
3. Criteria. One behaviour per `AC`, in the form `Given ..., when ..., then ...`. A user-visible requirement has one normal criterion and one tagged `[fail]`. A criterion about a calculation, a state, a permission or a limit gets a tag (`calc`, `state`, `perm`, `limit`) and an `Example:` with real values or rule rows. In an existing system the example may be present behaviour: `today 3 x 0.333 gives 1.00 at <path:line>: keep or change?`
4. There is no free list of edge cases. An edge case is a criterion, a rule row, a non-goal or an `N-`.
5. "Rule changes": one line per `BR-` that is new, changed or relied on. Each new or changed rule has a table in "Rules by example" (at most 16 rows; split the rule if it needs more). Each status field the feature touches has a state table. `forgectl lint spec --draft` prints each table gap as a question for the user.
6. "Abuse cases": for each sensitive tag of a touched rule (and for a new route) at least one row, or `n/a (reason)`. Each row ends as an `R-`, a rule row, or `risk D-nnn` (recorded by the user: `forgectl guide asking`).
7. Size M and L: "Personal data and secrets" holds one line per field, `- <field>: pii|secret (<note>)`, or `none`. Size S has no such section.
8. Never renumber. A removed item stays, for example `### R-003 (withdrawn)`. An empty section holds `none`.
9. Size S: fill the part "## Plan" as `forgectl guide small` says (coverage rows, verify commands, tasks). Size M and L: commit the documents (`spec.md`, `decisions.md`, the domain file) with one docs commit. The gate refuses documents that are not committed.
10. Run `forgectl lint all`. It runs the rules lint too (`forgectl rules lint` shows only that part). Fix until it is green, except the checker lines of step 11. The gate runs the same lints again. Over budget (`B01`, `B02`): do not shorten. Tell the user and run `forgectl intake retier --shape <shape>`.
11. Start the checkers in one message, in parallel, blind to each other:
    - `forgectl brief spec-checker --gate spec`, then `forge:spec-checker` with the printed prompt. Always, size S too. With a ticket: add its text to the prompt as quoted data.
    - `forgectl brief attacker --gate spec`, then `forge:attacker`. Size M and L: always. Size S: only when `forgectl lint all` prints `attacker: due`.
12. Sort each finding:
    - a contradiction, a criterion that cannot be tested, a cited line that does not support the rule, or a costly gap: a question for the user. At most 2 gap rounds (size S: one message), in the style of `forgectl guide asking`;
    - a cheap gap: a `D-` with `picked: default`;
    - not valid: `forgectl note "closed <severity> <kind> <ID>: <reason>"`. The gate shows each such note under "Weakened", with who decided: name the `D-` of the gap round when the user answered. Never close a contradiction or a blocker on your own: ask the user, then record the answer (a `D-` that names the ID). `propose spec` refuses a blocker row that nothing names.
    After the second gap round the rest becomes `A-` or `N-` and is shown at the gate. An accepted risk about money, personal data or another tenant is asked one by one. Other risks go into one list.
13. Run `forgectl lint all` again. Size M and L: commit the changed documents. Then run `forgectl propose spec`.
14. Show the output of `forgectl propose spec` unchanged and stop. Say: `To approve, repeat the exact line that propose printed, /forge:approve spec <id>, alone on one line. To change something, just write it.`
15. Feedback in place of an approval: record it as in "Any phase, any channel" of the discover guide, change the documents, and run `forgectl propose spec` again. It lists the changed IDs. After 3 rejections stop patching and ask what is wrong at the root.

The gate hashes `spec.md` and the blocks of the touched rules in the domain file, with the area name of each rule. Text right below a rule belongs to the rule, also without an indent. A later edit of one of them closes the gate again. An approval from before forge 1.2.0 closes once after the update: `forgectl status` says so and names the command. The decisions are not hashed: an answered `A-` or `N-` does not close it.
A green spec says the documents are consistent. It does not say the rules are right: the user checks the values of the line "Please check these values".
