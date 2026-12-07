Used by: the end of each milestone, finish, and after `/forge:fix` (tier S: only at finish; quick: never)
Reads: the ledger of the feature, through `forgectl retro`
Exit: forgectl retro close --to <seq>

1. Run `forgectl retro --scope <m<N>|finish|fix>`. When it prints `no incidents ... Closed`, stop here.
2. For each seq under `No cause yet` that you understand: `forgectl incident --ref <seq> --cause <code> --what "<one line>"`. Do not guess: leave the rest. If you explained one, run `forgectl retro` again: the slots may change.
3. For each slot (at most 3) choose the sort:
   - one-off: do nothing.
   - project fact (true only in this repo: a command, a path, a tool version, a convention): `forgectl lessons queue --kind fact --slot <n> --text "<fact>"`.
   - lesson (true in other repos too): `forgectl lessons queue --kind lesson --slot <n> --text "[<phase>] when <one trigger you can see>, do <one action you can check>"`. The phase is where the lesson must act, not where the problem was found.
   - a slot marked `RECURRED`: queue a sharper text with `--replaces <id>`, or a check (guide `lessons`, step 2). After 2 recurrences only a check is accepted.
4. A lint refusal: fix the text once. A second refusal: leave the slot as one-off.
5. Run `forgectl retro close --to <seq>` with the seq of the `Next:` line.
6. Tell the user in one line, after the gate summary: `Lessons waiting: <n> (/forge:lessons)` and the line `Step with no result`. Do not print the candidates. Do not ask for an answer. Go on with `forgectl propose`.

- You log only the unexpected with `forgectl incident`: a user correction, a wrong assumption, an environment problem, a rejected gate. Scripts count denies, red proofs, reopened tests, rework and findings.
- After a rejected gate: first `forgectl incident --gate <gate> --kind reject --cause <code> --what "<what the user wanted>"`, then change the document. Run `forgectl retro --scope gate:<gate>` only after the second rejection of the same gate (1 slot).
- A line `dropped before`: the user dropped a candidate of this cause. It gets no slot now.
- An older feature (line `forgectl retro --feature <name>` in `forgectl next`): queue with `--cause <code>` and no `--slot`, then close with `--feature <name>`.
- New product: the stack is not known before the design gate, so only lessons with `stack=all` are delivered until then. Existing repo: many texts name project terms; queue them as facts.
- Deep depth: the same steps. A workflow script puts `forgectl lessons match --role <role> --block` into each agent prompt.
