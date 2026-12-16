Used by: every phase, after a deny, an ask or a hook failure (all tiers and depths)
Reads: the deny text that the hook printed
Exit: forgectl status

1. A deny text that starts with `forge:` is a decision of a script. Do not reach the same effect with another tool, the shell, an MCP tool or a subagent.
2. `code is locked`: go on with the document work, or propose the named gate. `this shell command writes <file>` is the same lock: the shell may not write a code file either. A log or a scratch file goes to a folder outside the repo.
3. `locked again`: an approved document changed. Decide with the user whether the change is wanted.
4. An `ask` that the user refused: stop that step and tell the user what you wanted and why.
5. `internal error`, `timed out` or `failed; blocking because onFailure is "block"`: stop. Tell the user to run `/forge:doctor`. Name the two ways out from the text.
6. Three denies in one turn: stop and report.
7. A file list from the changed-files check: report it. Do not run `git checkout`, `git restore`, `git clean`, `git reset` or `git stash` for it.
