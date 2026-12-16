Used by: phase `ui` after the gate `ui-kit`, until the gate `ui-flows` is approved (steps U6 to U9)
Reads: `ui/map.json`, the approved kit, the pilot, `ui/brief.md`, `decisions.md`
Exit: forgectl next

Start agents only with `forgectl brief <role> --mode <mode> [--part <x>]` and the prompt `brief: <path>`. At most `maxParallel` agents at once.

1. Run `forgectl ui gen --stubs`. It writes one stub per screen with every anchor and every state block.
2. Start the designers:
   - mode `screens`, one per cluster of `map.json` (8 to 12 screens each): `--part <cluster>`;
   - one in mode `nonscreen` (emails, print pages, exports, system pages).
   After a rate-limit error halve the number and run `forgectl incident`. While they run you may do steps 3 to 6 of `forgectl guide design` (documents only).
<!-- forge:if depth=deep -->
   Deep depth: build every brief first (`forgectl brief designer --mode screens --part <cluster>`, one for `nonscreen`, one for `kit-add`). Then run `forgectl deep start ui-screens` and pass the brief paths. It prints "unknown": start the agents by hand as above. The result has `counts.failed` above 0: run `forgectl incident` for each failed agent. A workflow script cannot run it.
<!-- forge:end -->
3. Each answer: run `forgectl ui check --files <its files>`. Red: one designer in mode `fix` with at most 3 files.
4. All are back: start ONE designer in mode `kit-add` for all lines of `kit/requests.json`. It writes only `kit/additions/`. Then `forgectl ui gen` and `forgectl ui check --flows`.
5. Run `forgectl ui gen --handoff`, then `forgectl ui shots`. In parallel:
   - `forge:ui-reviewer` in mode `review`, one per flow packet (`--part <packet number>`);
   - `forge:ui-reviewer` in mode `walk`, one per role;
   - `forge:spec-checker` and `forge:attacker` on `handoff/trace.md` (`--part ui-trace`). They do not see each other.
   Then `forgectl ui check --findings <round>`. The gate `ui-flows` refuses when no reviewer answer was recorded after the approval of `ui-kit`. Then one reviewer in mode `refute` on the open blocker and major rows. Fix loop: at most 2 rounds.
<!-- forge:if depth=deep -->
   Deep depth: at most 3 fix rounds, and a second reviewer alone per flow packet. Build every brief first (review and walk per packet, one `--mode refute`, the two `--part ui-trace` briefs). Then run `forgectl deep start ui-review` and pass the brief paths. It prints "unknown": start the agents by hand as above. The refute pass runs inside it; run `forgectl ui check --findings <round>` after it. The result has `counts.failed` above 0: run `forgectl incident`.
<!-- forge:end -->
6. Start one designer in mode `polish` on the default cells of the top flows. Run `forgectl ui check --flows` again.
7. Business points you are not sure of become "Business questions" on the page: at most 5, each with a recommended answer.
8. Run `forgectl ui page`. Print its output and the step line. Stop. Rounds work as in `forgectl guide ui-kit`, steps 9 and 10.
   - A comment of the kind "our business works differently": give it to the spec-checker. It may need `/forge:change` on the spec.
9. The user is happy: commit the UI sources with explicit paths. Run `forgectl propose ui-flows`. Show the summary. Stop. The user repeats the exact line that propose prints: `/forge:approve ui-flows <id>`.
10. After the approval: `forgectl ui gen --handoff --check`, then `forgectl next`.

Rules:
- Never edit a file of the approved kit. A missing part: a line in `kit/requests.json` and the class with `data-kit-pending`. To change an approved part the user types `/forge:change "<what>"`.
- `forgectl ui check --flows` must show `data-kit-pending` = 0 and every request `done` before the proposal.
- A screen that shows a contradiction in the spec: the designer reports `NEEDS_SPEC`. It is a blocker. The user runs `/forge:change`. Other flows go on.
- Two clusters ask for one component in two shapes: mode `kit-add` sees all requests in one batch. It makes one component with variants, or asks one question with both cells.
- An open major after 2 fix rounds stays on the page as a "now / proposed" pair and is printed under "Weakened".
- After a change of an approved UI file run `forgectl ui check --impact`. It names the cells, flows and milestones that moved.
- 60 screens or more: clusters of 8 to 12, sittings split by role, or split the feature.
