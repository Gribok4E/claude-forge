Used by: after the pull request: CI failed, people commented, or a bug came back (`/forge:fix`)
Reads: the ledger (fix number, findings), the text the user typed, `git log`
Exit: forgectl propose finish

The feature is finished and nothing came back: there is nothing to do. Else:

1. Run `forgectl fix open <kind>`. `<kind>` is the first word of the user's text: `ci`, `comments` or `bug`. Add `--ref <text>` when the user named a pull request or a ticket. No kind in the text: ask the user which of the three. A finished feature is open again after this command.
2. Run `forgectl base`. People may have merged meanwhile. Follow `forgectl guide git` for a sync.
3. Record the items. Write one JSON file outside the repo (format: `templates/findings.example.json` of the plugin) and run `forgectl review-check add <path> --source human` (or `--source ci`, `--source bug`).
   - comments: one finding per comment. Use the words of the reviewer, shortened. Give `file` and `line` when the comment has them.
   - ci: the failing check and its first error line. First reproduce it with the verify command of the plan. Not reproducible here: say so to the user; the finding gets `--missed-by none-local` at its close.
   - bug: the steps and the wrong result. First write the failing test (`forgectl task red <T>`).
4. Judge each item: valid or not, with the reason. More than 5 comments, or depth deep: a fresh `forge:reviewer` judges them (`forgectl brief reviewer --mode refute --part FD-021,FD-022`, then `forgectl review-check verdict <path>`). Not valid: `forgectl review-check close FD-nnn --rejected "<reason>"`. The reason goes into the reply to the reviewer. A wish for other behaviour is not a fix: the user types `/forge:change`.
5. Fix the valid items test-first, as task cards of the milestone `finish` (`forgectl task start <T>`, `forgectl task red <T>`, `forgectl task green <T>`; one commit per task). Tier S: the cards go into `fixes.md` of the docs folder (rules: `forgectl guide review`, step 6), never into `spec.md`. Close each one: `forgectl review-check close FD-nnn --fixed <sha> --test <name> --missed-by <check> --cause <code>`.
   - `<check>` is the forge check that should have found it: `spec`, `test-author`, `task-proof`, `verify`, `coldstart`, `diffcheck`, `trace`, `review`, `attack` or `none-local`.
   - `<code>` is a cause code of `rules/causes.json` of the plugin, for example `review.missed`.
6. Run `forgectl verify --final`. Then one review round on the fix diff: `forgectl review-check pack --scope fix` and the steps of `forgectl guide review`.
7. Run `forgectl retro --scope fix`: lessons from human comments and from bugs that escaped. Commit the docs folder.
8. Run `forgectl propose finish`. It shows only what changed since the last approval. The user repeats the exact line that propose prints: `/forge:approve finish <id>`.
9. Commit `verify.md`. Run `forgectl pr --update`. Show the printed push command and the reply table to the user. Never push. Never post a comment.

Rules:

- Tier (size) S: step 4 without an agent. Step 6 keeps its one reviewer.
- A fix before the gate `finish` (comments during the build): steps 1 to 5, then the build guide goes on.
- One fix at a time. `forgectl fix open` refuses while a fix is open.
- The reply table has one row per comment: comment (file:line), Fixed / Not fixed / Partly fixed, why, commit. `forgectl pr --update` prints it. Its heading row is `templates/fix-reply.md` of the plugin.
- The branch was merged and deleted, then a bug appears: this guide does not apply. The user types `/forge:start <bug text>`.
- No forge feature on the branch (a clone or a second machine): the user types `/forge:approve adopt` first.
