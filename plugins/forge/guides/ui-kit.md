Used by: phase `ui` until the gate `ui-kit` is approved (steps U2 to U5)
Reads: `ui/brief.md`, `ui/map.json`, `spec.md`, `docs/domain.md`, `decisions.md`
Exit: forgectl propose ui-kit

Start agents only with `forgectl brief <role> --mode <mode> [--part <x>]` and the prompt `brief: <path>`. Start at most `maxParallel` agents at once (default 4). After a rate-limit error halve the number and run `forgectl incident`. An agent that failed or gave no answer: run `forgectl incident`.

1. In ONE message start in parallel:
   - one `forge:designer` in mode `map`;
   - three `forge:designer` in mode `look` (`--part a`, `--part b`, `--part c`). Each writes one token file. `forgectl ui init` set the axes.
   - Existing kit (mode `M-existing`): no look agents.
2. The map is back: run `forgectl ui check --map`. Red: one designer in mode `fix`, at most 2 rounds. Then start `forge:spec-checker` on the map (`--part ui-map`). The looks may still run.
3. Map card. Stop and show:
   - the counts (screens, flows, cells);
   - one yes / no line per flow: "is this a top flow?";
   - at most 6 judgement calls (conflict, offline, first use, session expired, phone use, tablet use), each with a recommended answer. "OK to all" is a valid answer.
   Write the answers into `map.json` (`flows[].top`, `calls[].answer`).
4. In parallel, at most `maxParallel` at once:
   - one designer in mode `kit` per component group of `map.json.kitNeeds` that the kit lacks. The list comes from the checked map, not from a guess;
   - one designer in mode `pilot`: the first top flow, 2 to 4 screens, all states, 2 layouts of its main screen, the mock sets and the shared text keys.
5. Run `forgectl ui gen`, then `forgectl ui check --kit`. Red: one designer in mode `fix`. At most 2 rounds.
<!-- forge:if depth=deep -->
   Deep depth: at most 3 fix rounds.
<!-- forge:end -->
6. Run `forgectl ui shots`. In parallel start `forge:ui-reviewer`: one in mode `review` (kit and pilot), two in mode `rank` (the looks without names, in both orders), one in mode `walk` (pilot). Then run `forgectl ui check --findings <round>`.
   - The gate `ui-kit` refuses when no reviewer answer was recorded. "not reviewed: packet-<n>": start that reviewer again. Never write its file yourself.
   - It prints "missed both seeded defects": start a fresh reviewer on the same packet.
   - Fix blocker and major findings. Never fix a look that may still be rejected. At most 2 fix rounds.
7. Start one designer in mode `polish` on the pilot. Run `forgectl ui check --kit` again.
8. Run `forgectl ui page`. Print its output and the step line. Stop. The page waits for the user.
9. The user says "sent" or pastes a feedback block (save it as `docs/<feature>/ui/review/inbox.txt`):
   1. `forgectl ui feedback import`. Say each comment back in one English line.
   2. Fix by class. A text or a token value: edit the source, run `forgectl ui gen`. Markup: a designer in mode `fix`, then a reviewer on the changed cells and their flow neighbours.
   3. A pick, a mix or a tweak of a look: build the token set, then do steps 5 and 6 again on the new files.
   4. A comment wider than one cell: add a `D-nnn` row (tag `ui`) to `decisions.md`. Where a machine form exists, add an assert to `map.json.asserts`.
   5. `forgectl ui feedback verify`. A `must` comment is closed only when its cell changed.
   6. `forgectl ui page`. Stop. Repeat with no cap.
10. Special rounds:
   - 2 rounds on one cell: the designer shows 2 alternatives.
   - All looks rejected: new axes from the comments. After 2 such rounds ask the user for a reference (a URL or a picture).
   - 3 rejected rounds of the gate: ask one root question: is it the look, the layout or the content?
11. The user is happy: commit the UI sources with explicit paths (`git add docs/<feature>/ui/...`, one docs commit). Run `forgectl propose ui-kit`. Show the summary. Stop. The user repeats the exact line that propose prints: `/forge:approve ui-kit <id>`.

Rules:
- Only the user closes a user comment: on the page, or by his word in chat with `forgectl ui feedback withdraw <FD> --reason "<his words>"`. A withdrawn `must` comment is printed under "Weakened".
- The approval of `ui-kit` also confirms the map (screens, flows, cells). A later cut is printed under "Weakened" at `ui-flows`.
- A bad fix in a good round: `forgectl ui feedback revert <cell>`.
- Reused kit with no change: the gate stays. Its summary says "kit reused, 0 files changed".
