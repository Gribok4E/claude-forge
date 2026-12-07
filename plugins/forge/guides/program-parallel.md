Used by: tier L (a program), when two roadmap items are built at the same time; never for a single feature of tier S or M
Reads: the roadmap lines of `forgectl status`, the lines that `forgectl wt add` prints, the list of `forgectl status --all`
Exit: forgectl status --all

One feature at a time is the default. A second feature gets its own folder, its own branch and its own session. Forge never starts a session.

## Steps

1. Pick the second item only from the items that the roadmap lets run together: no dependency path between them and no shared hot area. `forgectl wt add` refuses every other pair. At most 3 extra checkouts are open; recommend 2 features at once.
2. In the main checkout run `forgectl wt add <item>`, for example `forgectl wt add F-02`. It makes a folder beside the repository, a branch from the base branch of the program, and takes the lowest free slot.
3. Show the three printed lines to the user unchanged: the folder, the command to type in the new session, the stack of the slot. The user opens the second session in that folder. Do not open it yourself.
4. Each checkout has its own branch, session, gates and stack. Never run `./dev` of another checkout. Stop only processes that this session started.
5. Run `forgectl status --all` to see every checkout, its feature and what waits for the user.
6. Shared files (`docs/domain.md`, `README.md`, `CLAUDE.md`, migrations, lock files): the feature that finishes second syncs with the base branch before its gate `finish` and resolves the conflicts there (`forgectl guide git`).
7. After the gate `finish` of a feature in a slot: `forgectl clean` lists the checkout folder and asks before it removes it. The slot is free when the folder is gone.

## Refusals of `forgectl wt add`

- `refused: only a program (tier L) has parallel features`: this branch has no program.
- `refused: run this in the main checkout`: you are in a linked checkout.
- `refused: <item> cannot run next to <item>: the roadmap links them`: build them one after the other.
- `refused: 3 feature checkouts are open; finish one first`.
- `refused: folder <path> exists` or `refused: branch <name> exists`: tell the user. Do not remove them yourself.

## Never

- start two features of one program in the same checkout;
- edit program documents in a slot checkout: change them on the base branch (`forgectl guide program`);
- remove a checkout folder by hand: `forgectl clean` does it after the user said yes.
