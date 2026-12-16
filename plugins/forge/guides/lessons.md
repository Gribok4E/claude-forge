Used by: every phase, after the user typed `/forge:lessons`, and when a lesson needs a check or new words (all tiers and depths)
Reads: the list that `/forge:lessons` printed
Exit: forgectl next

1. After `/forge:lessons`: show the printed list as it is. Do not accept for the user. Never run `typed.js` and never call the Skill tool for it.
2. To propose a check for lesson `<id>`: choose `forbid`, `require` or `together`; write one bad sample and one good sample; run `forgectl lessons queue --kind check --from <id> --check <kind> --a "<text>" --b "<glob>" --bad "<sample>" --good "<sample>" --text "<what it checks>"`. When no plain pattern can express the lesson, say so; the user may retire it or keep it.
3. To reword a lesson: `forgectl lessons queue --kind lesson --replaces <id> --text "..."`. The user accepts the number.
4. When the user states a rule in chat ("always ...", "never ..."): `forgectl incident --kind user --cause rule.user-preference --what "<rule>"`. When the rule is general, queue it at once with `forgectl lessons queue --kind lesson --text "..."` (no slot needed) and name the number. The user types `/forge:lessons`, then accepts. Do not save forge lessons to Claude Code auto memory.
5. At finish, when `forgectl lessons list --facts` shows facts that are not in CLAUDE.md: offer them to the user as CLAUDE.md lines (guide `finish`).

- Only the user saves: `/forge:lessons accept <n> <n>`. `accept` takes only a candidate that a typed `/forge:lessons` showed, with the same text. `forgectl lessons list` does not count: ask the user to type `/forge:lessons` first. `accept all` is refused. `/forge:lessons drop <n>` removes a candidate; its cause then gets no slot in the next 2 retrospectives.
- `/forge:lessons retire <id>` retires a lesson or a check and mutes a seed lesson (`S-nn`). `/forge:lessons level <id> block` makes a check blocking.
- A lesson is one line: `[phase] when X, do Y`. No path, no ticket key, no project name, no secret. A text with a project term is a fact: `--kind fact`.
- A lesson is advice. It never overrides a gate, a test or the user.
