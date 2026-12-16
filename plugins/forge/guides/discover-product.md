Used by: phase 1 (discover) of a program, size L, new product and existing repo, depth standard and deep
Reads: `templates/decisions.md`, `templates/domain.md`, the domain file, the ticket, the material of the user, the code (existing repo)
Exit: forgectl intake confirm

Words for the user: "size" for tier, "open questions" for what is still unknown. An ID always goes with its title.
Product level only. Ask what the product must do, for whom, and in which parts. Screens, fields, endpoints and table columns belong to the spec of each feature. The steps of `forgectl guide discover` are the base: this guide says what differs for a product.
Depth standard and depth deep are the same in this phase: only the main thread can ask the user.

| Limit | Size L, product level |
|---|---|
| Scouts | at most 2, only with existing code |
| Question rounds | at most 6 |
| Coverage lines | 8: goal, actors, features, entities, journeys, constraints, first-release, out-of-scope |
| Playback | yes |
| Gap rounds after the playback | at most 2 |
| Decisions live in | `decisions.md` of the program |

1. Create `decisions.md` in the docs folder of the program from `templates/decisions.md` of the plugin. Read the template with the Read tool. Its folder is the line `templates:` at the end of the card of forgectl next. Do not read the plugin folder with the shell: the hook blocks it. Write the idea text into "Idea", unchanged. Replace the lines under "Coverage" with these 8:
   - goal:
   - actors:
   - features:
   - entities:
   - journeys:
   - constraints:
   - first-release:
   - out-of-scope:
2. Read first, ask later. Run `forgectl facts` and `forgectl targets`. Read the glossary of the domain file. No domain file: create it from `templates/domain.md`.
3. Ticket (when the record has one, often an epic): read it in the main thread with the tracker tools of this session. Read summary, description, comments and direct links. Of child issues read only the titles: they are candidate features. Ask before reading more. No tool or no access: keep the source and write `ticket unavailable (no-tool)` in the `checked:` lines. Pages: only pages the ticket links or the user names; then `forgectl intake set --source-add pages`.
4. Existing repo: locator pass in the main thread. List the projects and folders, and what the product does today in one line per area. New product: skip this step.
5. Data targets: show the map of `forgectl targets` (names only). All local: say `Data targets: <n>, all local.` and ask nothing. A target that is not local or unknown: ask as step 5 of the discover guide says, record the answer as a `D-` of kind `target`, then run `forgectl targets confirm` or `forgectl targets confirm --accept "<name>" --decision D-nnn` (it prints the line that the user types to record the decision). Until then nothing runs repo code: no build, no test, no app start.
   New product with no config file yet: say `Data targets: none yet.` The check runs again when the first feature is planned.
6. Sources. New product: no scouts. The sources are `domain` and the user, so round 1 starts with: `Do you have notes, a brief, mockups, sample data, a similar product, or laws that apply?` Read all of it before the next question.
   Existing repo: after round 1 start at most 2 scouts in one message, one question each: `forgectl brief scout --part <question>`, then `forge:scout` with the printed prompt. Typical questions: which of the candidate features exist already and where; the data model of the main entities; how the repo starts and how it is split. Write the facts you will use into "Context" (at most 25 lines, `fact, path:line`). Before a rule goes into a `D-` or `BR-`, cite the line yourself (`checked: code <path>:<line> agrees`).
7. Round 1 asks only: the goal and how success is measured; the users and their roles; what is in and what is out; the constraints (law, deadline, budget, platform, technology that must be used, other systems); the word map (the user's word = the code name = the ticket word). Ask also where rules live outside the repo. Each one: `forgectl intake set --source-add external:<name>`.
8. Rounds 2 to 4 build and confirm the model, one round each, in this order:
   - glossary and actors: each word with one meaning, each actor with what it may do;
   - main entities with their states: who moves an entity from one state to the next, and what is never allowed;
   - 5 to 10 user journeys with one worked example each (real values: names, amounts, dates).
   Ask goals and journeys as open text. Ask closed decisions as lettered options. Existing repo: say what exists today (`today: <behaviour> at <path:line>`) and ask only what changes.
9. Ask each round in the style of `forgectl guide asking`. Before you ask, drop a question that a source answers without conflict (record a `D-` with `picked: source`) and a question whose options change nothing in the build. A detail that is cheap to reverse waits for the spec of its feature. A recommendation needs a basis. Without a basis write `Suggested (no source: my guess)`. No answer is no answer: never go on with your own pick.
10. After the answers of a round, in this order:
    - write the `D-`, `A-` and `N-` entries. Free text: split it into single statements and show them back in the next round;
    - walk every answer through the journeys. An answer that breaks a journey is a question of the next round;
    - put product rules into the domain file (`forgectl lint next BR` gives the ID) and write the `checked:` line of each `rule` decision. A rule from law or a third party gets an `N-` with the owner who must confirm it;
    - set the coverage lines that are now closed;
    - run `forgectl cite`.
    Forge never picks the winner of a conflict.
11. Feature list (one round). Cut the product into features and show them as a table: name, one line of purpose, the journeys it covers, what it needs first, size S or M. Rules for the cut:
    - a feature can ship alone and a user can see its result;
    - every journey is covered by at least one feature;
    - a feature above size M is cut again. Size S or M is a first estimate: each feature gets its own size check when it starts;
    - The platform is not a feature of this list. The repo start, the local stack and the checks become the item `F-00` of the roadmap.
    Ask the user to confirm or change the cut and the names. Record the cut as one `D-` of kind `scope`.
12. First release (same round or the next). Ask which features are in the first release, which come later, and what is out of scope for good. Recommend an order with its basis: what a feature needs first, then the value the user named. Record the answer. Stop asking when no coverage line is blank and no question is left, or at the round limit. At the limit ask one question: `<n> questions are left. Answer them now, or accept my picks as assumptions (listed at the product approval)?` The second choice writes `A-` entries with `by: user-delegated`.
13. Playback. Run `forgectl lint decisions` and fix what it names. Show:
    - a summary of at most 6 lines (it becomes the Goals of `product.md`);
    - the coverage table with its 8 lines;
    - the glossary words, the actors and the entities with their states, as short lists;
    - the journeys, one line each;
    - the feature list with size, order and first release;
    - "Taken from sources", "Defaults for veto", "Accepted without evidence";
    - the data targets, the open assumptions and the open items with their owners.
    New product: add the count line `<n> rules: unverified (user is the only source)`.
    Ask: `Is this right? Corrections now are cheap.` A correction goes back to step 10. At most 2 gap rounds after the playback.
14. After a yes: run `forgectl intake confirm`, then `forgectl next`. The program steps follow (`forgectl guide program`): the branch model, then `product.md`, `architecture.md` and `roadmap.md` from the confirmed decisions. Each requirement of `product.md` names its `D-` as source. Each feature of the list becomes one roadmap item. Do not run `forgectl propose product` from this guide: the three documents do not exist yet.

The product is not needed, or it exists already: say so and tell the user to type `/forge:pause`. Do not go on.
A statement of the user that adds or changes behaviour, in any channel, becomes a `D-` with its origin before a document changes. After the product approval the user types `/forge:change <text>`.
A program does not lock code. Write no product code in this phase all the same: the first code belongs to the first roadmap item.
