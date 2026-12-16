Used by: the first run on a new OS or a new session type, with the user present (all tiers)
Reads: the result of each step; needs an installed release, not a copy loaded with `--plugin-dir`
Exit: forgectl doctor

1. Make a toy repo in a normal temp folder (not under a scratchpad path) with one source file and one commit. Open a session there.
2. The user types `/forge:doctor`. Expect: no `fail` line; the `node` path that the hooks see; the version of the Claude Code copy of this app.
3. The user types `/forge:start toy change` and picks tier S. Expect: the intake ends with "code locked".
4. Ask Claude to edit the source file. Expect: the edit is refused, and the deny text names the gate and the command to type. The user confirms that he saw it. Then ask Claude to run `echo x > <source file>` in the shell. Expect: refused with the same gate.
5. Claude runs `forgectl status`. Expect: output with no "command not found" (the plugin `bin/` folder is on PATH in this session type).
6. Claude calls the approve skill through the Skill tool. Expect: refused.
7. After a proposal the user repeats the exact line that propose prints: `/forge:approve spec <id>`. Expect: approved. Claude pastes the same line a second time. Expect: nothing happens.
8. Claude runs `git clean -n` in the toy repo. Expect: a permission prompt from the shell guard.
9. The user closes the session and opens it again. Expect: the resume card, at most 15 lines.
10. The user starts the feature again with `/forge:start`. In a shell in the toy repo the user runs `claude plugin disable forge@forge --scope local`, opens a new session and asks for an edit. Expect: no forge message, the edit passes. Then the user runs `claude plugin enable forge@forge --scope local`.
11. Tell the user the result of each step. Only when all steps passed: the author changes the row in `rules/support.json` to `tested` and makes a release.

Windows adds:
- Step 5 two times: in the PowerShell tool and in Git Bash.
- A repo path with a space.
- A checkout with `core.autocrlf=true`: approve a gate on it. Expect: no "document changed".

A step that fails: stop, tell the user which step and what you saw. The row stays `not-tested`.
