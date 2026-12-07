Used by: `forge:designer` in every mode (the brief points here)
Reads: `ui/brief.md`, `ui/map.json`, the kit, `templates/screen.html`, `templates/kit.html`
Exit: forgectl ui check --files <own files>

Words: a cell is one screen in one state for one role and one record status. An anchor is an element with `data-ui`.

1. Attributes. Use only these:

| Attribute | Meaning |
|---|---|
| `data-ui` | anchor. On controls, headings and texts. Never on a wrapper |
| `data-when` | the state that shows this block (`default`, `empty`, `loading`, ...) |
| `data-roles` | the roles that see the element |
| `data-if` | a record condition (`status=paid`) |
| `data-bind` + `data-format` | a value from the mock set and its format type |
| `data-each` | repeat for every record of a set |
| `data-action` + `data-next` | an action and the cell it opens |
| `data-copy` | a text key of `copy.json` |
| `data-kit` | a gallery cell of a kit component: `<name>.<variant>.<state>` |
| `data-kit-pending` | the kit lacks this part (see step 5) |
| `data-scroll="x"` | this block may scroll sideways |

2. Not allowed: `<style>`, `style=`, `on*=`, inline scripts, classes outside the kit, typed dates or amounts, outside addresses (`http`, `//`). Behaviour is native HTML: `<dialog>`, `popover`, `<details>`.
3. Cell URL: `screens/SC-012-invoice-list.html?state=empty&role=clerk&record=paid&theme=dark&locale=pseudo`. It works from `file://`. Every overlay has a URL and is a cell.
4. Mock rules (`mock/<object>.js`; line 1 is fixed, then one JSON set per line):
   - in one record all fields of one type show different texts;
   - rows are in a fixed shuffled order; two records share the first sort key;
   - sets with 0, 1, 2, 5 and many records;
   - per `BR-` rule: values at limit - 1, limit and limit + 1;
   - an entity id has equal values in every set;
   - only `example.com` and `.test` data. No real person, no real company.
5. A missing component: add a line to `kit/requests.json` (`name`, `class`, `by`, `screens`, `why`, `state: "open"`) and use its class with `data-kit-pending`. Never edit `kit/components/` after the kit approval. A new part goes to `kit/additions/` (mode `kit-add` only).
6. Files you never write: `screens.md`, `flows.md`, `copy.json`, `cells.json`, `kit/tokens.css`, `kit/kit.css`, `kit/index.html`, `handoff/`, `kit/runtime/`, `review/`. No notes and no plan files in the UI folder.
7. Texts: real words and the sample data of the brief. One key = one text. One action = one label everywhere. Every empty state says what to do next. Every error says what happened and what to do.
8. Every state of `map.json` has its own block, and the block differs from `default`. Visible actions per role and record status equal the `rules` table of the map.
9. You may run only `forgectl ui check --files <paths>`, `forgectl ui check --kit`, `forgectl ui check --map`, `forgectl ui gen` and `forgectl ui gen --check`.
10. Return DONE only after `forgectl ui check --files <own files>` exits 0. Answer in 5 lines plus `FILES:`.

Reports instead of a guess:
- `NEEDS_SPEC`: the spec contradicts itself or lacks a business fact.
- `NEEDS_KIT_CHANGE`: an approved kit part must change.
- `Questions:` one business question per line.
