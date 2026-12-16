Used by: phase 4, design, in tier M and for a feature of a program. Tier S has no design phase.
Reads: `spec.md`, the open rows of `decisions.md`, the tags of `docs/domain.md`, the scout reports; with UI the approved screen list
Exit: forgectl propose design

1. Run `forgectl trace --ids R AC` for the list of R and AC. Read the open rows of `decisions.md` and the rule tags of `docs/domain.md`.
   With UI: read the approved screen list. Each screen (`SC-`) names the data it needs.
2. Copy `templates/design.md` of the plugin to `docs/<feature>/design.md`. Read the template with the Read tool. Its folder is the line `templates:` at the end of `forgectl next`. Do not read the plugin folder with the shell: the hook blocks it. Keep the 14 sections and their order.
3. List the costly decisions: every choice whose topic is on the always-ask list (storage, data model, public contract, security, new dependency, new service). For each one write 2 or 3 options with: fit to the patterns, effect on the numbers of the spec, cost of the data change, effort, risk, undo cost.
   Deep: if this plugin version has the workflow `design-options`, run it. Its designers return options and open questions. The result may name one option as recommended, with the reason. That is advice only: the user chooses.
4. Ask the user every costly decision in one round (`forgectl guide asking`): the options and your recommendation. Record each answer as a `D-nnn` row. Never pick a costly decision yourself. The rows go into DS-02.
5. Decide details that are cheap to undo yourself. Record each as a `D-nnn` row with `picked: default` and its topic. Put them into DS-14 with the undo cost. The user can veto each one at the gate.
6. Existing repo: fill the table "Patterns to follow" in DS-01 from the scout reports: concern, standard, example `file:line`. Two variants of one concern in the code: ask the user which one is the standard.
7. New product: prove the stack before the gate (`forgectl guide spike`): `forgectl spike start toolchain --question "<does this stack build and test here?>"`, make a hello-world with the exact versions, build it, run one test, then `forgectl spike end toolchain --result "<answer>"`. Write the versions that the commands printed into DS-11. Never write a version from memory. A feature of a program after F-00 skips this step.
8. Fill DS-03 to DS-13. A section that does not apply holds one line: `n/a: <reason>`. A data change in DS-03 needs its kind, its rollback and, when it is destructive, a `D-nnn` that the user answered and recorded (`forgectl guide asking`, "Recorded decision"). DS-12 then needs the line `old app on new schema: yes|no (D-nnn)`.
   With UI: each data need of a screen is a row of DS-04 that names its `SC-`. DS-04 is finished only after the gate `ui-flows`. Steps 3 to 6 may run while the UI rounds run with the user.
9. Fill DS-11 "Tools and downloads": every tool, image, browser and package that the design needs, each with a pinned version. Run `forgectl baseline env`. Show the user the missing rows and their install commands. Forge installs nothing. A missing optional row is listed as "not verified".
10. In one message start `forge:attacker` on the boundaries (DS-04, DS-09, DS-10) and `forge:spec-checker` on the design against the spec. Take the briefs from `forgectl brief attacker --gate design` and `forgectl brief spec-checker --gate design`. Fix what is valid. A question for the user is a new `D-nnn` row.
11. Commit the documents: `git add docs/<feature>` and `git commit -m "docs: design"` (the subject form of `forgectl guide git`, at most 72 characters; never the feature name in the subject). The gate refuses a document that is not committed.
12. Run `forgectl propose design`. A `REFUSED` line names the lint and its log: fix and run it again. A proposal: show the summary and stop (`forgectl guide approval`). The user repeats the exact line that propose prints: `/forge:approve design <id>`.
13. Three proposals without an approval: stop changing details. Ask the user what is wrong at the root.

Differences:
- Feature of a program: DS-05 to DS-11 may hold `inherits: architecture` and only what differs.
- While you wait at the gate, standard depth: only `forgectl baseline env` may run. Deep: read-only preparation of the plan may start.
- An approved `design.md` changes only with `/forge:change <text>` (`forgectl guide change`).
