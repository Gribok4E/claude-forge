Used by: a second machine, a fresh clone, a teammate, or a lost control folder: the branch holds forge documents and `forgectl status` says "not armed"
Reads: `docs/<feature>/` on the branch, `verify.md` (run facts and approvals), `git status`
Exit: forgectl propose adopt

Forge keeps its record in the local git folder. A clone does not have it. Adoption makes a new record from the committed documents. Only the user can adopt.

1. Check: `forgectl status` says "not armed" and the branch has `docs/<feature>/spec.md`. You are on the feature branch, not on the base.
2. Run `forgectl propose adopt`. Several candidates: `forgectl propose adopt <feature>`.
3. It prints which approvals of `verify.md` still match the documents, and which do not. Show it as printed. Stop.
4. The user repeats the exact line that propose prints: `/forge:approve adopt <id>`.
5. Then, in this order: `forgectl targets`; the user confirms the data targets; `forgectl baseline`; `forgectl status`.
6. Evidence is not taken over. `forgectl verify` runs again before any gate. The approvals `m<N>` and `finish` are not taken over without fresh final evidence on this machine. Run `forgectl task start <T>` for each task first: a task with a commit on the branch is refused as done, that takes it over. Then `forgectl verify --milestone <n>` or `forgectl verify --final`, then propose that gate.
7. A gate whose document changed since its approval stays closed: `forgectl propose <gate>`, then the user repeats the exact line that propose prints: `/forge:approve <gate> <id>`.

Moved, renamed or copied repository: forge keeps the place of the git folder in the personal folder. When it changed, code is locked and `forgectl status` says `the git folder of "<feature>" changed after its arming`.

- Ask the user: did you move or copy the repository? Yes: run `forgectl propose adopt <feature>` and go on with step 3. Each gate that `verify.md` does not prove needs a new approval. Moving the folder back also opens it again.
- `status` says `this folder belongs to "<feature>" of another git folder` and another repository sits in the folder now: the user types `/forge:pause`. That lets go of this folder only.
- No: stop and tell the user. Something replaced the git folder. Do not propose the adoption.
- Git worktrees of the same repository are not a move.

Refusals of `forgectl propose adopt` and what to do:

| Line | Do |
|---|---|
| `adopt: this branch already has a forge feature (<name>).` | Nothing to adopt. Run `forgectl status`. |
| `adopt: no forge documents on this branch (looked for docs/*/spec.md).` | The documents may be in another folder (for example `specs/<feature>/`): ask the user for it, then run `forgectl propose adopt --docs <dir>`. Else: wrong branch, or the feature was never started with forge. Ask the user. |
| `adopt: more than one candidate: <a>, <b>.` | Ask the user which one. Run `forgectl propose adopt <feature>`. |
| `adopt: <branch> is a protected branch.` | Ask the user to switch to the feature branch. |
| `adopt: docs/<feature>/ has uncommitted changes.` | Ask the user: commit them or discard them. Do not discard them yourself. |
| `adopt: verify.md has no run facts.` | Ask the user for the base branch, the tier and the depth. Then run `forgectl propose adopt <feature> --base <branch> --tier <S\|M\|L> --depth <standard\|deep>`. |
| `adopt: the base <ref> is not a branch or commit of this clone.` | Ask the user to fetch the base, or for the right name. |

Rules:

- An approval is taken over only when every hash in `verify.md` equals the document now. A cut hash never matches.
- A milestone or finish approval is taken over only when every document gate matches too and this machine holds fresh final evidence.
- Files that are dirty at the moment of the approval are stored as "dirty at intake". Forge does not count them as its changes.
- Never guess the tier, the depth or the base. They change which gates exist.
- A lost control folder gives no approval back. Only this typed adoption does.
