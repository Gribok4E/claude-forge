Used by: phase 1 (discover), all tiers and depths, new product and existing repo
Reads: `templates/decisions.md` (tier S: `templates/spec-s.md`), the domain file, the ticket, the code of the area
Exit: forgectl intake confirm

Words for the user: "size" for tier, "open questions" for what is still unknown. An ID always goes with its title.
Depth standard and depth deep are the same in this phase: only the main thread can ask the user.

| Limit | S | M | L |
|---|---|---|---|
| Scouts | 0, or 1 when the area is unclear | at most 2 | at most 2, only with code |
| Question rounds | 1 | at most 4 | at most 6 |
| Coverage lines | 4 | 12 | 8 |
| Playback | no: the spec gate is the playback | yes | yes |
| Decisions live in | `spec.md`, part "Decisions" | `decisions.md` | `decisions.md` |

1. Create `decisions.md` in the docs folder of the feature from `templates/decisions.md` of the plugin. Size S: create `spec.md` from `templates/spec-s.md` instead. Read the template with the Read tool. Its folder is the line `templates:` at the end of `forgectl next`. Do not read the plugin folder with the shell: the hook blocks it. Write the idea text into "Idea", unchanged.
2. Read first, ask later. Run `forgectl facts` and `forgectl targets`. Read the glossary of the domain file. When the area is known: `forgectl lint domain --area <area>`. No domain file: create it from `templates/domain.md`.
3. Ticket (when the record has one): read it in the main thread with the tracker tools of this session. Read summary, description, comments and direct links. Of child issues read only the titles. Ask before reading more. No tool or no access: keep the source and write `ticket unavailable (no-tool)` in the `checked:` lines. Never remove a source because it could not be read. Pages: only pages the ticket links or the user names; then `forgectl intake set --source-add pages`.
4. Existing repo: locator pass in the main thread. Grep for the words of the idea. List the candidate projects and folders.
5. Data targets: show the map of `forgectl targets` (names only). All local: say `Data targets: <n>, all local.` and ask nothing. A target that is not local or unknown: ask one question per target:
   - a) exclude it: only unit tests run, integration tests become "not verified here";
   - b) use a local container instead;
   - c) accept this exact target for this feature.
   Record the answer as a `D-` of kind `target`. Then run `forgectl targets confirm` (every open target is excluded) or `forgectl targets confirm --accept "<name>" --decision D-nnn` (it asks for the record of the user: `forgectl guide asking`, "Recorded decision"). Until then nothing runs repo code: no build, no test, no app start.
6. Round 1 asks only: goal and success measure, users, in and out of scope, priority, existing material, the area, and the word map (the user's word = the code name = the ticket word). Ask also where rules of this area live outside the repo (database objects, other repos, config data). Each one: `forgectl intake set --source-add external:<name>`.
   Existing repo: look for tests yourself (test folders, test files, a test command in the build files). `forgectl facts` does not list them. Only when you find none: ask once here whether forge adds one.
   Size M and L: ask once what the product is: a service, a CLI or a library. Then run `forgectl intake set --product-kind <service|cli|library>`. Without this value forge treats the product as a service.
7. Existing repo: after round 1 start the scouts in one message, one question each: `forgectl brief scout --part <question>`, then `forge:scout` with the printed prompt. Typical questions: where is rule X decided; how does a similar feature look; the data model of area Y; how does the repo start. Write the facts you will use into "Context" of the decisions (at most 25 lines, `fact, path:line`) and the word map into the glossary. A scout finds the place. Before a rule goes into a `D-` or `BR-`, cite the line yourself (`checked: code <path>:<line> agrees`) and read the quote with `forgectl cite show --all`.
   New product: no scouts. Round 1 starts with: `Do you have notes, a brief, mockups, sample data, a similar product, or laws that apply?` Read them first. Then confirm in this order, one round each: glossary and actors; main entities with their states; 5 to 10 user journeys with one worked example each (real values). Walk every later answer through the journeys. A rule from law or a third party gets an `N-` with the owner who must confirm it.
8. Later rounds. Build the whole list of open questions, then check each one before you ask:
   - a source answers it without conflict: do not ask. Record a `D-` with `picked: source`;
   - every word is in the glossary;
   - an option that breaks a `BR-` or changes present behaviour says so (`changes BR-014 <title>`, `today: <behaviour> at <path:line>`);
   - no option changes the build: do not ask;
   - low risk and cheap to reverse (labels, sort order, field lengths): do not ask. Record a `D-` with `picked: default`;
   - a behaviour question waits until its area was read.
9. Ask the round in the style of `forgectl guide asking`. A recommendation needs a basis. Without a basis write `Suggested (no source: my guess)`. No answer is no answer: never go on with your own pick.
10. After the answers, in this order:
    - write the `D-`, `A-` and `N-` entries. Free text: split it into single rules and show them back in the next round;
    - for each `rule` decision look at the sources of the record and write the `checked:` line. Read the code only when the answer states or changes present behaviour;
    - put new or changed rules into the domain file (`forgectl lint next BR` gives the ID) and their tables into `spec.md`, section "Rules by example";
    - run `forgectl cite`, then `forgectl lint spec --draft`.
    A conflict and each table gap are questions of the next round. Forge never picks the winner of a conflict.
11. Stop asking when no coverage line is blank and no question is left, or at the round limit. At the limit ask one question: `<n> questions are left. Answer them now, or accept my picks as assumptions (listed at the spec approval)?` The second choice writes `A-` entries with `by: user-delegated`.
12. Playback (size M and L). Size S has no playback: run `forgectl next` and write the rest of `spec.md` with the spec guide. Size M and L: run `forgectl lint decisions` and `forgectl intake retier --shape <shape with the real numbers>`. Show:
    - a summary of at most 6 lines (it becomes the Summary of the spec);
    - the coverage table;
    - the size with its reasons, for example `Size M: 4 requirements, 2 areas`;
    - "Taken from sources", "Defaults for veto", "Accepted without evidence";
    - the data targets, the open assumptions and the open items.
    Ask: `Is this right? Corrections now are cheap.` A correction goes back to step 10. After a yes: `forgectl intake confirm`, then `forgectl next`.
13. The feature is not needed or already exists: say so and tell the user to type `/forge:pause`. Do not go on.

Any phase, any channel: a statement of the user that adds or changes behaviour (gate feedback, a remark in chat, a hand edit of a document) becomes a `D-` with its origin and gets its `checked:` line before a document changes. After the spec approval ask: `This changes the approved spec. Do it now (code stays locked until you approve) or park it as an open item?` Then the user types `/forge:change <text>`.
