Used by: every phase, before a commit, a base sync or a push question (all tiers and depths)
Reads: the control record (base, remote, sync mode, commit subject form), `git status`
Exit: forgectl base

When to commit:

| When | What is in the commit | Subject type |
|---|---|---|
| Before `forgectl propose <gate>` | the gate documents (a commit hook of the repo may reformat them now, before the hash is taken) | `docs` |
| After an approval | `verify.md` | `docs` |
| After `forgectl task green <T>` | the files of the task: tests and code together, green | `feat`, `fix`, `test`, `refactor` |
| Finish step 3 | the lines for README.md and CLAUDE.md | `docs` |
| After `forgectl clean` removed UI rounds | the removed files | `chore` |

1. Stage explicit paths: `git add -- <path> ...`. One commit per task. Every commit is green.
2. The subject follows the form that intake showed and stored for this repo. Examples: `PAY-12 Add refund endpoint`, `feat: add refund endpoint`. At most 72 characters. The body has one line: `Task T-014 (AC-003.1)`.
3. Co-author line: forge adds none and removes none. When the stored mode is `none`, write the commit message without it.
4. Signing: never turn it off. A commit that fails with `failed to write commit object` changed nothing, and the index stays staged. Stop, tell the user the exact message, wait. A builder reports `SIGN_FAIL` and stops.
5. Base check: run `forgectl base` at the start of each milestone, at finish step 1 and in a fix. It fetches nothing. When the first line says "never fetched" or the fetch is old, ask the user to fetch.
6. Base sync: only after the user says yes. The default is a merge of the base that `forgectl base` names into the feature branch. Rebase only when the stored sync mode is `rebase` and `forgectl base` says `published: no`.
7. After a sync, in this order: `forgectl lint` (duplicate `BR-` IDs), `forgectl baseline run`, `forgectl verify --milestone`. Files of the plan that moved or vanished: the user types `/forge:change`.
8. The user says "later" to a sync: go on. The final report will name how far the branch is behind.
9. After the gate `spec` (tiers M and L), run `forgectl pr --push-only` once. Show the printed command and say: "push now if you want the server rules checked early".
10. The push and the pull request belong to the user. `forgectl pr` prints the push command and writes the text. Show both as printed. Do not type the command into the shell.
11. A commit on a protected branch is refused: `main`, `master`, `develop`, `dev`, `trunk`, `release/*`, `hotfix/*` and the base branch.

The never-list. Do not run these in any form. A hook denies most of them:

- Never: `git push`; `--force`; `--no-verify` or its short form `commit -n`; `--no-gpg-sign` or `-c commit.gpgsign=false`.
- Never: `commit --amend`, `rebase` or `reset` on a commit that a remote has; `reset --hard`; `git clean`; `checkout -- .`; `restore .`; `git stash`.
- Never: `add -A`, `add .`, `add -u`, `add -f`, `commit -a`.
- Never: a new or renamed branch while a feature is armed.
- Never: `git config` writes; `git remote add` or `set-url`.
- Never: `gh pr create`, `merge`, `comment` or `review`; `gh api` with a write method.
- Never: `git branch -D` and `git worktree remove --force` outside `forgectl clean`.
- Never: the Docker prune commands; `rm -rf` outside the forge temp folder.

A denied command is final. Do not try another form. Tell the user.
