Used by: phases Discover and Spec, all tiers (not quick); tier S only for the rules that the change touches
Reads: `spec.md`, the domain file, the decisions, `templates/parts/spec-rules.md`, the output of `forgectl rules lint`
Exit: forgectl rules lint

A business rule is proven by rows, not by prose. Each row becomes one test with the row id in its name.

1. After each interview round run `forgectl rules lint --draft`. Each printed gap is a ready question for the next round. Do not answer a gap yourself: the result of a business rule is always asked.
2. For each `BR-` that the feature touches, add a block from `templates/parts/spec-rules.md`:
   - a decision table under "Rules by example" (a `conditions:` table and an `examples:` table), or
   - a state table under "State machines" when the rule is a status flow, or
   - the line `no table: BR-nnn (reason)` for a fact without conditions.
3. Give every `BR-` in the domain file its tags in square brackets: `money`, `permissions`, `state`, `personal-data`, or none. Example: `- BR-007 [money] A gold member gets 10% from a total of 1000.`
4. Decision table rules:
   - Types: `enum`, `bool`, `range(step)`. Range partitions have no gap and no overlap: `0..99.99, 100..999.99, 1000..` with `range(0.01)`.
   - Every combination of partitions has exactly one result. `*` means any partition.
   - Every finite bound of a range has a row with that exact value.
   - Kinds: `normal`, `edge`, `abuse`. Row ids `BR-nnn.1` to `BR-nnn.89`. At most 16 rows: split the rule if it needs more.
   - A rule tagged `money` should have one line `property BR-nnn.90: <what must always hold>` (ids .90 to .99). Without it the lint prints a warning, not an error.
5. State table rules:
   - `field:`, `states:` with exactly one `(initial)`, final states marked `(final)`, `events:`, one table.
   - Every state can be reached. A state without an exit is `(final)`.
   - A final state has no row to another state. A row back to the same state is allowed, for example a replay: `| BR-002.2 | done | complete | done | - | edge |`.
   - A pair of state and event is listed once, or twice when both rows have a guard.
   - Do not list every rejected pair. The export adds each missing pair as a `REJECT` row with an id from `BR-nnn.101`.
6. Run `forgectl rules lint`. Fix until the first line ends with `GREEN`. A value you do not know is a question for the user, never a guess.
7. Abuse cases. The last line of the lint output names the categories that the tags select. Each tag of a new or changed rule needs one `AB-nnn` row of a category of that tag, or a line `n/a: <category> (reason of 3 words or more)`. A rule that is only `relied on` in "Rule changes" needs no row and no table.
   - Run `forgectl brief attacker --gate spec` and start `forge:attacker` with the printed prompt, in the same message as `forge:spec-checker`. They do not see each other.
   - Merge its rows as `AB-nnn`. The actor is `user`, `careless-user`, `insider` or `competitor`.
   - Each row ends as an `R-` or `AC-` of this spec, a rule row id, or `risk D-nnn` with a decision that the user answered and recorded (`forgectl guide asking`).
8. Accepted risks. Ask one question per risk when it touches money, personal data or another tenant. Other risks: one list, one question.
9. Stop when `forgectl rules lint` is green. `forgectl propose spec` runs it again and shows the edge rows, the abuse rows and the accepted risks to the user.
10. After the plan gate run `forgectl rules export`. It writes one file per rule into the folder of the plan line `rules-export:` (default `tests/rules/`) from the approved spec. Tests read these files. Never edit them by hand: `forgectl rules export --check` runs at every milestone.

Differences:
- Tier S: steps 2 to 6 only for touched rules. Steps 7 and 8 only when the lint prints `sensitive: yes`.
- Tier L: the full abuse register is written once in the product spec. A feature adds only its delta.
- Depth deep: one attacker per actor that has rows, at most 4.
- Existing repo: the scout first reports the present behaviour of each touched rule with `path:line`. A table row that differs from the code is a question for the user, not a fix.

A green lint says the tables are complete and consistent. It does not say the values are right: the user checks them at the spec gate.
