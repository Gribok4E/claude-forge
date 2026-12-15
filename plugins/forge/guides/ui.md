Used by: phase `ui` (after the gate `spec` in tier M and L; before the gate `spec` in tier S)
Reads: `spec.md`, `decisions.md`, the repository (source only), `templates/ui-brief.md`
Exit: forgectl next

Before the gate `plan` the UI exists only as documents in `docs/<feature>/ui/` (HTML, CSS, JSON). No product code, no install, no app start. Forge never says a design is good: scripts prove "no known defect", the user judges taste.

Print this step line at every stop. Take the round, the time and the agent starts from the last line `measured:` that `forgectl ui page` printed. With no such line write `no measured time yet`.
`UI track: step <n> of 5 (sitting <k>), round <r>. Round <measured round> took <m> min and <a> agent starts. Next: <what>.`

Start every agent with `forgectl brief <role> --mode <mode> [--part <x>]` and the one-line prompt `brief: <path>`. Never add text to that prompt.

1. Run `forgectl ui init`. It prints the mode.
   - Mode `none`: run `forgectl next`. Stop reading here.
   - Mode `M`, `M-existing`, `L`, `flows-only`: tell the user once: "A fresh session is cheaper here: /clear, then /forge:start."
<!-- forge:if tier=S -->
2. Mode `S-text` (only texts or token values change, or the screen has no prototype): write the table "UI delta" in `spec.md` with the columns screen, element, change, states, texts. No prototype, no agent. At the gate `finish` show before and after pictures of the real app: `forgectl ui shots --url <loopback url>`. Go to step 6.
3. Mode `S` (a prototype exists, at most 3 screens, no new component):
   1. Start one `forge:designer` (mode `screens`). It changes the existing prototype screens.
   2. Run `forgectl ui gen`, then `forgectl ui check --flows`. Red: one designer in mode `fix`, at most 2 rounds.
   3. Run `forgectl ui page`. Print its output. Stop. The user comments on the page.
   4. The user says "sent": `forgectl ui feedback import`, fix, `forgectl ui feedback verify`. Repeat until no `must` comment is open.
   5. No reviewer agent. The gate `spec` hashes the UI set. Go to step 6.
<!-- forge:end -->
4. Step U1, the UI brief. Copy `templates/ui-brief.md` to `docs/<feature>/ui/brief.md` when `ui init` did not. Fill every part with a default from the spec, the repository and the taste lessons (`forgectl lessons match`).
   - Show ONE card. One line per default: kit carrier, themes, languages, the format table with 8 samples, PDF engine, devices, brand inputs, logo, icon set, WCAG 2.2 AA, the 3 look axes.
   - The user changes a line or says OK. Ask nothing else here.
   - Write each default as a `D-nnn` row in `decisions.md` (state `decided`, picked `default`, tag `ui`).
   - Existing product: show the extracted token table too. The user says yes or corrects it.
5. The gate `ui-kit` is not approved: follow `forgectl guide ui-kit`. Else follow `forgectl guide ui-flows`.
6. Run `forgectl next`.

Stops for the user in mode M: (1) the brief card, (2) the map card, (3) sitting 1 and `/forge:approve ui-kit <id>`, (4) sitting 2 and `/forge:approve ui-flows <id>`. The user repeats the exact line that propose prints. End the turn when a round is ready, so the user gets a notice.

Cases:
- `ui init` prints a heavier mode than you expected (more than 3 screens, a new component or a new flow in tier S): the tier must go up. Ask the user, then `forgectl change tier M`.
- No Chrome-family browser: the scripts run source rules only. Every gate summary says so in line 1. Use `forgectl ui page --text`.
- The port is blocked: `forgectl ui page` prints a `file://` link. The user sends comments with "Copy feedback"; save the block as `docs/<feature>/ui/review/inbox.txt`.
- UI arrives later through `/forge:change`: run `forgectl ui init` then. The code stays locked until both UI gates are approved.
- The session was cleared or compacted: `forgectl next` resumes at the saved step.
- A builder needs a screen that has no design: this is `NEEDS_DESIGN`. See `forgectl guide ui-build`.
