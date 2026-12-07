Used by: design and plan in tier M and L; tier S only when the user asks; never in quick mode
Reads: the question that reading the code and the documents cannot answer
Exit: forgectl spike end <name> --result "<answer>"

1. A spike answers one named question that reading cannot answer. Write the question first.
2. Run `forgectl spike start <name> --question "<text>"`. It prints an empty folder outside the repo. Work only in that folder.
3. Install nothing. A package or tool that is not on the machine needs the user's OK first.
4. Do not copy the config of the repo into the spike. Connect only to local targets.
5. Run `forgectl spike end <name> --result "<answer>"`. The folder is deleted. Add `--keep-note D-nnn` when the answer is a row of `decisions.md`.
6. Put the answer into `design.md` as a fact with the spike name. Spike code is never copied into the repo: the task builds it again with tests.
7. Stop and ask the user when the spike needs more than about 30 minutes, or a second spike on the same question.
8. Limits: 1 open spike in tier S, 3 in tier M and L. `forgectl spike list` shows the open ones with age and size.
