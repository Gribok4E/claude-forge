Used by: milestone close and phase finish in tier M and L; never in tier S or quick mode
Reads: the output of `forgectl sabotage plan`, the fault file, the result of `forgectl sabotage run`
Exit: forgectl sabotage run prints PASS or `0 faults planted`, or the user accepts each fault that survived

A sabotage run proves that the tests can fail. A script plants small faults in a throwaway copy of the code and runs the tests. A test must go red for each fault.

1. Run only after `forgectl verify --milestone` is green and the stack is down. Commit first: the copy is made from HEAD.
2. Run `forgectl sabotage plan`. `0 faults ... Nothing is due`: stop. `0 faults ... Start no saboteur`: run `forgectl sabotage run` with no file, then stop. It runs the tests once in the copy and records the proof for this code tree. The output and the gate summary say why no fault was planted. The gate refuses such a proof when the milestone changed code.
3. Run `forgectl brief saboteur`. Start one `forge:saboteur` with the printed brief line. It writes `docs/<feature>/.forge-in/faults.json`.
4. Run `forgectl sabotage run --from docs/<feature>/.forge-in/faults.json`.
5. A refused fault (`sabotage: fault <id>: <reason>.`): nothing ran. Ask the saboteur to fix that fault, then run step 4 again.
6. `invalid` faults (the build failed or no test ran): ask the saboteur once for replacements with new ids (`forgectl brief saboteur --mode replace`). Then run with `--retry`. A second invalid set: stop and tell the user.
7. `survived` faults: each needs a new failing test first (`forgectl rework`, red, green). Commit. Then run `forgectl sabotage run --from <file> --retry`. Only one retry round.
8. A fault that still survives: ask the user. The user accepts it with a reason, or the work continues. An accepted fault is a weakened item (kind `fault-survived`): `forgectl diffcheck reason <fault id> <text>`, then `forgectl sabotage run --from <file> --retry`.
9. Never plant a fault by hand in the main tree. Never edit the copy.

How to read the result
- `killed`: a test failed. This is the proof.
- `killed (timeout)`: the tests did not end in time. It counts as proof and is shown apart.
- `SURVIVED`: all tests stayed green. The tests do not check this rule. The run is red.
- `INVALID`: no test result. The fault does not count and needs a replacement.
- PASS needs: the control run green, no survived fault, and as many valid faults as the plan asked for.

Refusals
- `the control run is not green`: the tests fail in a clean copy of HEAD. A file that git ignores may be missing there. Fix the suite first.
- `uncommitted changes outside docs/<feature>/`: commit, then run again.
- `data targets are not all local`: run `forgectl targets`. A sabotage run never uses a target that is not local.
- `the main tree changed during the run`: stop and report this to the user. The result is not valid.

Differences
- Standard depth: 5 logic faults per milestone. Deep: 10. Never more than 2 per changed file.
- A control run of more than 3 minutes: 3 logic faults (deep: 5).
- Guard faults (`authz`, `concurrency`, `validation`, `telemetry`): one each at the first milestone that has such a guard, and again at the last milestone.
- With an approved mutation tool (mode `gate`) the run holds guard faults only.
- At most 3 faults use the suite `attack`. They run last, with the stack started once.
- Phase finish: every commit after the last milestone gate (a finish task, README.md) makes the proof stale. Run steps 1 to 8 again before `forgectl done`. The plan then covers only the code changed after the last milestone gate, and it asks for no second guard fault.
- The start of a milestone is fixed. A plan that is approved again in the middle of it does not move the start.
- The fault file is deleted after a PASS. After a red run it stays for `--retry`.
