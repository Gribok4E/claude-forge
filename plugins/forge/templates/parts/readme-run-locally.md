## Run locally

Requirements: Docker with Compose 2.20 or newer, and <the SDK of the product with its version>.
On Windows use `dev.cmd` in place of `./dev`.

1. `./dev doctor` checks the tools. It prints one line per missing tool with the install command. It installs nothing.
2. `./dev up` starts the whole stack and waits until it is healthy. It listens on 127.0.0.1 only.
3. The addresses are in `.dev/run.json`: the product under `baseUrl`, the monitoring dashboard under `services.dashboard.url`.
4. `./dev e2e` runs the end-to-end tests against the running stack. `./dev reset` puts the seed data back.
5. `./dev verify` runs the full check: restore, audit, format, lint, build, unit tests, start, end-to-end tests. CI runs the same command.
6. `./dev down` stops the stack and removes its containers, volumes and local secrets.

Checked by forge only: clean-clone start, stack rules, signals in the tap.

## Runbook

<!-- One entry per alert of design.md "Observability". Start this block in the milestone of the first alert signal. -->

### <alert name>

- Meaning: <what the user sees when this alert fires>
- First look: <dashboard view, signal name or trace to open first>
- Fix: <the first safe action, and who decides the next one>
