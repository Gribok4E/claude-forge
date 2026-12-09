Used by: phase `build` and `finish` of a feature with UI (after the gate `plan`)
Reads: `ui/cells.json`, `ui/handoff/`, `ui/deviations.json`, `plan.md`
Exit: forgectl verify --milestone <n>

1. The plan: every cell has exactly one milestone. Write `ui/product.json` in the plan step: `{ "v": 1, "tokens": "<path>.css", "copy": "<path with {locale}>.json" or null, "roots": ["<folder>"] }`. The verify commands of every milestone and of finish hold `forgectl ui gen --product --check`, `forgectl ui check --product` and `forgectl ui check --built --base-url <loopback url>`.
2. Milestone 1 builds the kit: a milestone 1 task runs `forgectl ui gen --product` (it writes the token and text files of the product from `ui/kit/tokens.css` and `ui/copy.json`), the kit components, and the dev-only routes `/_kit` and `/_cells/<id>?state=&role=&record=` where the recipe supports them. A test proves that both routes give 404 outside Development.
   - Library kit (MudBlazor, MUI): the user signs the real look on `/_kit` at the gate `m1`.
3. A builder never invents UI. A missing screen, state or text: the builder reports `NEEDS_DESIGN`. Run `forgectl ui needs-design --task <T-nnn> --screen <SC-nnn> --what "<text>"`, then `forgectl incident`. The user runs `/forge:change "add UI: <what>"`.
4. `forgectl ui check --built --base-url <url>` compares each built cell with its approved cell, in one run on one machine:

| Level | Compares | Rule |
|---|---|---|
| contract | anchors, repeated anchors as ordered lists, required, disabled, controls without an anchor | exact |
| text | accessible name and text per anchor, title | exact |
| structure | accessibility digest, DOM order, Tab order, headings | exact |
| style | computed values per anchor | colours exact, sizes within 1 px |
| geometry | box per anchor per width | 4 px or 2 % |
| pixels | approved picture against built picture | a flag only: the cell goes to "Must look" |

5. Scope: the cells whose files, kit or tokens changed since the last green record. At finish: `--all`. Only loopback addresses are allowed. The data targets must be confirmed (`forgectl targets`).
6. Once per milestone, after a green run: `forgectl ui check --built --sabotage --base-url <url>`. It plants 5 changes in the built page. All 5 must be found.
7. Differences come in groups (component + property + delta). The user decides once per group, at most 10 groups per milestone. More than 10: align the kit first. An accepted group is a line in `ui/deviations.json`. The next `forgectl ui check --built` records it. It is printed under "Weakened" at the gate `m<N>`.
8. `forgectl ui page --built` builds the milestone page: the approved cell live, the built cell as a picture with a link. A cell with a pixel flag is under "Must look". The user may comment per cell. Then `forgectl ui feedback import`.
9. One product test per cell, written by `forge:test-author` from `ui/cells.json` (an ARIA snapshot with `children: deep-equal`).
10. Finish: `forgectl ui check --built --all --sabotage --base-url <url>`. The final review has a UI lens: `forgectl review-check pack` prints `forgectl brief ui-reviewer` and a file path. Start one `forge:ui-reviewer` with that brief. Save its JSON answer at the printed path. Then run `forgectl review-check add <path> --source ui`.

Cases:
- A check prints `not run: <reason>`: it did not pass. Copy the line to the user. It is listed under "Not verified".
- No browser on this machine: only contract, text and structure are compared from captured HTML. Style, geometry and pixels are "not run".
- Legacy server-rendered pages: new screens only. The guarantee is "reference, not proof".
- A text or token change after the approval: `/forge:change`, then `forgectl ui check --impact`.
- Cleanup: `forgectl clean` removes `ui/review/`, the review server and `kit/looks/`.
