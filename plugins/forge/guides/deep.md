Used by: depth deep, in tier M and L. Tier S and quick mode have no deep mode.
Reads: the lines that `forgectl deep start` prints; the result file that the background notification names
Exit: forgectl next

Deep mode runs some steps as a workflow: a script of this plugin that starts many agents at once with the Workflow tool.
At depth standard the same steps are single agents, and `forgectl deep start` refuses.

## Steps

1. Run `forgectl deep start <workflow>` with the flags of the table below. It checks the depth and the inputs, records the start and prints the tool call.
2. Make one Workflow tool call with exactly the printed name and args. Change nothing in the args. When the line names a file, read that file and pass its JSON object unchanged.
3. The workflow runs in the background. Do the main-thread work that the phase guide names, or stop. Do not wait in a loop.
4. The result arrives as a background notification with an output file. Run `forgectl deep done <workflow> --file <path>`. It checks the shape, stores the result outside the repo and prints the next command.
5. Run the printed next command. Never copy findings or notes by hand from the notification text.
6. `INCOMPLETE` in the output means one or more agents failed. Their part is missing. Run the workflow again, or do only that part with the fallback.

## Workflows

| Workflow | When | Command | Agents | Result goes to |
|---|---|---|---|---|
| `prep` | behind a proposed gate `spec`, `design` or `mN` | `forgectl deep start prep --gate <gate>` | one `forge:scout` per topic, at most 6 | reading notes; used after the approval when they are still fresh |
| `design-options` | design phase, costly decisions | `forgectl deep start design-options` | one agent per option, one `forge:spec-checker` and one judge per decision; at most 3 decisions with 3 options | option sheets for `design.md`; the user still chooses |
| `review` | finish, each round, at most 5, after `forgectl review-check pack` | `forgectl deep start review` | one `forge:reviewer` per lens and chunk, at most 12; one `forge:reviewer` per blocker or major finding, at most 16 | `forgectl review-check add <printed file> --source review` |
| `attack` | spec, design, finish | `forgectl deep start attack --mode <spec, design or final>` | one `forge:attacker` per actor, at most 4; one `forge:reviewer` per finding, at most 12 | `forgectl review-check add <stored file> --source attack` |
| `final-verify` | finish, after a green `forgectl verify --final` | `forgectl deep start final-verify` | one `forge:reviewer` per group of acceptance criteria, at most 8; one agent walks the manual test guide | fix every `weak`, `missing` and failed step, then `forgectl done` |
| `ui-screens` | UI track, after the gate `ui-kit`, the screens step of `forgectl guide ui-flows` | `forgectl deep start ui-screens` | one `forge:designer` per screen cluster of `map.json`, at most 30; one for emails, print and export; one for all kit requests | `forgectl ui gen`, then `forgectl ui check --flows` |
| `ui-review` | UI track, the review step, once per round, after `forgectl ui shots` | `forgectl deep start ui-review` | two `forge:ui-reviewer` per packet, each alone; one per role as a walk; `forge:spec-checker` and `forge:attacker` on the trace; one `forge:ui-reviewer` refutes; at most 32 | `forgectl ui check --findings <round>` |

## Rules

1. `prep` topics are fixed per gate. `spec`: conventions of the repo, code paths per group of `R-` IDs, external systems. `design`: file map per component, test projects. `mN`: reading notes per task of the next milestone. Other gates have no `prep`.
2. Prep notes are used only after the approval and only when they are fresh. `forgectl next` says when they are out of date: the document changed after the scouts read it. Notes that are out of date are not used. Run `prep` again or read the code yourself.
3. `attack --mode final` and `final-verify` send requests. They start only when every data target is confirmed as local and the stack is up. Start the stack first with `./dev up`. The agents send requests only to the loopback address.
4. In mode `final` an attacker writes failing tests only in the attack folder, and each file name starts with the actor id. In the modes `spec` and `design` every agent only reads.
5. No workflow commits, merges, runs `forgectl verify` or starts the stack. A wave never runs in a workflow: use `forgectl guide wave`.
6. A review verdict in the result is `confirmed`, `refuted` or `unverified`. `unverified` means no verifier looked: minor findings, and findings over the verifier limit. Judge those yourself as `forgectl guide review` says.
7. The options of `design-options` come with a recommendation. It is advice. Ask the user every costly decision as `forgectl guide design` says.
8. A result that arrives after `/clear` or in a new session is still good: `forgectl deep done` needs only the file. A lost result: run the workflow again.
9. `review` takes its round and its commit range from the round that `forgectl review-check pack` opened. `--round <n>` is only for a run with no open round.
10. `ui-screens` and `ui-review` write the brief files of their agents themselves and put only the paths into the args. Do not run `forgectl brief` for them. The steps with `forgectl ui gen`, `forgectl ui check` and the fix loop stay in the main thread.

## Fallback

Use this part when the Workflow tool is missing, is switched off, or the call is refused.

1. The printed name is not found: run `forgectl deep start <workflow> --copy`. It copies the script into the control folder and prints a call with `scriptPath` in place of the name. Make that call.
2. The tool cannot be used at all: do the same stages with Agent calls. One message per stage. `run_in_background: false`. At most 6 agents in one message.
3. Use the same roles as the table above and the args that `forgectl deep start` printed. Give each agent only ids, paths and read commands. Put no document text into a prompt.
4. Keep the stage order: first all finders (scouts, lenses, attackers, proof readers), then remove duplicates yourself (same file and lines within 3), then one verifier per blocker or major finding.
5. Write one result JSON with the Write tool to a file in the session scratchpad. It has the same fields as the workflow result. A list has at most 30 items and a text at most 300 characters. Put `{ "error": "<what failed>" }` in the place of an agent that failed and set `"incomplete": true`.
6. Run `forgectl deep done <workflow> --file <file>`. A refusal names the first field that does not fit. Repair the file from the agent answers and run it again. Never invent a row.

Result fields per workflow:

- `prep`: `gate`, `inputs` (copy it from the args), `notes` with `id`, `summary`, `refs`.
- `design-options`: `decisions` with `id`, `options` (`name`, `summary`, `cost`, `risks`, `violates`), `recommend`, `why`.
- `review`: `round`, `findings` with `lens`, `severity`, `file`, `line`, `ids`, `claim`, `evidence`, `verdict`, `note`; `counts`.
- `attack`: `mode`, `findings` with `actor`, `ab`, `title`, `steps`, `test`, `severity`, `verdict`.
- `final-verify`: `head`, `acs` with `id`, `verdict` (`proven`, `weak`, `missing`), `note`, `ref`; `walk` with `step`, `result` (`ok`, `failed`, `skipped`), `note`.
- `ui-screens`: `round`, `clusters` with `id`, `status` (`DONE`, `NEEDS_KIT_CHANGE`, `NOT_DONE`), `files`, `requests`, `note`; `nonscreen` and `kitAdd` (the same fields, or `null`); `counts`.
- `ui-review`: `round`, `agents` with `id`, `mode`, `rows`, `file`; `findings` with `n`, `packet`, `mode`, `severity`, `cell`, `anchor`, `rule`, `claim`, `seen`, `verdict`, `note`; `trace` with `source`, `severity`, `ids`, `claim`; `counts`.

## Limits

Tell the user these limits once, when deep is chosen:

- A workflow cannot ask the user a question during a run.
- It runs in the background and stops when the session ends. The result arrives as a background notification.
- At most 16 agents run at the same time.
- Each launch may ask the user for approval.
- A resumed run repeats every agent after the first failed one.
- A subagent cannot start a workflow. Only the main session does.
- Deep costs clearly more tokens than standard. The amount is not measured.
