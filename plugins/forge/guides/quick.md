Used by: `/forge:quick <text>`, a small change with no document and no gate
Reads: the text the user typed, the files to change, the test command in `README.md` or `CLAUDE.md` of the repo
Exit: forgectl quick check

A quick change is a rename, a text, a small fix. It has no `spec.md`, no plan and no approval. Tests, the size check and one review stay.

Limits (a script checks them):
- at most 5 changed files and 150 changed lines (added plus deleted), tests included;
- no manifest file (project file, package file, compose file), no migration, no contract file (OpenAPI, proto, GraphQL);
- not on a branch that has a forge feature;
- not on a protected branch (`main`, `master`, `develop`, `dev`, `trunk`, `release/*`, `hotfix/*`): a commit there is refused.

1. On a protected branch, make a branch first: `git switch -c quick/<slug>`. Then run `forgectl quick start`. It records the start commit of the change. Files that were changed before the start are not counted: do not touch them.
2. Write the failing test first, or change the test that covers the line. Run it and see it fail. A change with no behaviour (a comment, a text file) needs no new test: say so in the report.
3. Write the smallest code that passes. Run the tests of the touched project with the test command of the repo.
4. Run `forgectl quick check`. It prints `quick: ok` or `quick: STOP` with the reasons. It also runs the diff check on the work tree (secret, conflict marker, build output). `quick: RED` names what it found: fix it and run the check again.
5. Commit with explicit paths: `git add <file>`, then `git commit -m "<message>"`. Never `git add -A`.
6. Run `forgectl quick check` again. It prints the review range `<start>..HEAD` when all is committed.
7. Run `forgectl brief reviewer --range <start>..HEAD` with the range of step 6. Start one fresh `forge:reviewer` agent with the printed prompt, copied exactly (`forgectl guide agents`). Fix what it finds, commit, and run step 6 again. One review round only.
8. Report to the user: what changed, the test that proves it, the result of the last `forgectl quick check`, the findings of the review, and what was not verified. The user pushes by hand.

Cases:
- `quick: STOP`: do not go on and do not split the change to stay under the limit. Tell the user the reasons. The user types `/forge:start <idea>` on a new branch. The work so far stays in the work tree.
- The change needs a decision of the user, a new dependency or a data change: it is not quick. Stop the same way.
- The branch has a forge feature: the user types `/forge:change <text>`, or switches to another branch.
- The next quick change on the same branch: the user types `/forge:quick <text>` again. `forgectl quick start` opens a new round when the last check was `ok` and all is committed. Before that it goes on with the open round.
- The history was rewritten (rebase, amend of the start commit): run `forgectl quick start` again.
