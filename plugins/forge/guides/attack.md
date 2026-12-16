Used by: the attacker passes of a feature (tiers M and L; tier S when the rules are sensitive) and `/forge:attack`
Reads: `spec.md`, `design.md`, the domain file, the plan lines `attack:`, `attack-tests:`, `route-dump:`, `disposable-db:`, the output of `forgectl rules routes`
Exit: forgectl review-check

The attacker tries to break business rules. Only a failing test is a finding.

Passes inside a feature:

| When | Tier | What the attacker gets | Output |
|---|---|---|---|
| Spec | M, L; S when sensitive | spec, domain file, selected categories | `AB-` rows as text |
| Design | M, L | the Security tables, the contracts | findings on boundaries and matrix cells, as text |
| Milestone | M, L, only when `forgectl rules routes` prints `new since` | the new operations, the matrix | attack tests in the attack folder |
| Finish | M, L; S when sensitive | the diff summary, the open `AB-` rows | attack tests; at most 2 rounds |

Steps of a text pass (spec, design):

1. Run `forgectl brief attacker --gate spec` (or `--gate design`). Start `forge:attacker` with the printed prompt. It writes no file.
2. Sort each row: a requirement, a rule row, a design change, or an accepted risk with `D-nnn` that the user recorded. A row you reject gets a note: `forgectl note "closed AB <text>: <reason>"`.
3. Run `forgectl rules lint` (design: `forgectl rules lint --gate design`) until it is green.

Steps of a test pass (milestone, finish):

4. Check that `forgectl targets` is green and that the harness exists in the attack folder. The harness arrives with the first authenticated operation.
5. Run `forgectl brief attacker --gate m<N>` (or `--gate finish`). Start `forge:attacker` with the printed prompt. The brief holds at most 15 rows. The attacker writes tests only in the attack folder. The gate hook denies every other write.
6. Run the attack line through `forgectl verify --milestone` (or `forgectl verify --final`). A red test is a finding. A green test stays as a regression test, or is deleted.
7. Write the findings into a file and record them: `forgectl review-check add <file> --source attack`. Add the file also when it has no findings (`"findings": []`): this records the pass. After the last code change add it again. Each finding ends as a fix with a failing test first, a requirement, or an accepted risk with `D-nnn` that the user recorded.
8. Round 2 only when round 1 confirmed a finding. After round 2 stop and report to the user.

`/forge:attack [scope]` typed by the user:

- On a branch with an active feature: run the pass of the current phase now.
- On a branch without a feature: a paper attack. Run `forgectl brief attacker` and start `forge:attacker` with the printed text (mode `paper`; no file and no event is stored). Run nothing else. The attacker reads the code and the domain file and returns rows with `path:line`. It writes nothing. Offer `/forge:start` to turn findings into tests.

Plan phase:

- The harness task (guard, matrix test, seed with 2 tenants, one user per role, canary values) goes into the milestone of the first authenticated operation, not into M1.
- The verify block of `plan.md` gets the lines `attack:`, `attack-tests:`, `route-dump:` and `disposable-db:`.
- Harness sources for the stack are in the plugin folder `recipes/<stack>/attack/`. Copy them into the attack folder and replace the placeholders. `templates/probes.json` is the probe list.
- The route dump test of the harness writes one `METHOD /path` per line into the `route-dump:` file. `forgectl rules routes --dump <file>` compares it with the authorization matrix of the approved design.

Limits. Print them in every prompt for the attacker:

- Only the local stack: loopback, or an internal Docker network.
- Destructive tests only on the database with the disposable name.
- Nothing leaves the machine.
- No denial of service. No timing tests.
- Scanner containers run only when "Tools and downloads" of the design approves them. They join only the internal network `attack`. Standard depth runs them at finish only.

Differences:

- New product: the matrix covers every route. A running route that is not in the matrix is red.
- Existing repo: write `scope: changed` under the matrix. Run `forgectl rules routes --dump <file> --baseline` at plan time, when the product can start. Old routes are then "not verified", not red. Without a baseline they are counted as "not verified" too.
- A matrix row for a later milestone carries the mark `(planned M<n>)` in its operation cell.
- Depth deep: the attack workflow starts one attacker per actor that has rows (at most 4) and one verifier per finding.
- Tier L: the threat model and the roles are written once in the product spec. A feature adds the delta.
- Tier S: only when `forgectl rules lint` prints `sensitive: yes`, and only the spec pass and the finish pass.
