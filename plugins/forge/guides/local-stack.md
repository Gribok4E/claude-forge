Used by: discover, design, plan, build, milestone and finish, when the product must start with one command (all tiers; tier S only uses an existing launcher)
Reads: `templates/parts/local-stack.md`, `tools-downloads.md`, `gap-table.md`, `readme-run-locally.md`, one recipe, `templates/launcher/`
Exit: forgectl coldstart

The launcher is `./dev` (`dev.cmd` on Windows) with the verbs `doctor`, `up`, `down`, `reset`, `test`, `e2e`, `check`, `verify`. It writes only into `.dev/`.

1. Discover (tier M, L; tier S only reads): find how the repo starts today. Take the script result first, then one scout that answers with `file:line`. Read the product kind from `forgectl status`. When it is missing, ask the user once: service, CLI or library.
2. Design (tier M, L): pick one recipe and read it once: `recipes/<stack>/recipe.md` of the plugin. The stacks are `dotnet-sqlserver`, `ts-node-react` and `generic`. Fill the sections "Local stack" and "Tools and downloads" from `templates/parts/`. The runner is Compose. Run `forgectl stacklint tools` and show the missing rows at the gate.
3. Plan, new product (tier M, L): M1 holds this fixed work and one thin user-visible slice: launcher and `dev.cmd`; stack and seed; one e2e test; health endpoints; OpenTelemetry wiring with dashboard and tap; the trace probe; the `check` pipeline; the CI line `./dev verify`; README "Run locally"; a green cold start; the verify canary. Not in M1: the attack tests (milestone of the first operation with a login) and alert rules with the runbook (milestone of the first alert signal).
4. Plan, verify commands: write the launcher lines into "Verify commands": `task: ./dev test`, `milestone: ./dev check` then `./dev up` and `./dev e2e`, `final: ./dev verify`. List the launcher, stack, seed and CI files under "Protected files".
5. Plan, existing repo (tier M, L): run `forgectl coldstart --level`. It never fails the plan gate. Fill the gap table from `templates/parts/gap-table.md`. Copy the earlier choices from the newest `docs/*/plan.md` that has a gap table and ask only "still right?". The rows with `now (M0)` become milestone M0. Tier S: no gap table. Write one line: "launcher level <n>, not raised".
6. Build M1 or M0: copy `dev` and `dev.cmd` from `templates/launcher/`. Node product: copy `dev.mjs` to `tools/dev.mjs` and put the services and commands of the product into `tools/dev.config.json`. Other stacks: write the script from the verb table of the recipe. Copy `otelcol.yaml` to `ops/otelcol.yaml`. Add `.dev/` to `.gitignore`. Each task still goes red first, then green.
7. During build: start and stop with `./dev up` and `./dev down`. The user may add the allow rule `Bash(./dev *)`. Do not put a variable or `cd` before the command. A builder of a parallel batch runs `./dev test` only.
8. Milestone close (tier M, L): after `forgectl verify --milestone` is green, start `forgectl coldstart` in the background. When it refuses for memory, run `./dev down` first. Tier S: `forgectl coldstart --if-needed`.
9. A red cold start: read the named step and the failure log. Fix the product, not the proof. Never add a retry, a sleep or an exception to make it green. Second red at the same step: read `forgectl guide debug`. Third red: stop and ask the user.
10. A hollow test (it passed at the dead address): the test must read its target from the file named in `DEV_RUN_FILE`. Move a test that needs no stack to the unit tests.
11. Finish: write the README blocks "Run locally" and "Runbook" from `templates/parts/readme-run-locally.md`. The "Run locally" block equals the `final:` verify line.
12. Stop and ask the user when: Docker is missing and the tier is M or L; an image is not in the approved "Tools and downloads" list; the stack cannot run on this machine (.NET Framework, IIS); a target that is not local is needed.

Ladder (measured in a clean clone; a feature never lowers the level):

| Level | Meaning |
|---|---|
| 0 | no launcher at HEAD |
| 1 | `./dev doctor` passes |
| 2 | the dependencies start in containers from a clean clone |
| 3 | the data can be rebuilt (`reset`; a second `up` changes nothing) |
| 4 | nothing is left behind and nothing points outside the machine |
| 5 | the e2e tests are real: red at a dead address, green on the stack, exit 3 when the stack is down |

Rules that the proofs check:
- Every published port is `"127.0.0.1:${NAME_PORT:-<default>}:<inner>"`. Every image tag is pinned.
- No password in a committed file. `./dev up` writes each local secret as `LOCALSECRET-<24 hex>` into `.dev/secrets/`.
- No test retry, no fixed sleep, no in-memory database, no address outside the machine.
- An allowed finding is one line in the approved section "Local stack": `Exception: SLnn <file>:<line> <reason>`.
- Forge installs nothing. After the gate `design` is approved, `./dev up` may pull the listed images.

CLI or library product: the verbs `doctor`, `test`, `e2e`, `check` and `verify` are required. `up`, `down` and `reset` exist and exit 0 when there is nothing to start. `e2e` runs the built program, or the packed library from a sample consumer. The cold start uses a short step list.
