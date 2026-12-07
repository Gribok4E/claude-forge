Used by: phase 0 of /forge:start, all tiers, new product and existing repo
Reads: the idea text of the skill, the output of `forgectl intake check`, the rule files it lists
Exit: forgectl intake arm

Words for the user: say "size" for tier. An ID always goes with its title.

1. The idea text is saved by the skill. It never stands on a command line. No idea text and no feature on this branch: ask for the idea in one line and stop.
2. Estimate the shape from the idea: `features`, `req`, `areas`, `data` (none, additive, migrate), `contract` (none, add, break), `component` (no, yes), `ui` (none, existing, new), `routes` (no, yes), `tags` (money, permissions, state, personal-data), `files`, `lines`. Count low when unsure: the rule runs again with real numbers before the spec.
3. Pick a title of 3 to 60 characters: letters, digits, space, dot, `_` and `-` only.
4. Run `forgectl intake check --shape <shape> --title "<title>"`. The shape is one comma list without spaces, for example `--shape features=1,req=1,areas=1,data=none,contract=none,component=no,ui=none,routes=no,files=2,lines=20`; tags join with `+` (`tags=money+state`). Add `--ticket <KEY>` only when the idea names a ticket key. Read the rule files it lists that are not loaded yet.
5. A refusal: show the message and stop. "Not a git repository": ask the user whether to create one here. After a yes run `git init -b main` and repeat step 4.
6. A `hint` line about a quick change: tell the user in one line `This is small enough for /forge:quick (no documents, no gate).` Go on only when the user wants the full run.
7. No `ASK:` line: run the `forgectl intake arm ...` command of the `next` line in the same turn, as printed. Do not ask first: the branch and the size are provisional and are shown now.
8. `ASK:` lines: ask them in one message. Then arm with the flags of the answers:
   - no commit yet: `--first-commit` after a yes;
   - the docs folder is published or linted: `--docs <dir>`, suggested `specs`;
   - no default branch: `--base <branch>`.
9. A `WARN` about an old fetch: say it and offer that the user pulls first. Forge never fetches.
10. Show the output of `forgectl intake arm` unchanged. Add one line: `Size <S|M> is provisional: I confirm it with numbers before the spec. Say "deep" if you want multi-agent checks.`
11. The user says deep: run `forgectl intake set --depth deep`.
12. Run `forgectl next`. It prints the discover guide and the lessons that fit.

New product: the size is at least M. Steps 5 and 8 apply (`git init`, `--first-commit`).
Size L: the same steps. `--tier L` writes a program record. Its features start later, one by one. The guide of the next phase is `forgectl guide discover-product`.
A feature checkout of a program (`intake check` prints a `program` line): the `next` line holds `--item F-nn`. Forge keeps the branch of the checkout: pass no `--branch` and no `--stay`. The slug ends with the item title in small letters.
A quick change on this branch (`intake check` prints a `quick` line): the feature replaces it when it stays on this branch.
A dirty working tree is fine: forge stores the list of changed files and never stashes.
After arming, code edits are blocked until the gates are approved. The off switch is `/forge:pause`, typed by the user.
