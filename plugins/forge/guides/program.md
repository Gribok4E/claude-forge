Used by: tier L, a program: a new product or a large piece of work that needs several features
Reads: `decisions.md` of the program, the scout reports, `docs/domain.md`
Exit: forgectl propose product

A program has four documents in `docs/<program>/`: `product.md` (what the product must do), `architecture.md` (the architecture baseline), `roadmap.md` (the features and their order) and `decisions.md`. Its record has the kind `program`. It has one gate, `product`. It never locks code: each feature of the roadmap has its own branch, its own record and its own gates.

1. Intake (`forgectl guide intake`) creates the program record with `--tier L`. A repo without a commit: ask the user once, then pass `--first-commit`. No branch and no checkout works before the first commit exists.
2. Ask the user for the branch model, once. Record the answer as a `D-nnn` row in `decisions.md`.
   - `integration` (the default for a new product): the program branch is the base. Each feature branch starts from it. The user merges each finished feature into it by hand.
   - `host` (for a team repo): the program documents go to the default branch by their own pull request. Each feature branch starts from the default branch.
   Never pick the model yourself.
3. Write the three documents from the templates of the plugin. Start from what the user confirmed in the playback (`forgectl guide discover-product`): the summary becomes the Goals of `product.md`, each requirement names its `D-nnn` as source, and each feature of the confirmed list becomes one roadmap item.
   - `templates/product.md` -> `product.md`. One line per requirement `R-nnn`, with `source:`. Numbers (volume, response time, users, retention) are requirements too.
   - `templates/architecture.md` -> `architecture.md`. It has 10 of the design sections, with the same rules as `design.md` (`forgectl guide design`, steps 3 to 6 and 8): the user answers every costly decision; every tool has a pinned version; run `forgectl baseline env` for the column "Here".
   - `templates/roadmap.md` -> `roadmap.md`. One row per item: `F-nn`, title, kind, covers, depends on, tier (S or M), size, risk, hot areas. Write the line `branch model: <model> (D-nnn)` with the decision of step 2.
   - New product: `F-00` is the platform. It builds the architecture baseline and the fixed scope of milestone 1 (`forgectl guide plan`, step 4). Every other item depends on it.
   - A requirement that no item covers goes into the line `later: R-nnn, R-nnn`. The user sees that line at the gate.
   - Hot areas: name what only one feature may change at a time, for example `migrations` or `auth`. Two items with the same hot area never run at the same time.
4. Commit the documents: `git add docs/<program>` and `git commit -m "docs: product"` (the subject form of `forgectl guide git`, at most 72 characters; never the program name in the subject). Run `forgectl propose product`. A `REFUSED` line names the lint: fix it and run it again. A proposal: show the summary and stop (`forgectl guide approval`). The user repeats the exact line that propose prints: `/forge:approve product <id>`.
5. Start an item. Switch to the base branch (the program branch, or the default branch with the model `host`). `forgectl status` shows the roadmap with the state of each item:
   - `planned`: a dependency is not done.
   - `ready`: every dependency is done. It can start.
   - `active`: a feature record exists and its finish gate is open.
   - `waiting-for-merge`: its finish gate is approved, but the base branch does not hold it yet. The user merges it.
   - `done`: `verify.md` of the feature, with a `finish` row, is on the base branch. This also holds after a squash merge.
   Then run the intake for the item: `forgectl intake arm --item F-nn --tier <S|M of the item> ...` with a slug that ends with the title of the item in small letters (item "Invoices": `20261207-invoices` or `fin-12-invoices`). Forge finds a finished item by that name. The command makes the feature branch and checks the start.
   - Refused with `depends on F-nn, which is not on <base> yet`: tell the user. The user merges the dependency first, or allows a stacked start.
   - Stacked start (only when the user said yes): switch to the branch of the dependency, then start the item there. After the dependency is merged, `forgectl status` prints one command for the user: `git rebase --onto <base> <tip> <feature branch>`. A plain rebase conflicts after a squash merge. This form does not.
   - Refused with `changed after the approval of the gate product`: do step 7 first.
6. Each feature runs as its own tier (M or S), with all its phases and gates (`forgectl guide spec` and the guides after it). In its `design.md` the sections DS-05 to DS-11 may hold the one line `inherits: architecture`, then only the differences. The toolchain spike and the table "M1 scope" belong to `F-00` only.
7. At each feature finish: did the feature show that the roadmap or the architecture is wrong? Then change the program documents on the base branch, not on the feature branch: `/forge:change <text>` (`forgectl guide change`), commit, `forgectl propose product`. The user approves only the difference. No new item starts while the gate `product` is open.

Rules of the gate `product`:
- Every `R-nnn` of `product.md` is in the column "Covers" of an item or in the line `later:`.
- Item IDs are unique and have the form `F-nn`. "Depends on" names items that exist. No circle.
- At most one item of the kind `platform`, and it is `F-00`. New product: it must exist, and every other item depends on it, directly or through another item.
- Each item has tier S or M. A larger item is split into two.
- The branch model line names a decision that the user made.
- `architecture.md` passes the design rules D1 to D6. Budgets: `product.md` 150 prose lines, `architecture.md` 200, `roadmap.md` 100.

Parallel features: only two items that the proposal names under "can run in parallel" (no dependency path, no shared hot area). Each one gets its own checkout and its own session (`forgectl guide parallel`). The default is one feature at a time.

Do not:
- edit program documents on a feature branch. There they count as code, and the next design gate or item start reports the difference.
- store an item state anywhere. Forge computes it each time.
- merge or push. The user merges each feature and pushes by hand.
