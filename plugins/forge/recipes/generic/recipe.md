# Recipe: generic launcher contract

## 1 When to use

Any stack without its own recipe, and every existing repo that already has a start command (`make`, `docker compose`, scripts). The contract below is all that the proofs need. Write the launcher in the language of the product.

## 2 Tools and downloads rows

Keep the rows of `templates/parts/tools-downloads.md` that the product needs:

- Docker engine with Compose >= 2.20 (not for a process runner)
- the database image of the product, with a pinned tag
- `otel/opentelemetry-collector:0.166.0` and `mcr.microsoft.com/aspire/dashboard:<tag pinned at design time>` (service products)
- the audit tool of the package manager

## 3 Files to create

| File | Content |
|---|---|
| `dev` | executable, LF line ends, two lines: `#!/bin/sh` and one `exec` of the script |
| `dev.cmd` | two lines: `@echo off` and the same call with `%~dp0` and `%*` |
| one script behind them | in the language of the product (Node products: `templates/launcher/dev.mjs`) |
| `ops/otelcol.yaml` | copy of `templates/launcher/otelcol.yaml` (service products) |
| `.gitignore` | the line `.dev/` |

## 4 Verb table with exact commands

| Verb | Behaviour | Exit |
|---|---|---|
| `doctor` | checks tools, versions, Docker memory, missing browsers; one line per missing item with the install command; installs nothing | 0 ok, 1 missing |
| `up [--isolated]` | starts every row of the design section "Local stack" in production configuration with local values; returns when all health checks pass; writes `.dev/run.json`; a second `up` on a healthy stack changes nothing; `--isolated` takes free ports | 0, 1 |
| `down` | stops and removes containers, volumes, networks and processes of this instance; removes `.dev/run.json` and `.dev/secrets/`; works when nothing runs | 0 |
| `reset` | puts the data back to the seed state | 0, 1, 3 stack not up |
| `test` | unit tests; needs no stack and no container | 0, 1 |
| `e2e [--repeat N] [--only <path>...]` | integration, end-to-end and browser tests against the running stack; no retries | 0, 1, 3 stack not up |
| `check` | fast: format, lint, build with warnings as errors, unit tests | 0, 1 |
| `verify` | full: locked restore, audit, `check`, `up`, `e2e`; leaves the stack as it found it; CI calls exactly this | 0, 1 |

An unknown verb prints the usage text and exits 2.

Checklist:
- [ ] Instance name = `<product>-<first 8 hex of sha1(lower-case real path of the checkout)>`. It is the Compose project name.
- [ ] Every published port is `"127.0.0.1:${NAME_PORT:-<default>}:<inner>"`. With `--isolated` the launcher sets each variable to `0` and reads the real port with `docker compose port`.
- [ ] `up` writes each local secret as `LOCALSECRET-<24 hex>` into `.dev/secrets/` (mode 600). No password is committed.
- [ ] Test results go to `.dev/results/<verb>/` as TRX or JUnit XML. The verb empties that folder first. Logs go to `.dev/logs/`.
- [ ] Test processes get `DEV_RUN_FILE`, the absolute path of the run file. Tests read their targets only from that file.
- [ ] Control: when `E2E_BASE_URL` is set, `e2e` skips the "is it up" check, writes `.dev/run.control.json` with that URL for every service, and points `DEV_RUN_FILE` at it.
- [ ] The launcher never changes a tracked file and never writes outside the checkout, except tool caches.
- [ ] No outward command in the launcher: no push, no publish, no cloud tool.

What the cold start calls, in order, in a clean clone with a stripped environment (`PATH`, a temp `HOME`, `TMPDIR`, `LANG=C`):

1. `./dev doctor` (exit 0)
2. `./dev e2e` with `E2E_BASE_URL` at a dead address (exit 1, tests ran, none passed)
3. `./dev up --isolated` (exit 0), then it reads `.dev/run.json`
4. `./dev test` (exit 0, more than 0 tests)
5. `./dev e2e` two times (exit 0, no failed and no skipped test)
6. `./dev reset`, then `./dev e2e` (exit 0)
7. `./dev up` again (`startedAt` and `baseUrl` do not change)
8. `./dev down` (exit 0), then the leak check: no container, volume, network, open port or live process of the instance; no changed tracked file
9. `./dev e2e` (exit 3)

CLI or library product, short list: `doctor`, `check`, `test`, `e2e`, `e2e` again, the leak check.

## 5 Stack file

With Compose: one service per row of "Local stack", every tag pinned, every port on 127.0.0.1 with a variable, every password as `${NAME:?Start the stack with ./dev up}`, a health check per service, the networks `default` and `attack` (`internal: true`) on the app. The other recipes show a full file.

`.dev/run.json` (written by `up`, removed by `down`):

```json
{
  "schema": 1,
  "instance": "shop-3a5cdd73",
  "runner": "compose",
  "isolated": true,
  "startedAt": "2026-12-06T10:00:00.000Z",
  "baseUrl": "http://127.0.0.1:64720",
  "database": "shop_dev_3a5cdd73",
  "services": {
    "app": { "role": "app", "url": "http://127.0.0.1:64720", "live": "/health/live", "ready": "/health/ready" },
    "db": { "role": "dependency", "url": "tcp://127.0.0.1:64721" },
    "otelcol": { "role": "telemetry" },
    "dashboard": { "role": "monitor-ui", "url": "http://127.0.0.1:64722" }
  },
  "pids": [],
  "tap": ".dev/tap/otlp.jsonl",
  "results": ".dev/results",
  "logs": ".dev/logs"
}
```

Roles: `app`, `dependency`, `fake`, `telemetry`, `monitor-ui`. Every URL host is `127.0.0.1`, `localhost` or `[::1]`. `database` is the name of the disposable database.

Process runner without Docker (a product with no container):
- `up` starts each process detached, with its output in `.dev/logs/`, and writes every process id into `pids`. `runner` is `process`.
- With `--isolated` each process listens on port 0 and reports its real port to the launcher (a port file in `.dev/`).
- `down` stops every process id of `pids` and removes the run file.

Wrap an existing start command (ladder level 1 to 3) without changing it:
- `doctor` checks the tools that the old command needs.
- `up` calls the old command (`make up`, `docker compose up -d --wait`, a script), waits for the health checks from the host, and writes `.dev/run.json` with the real addresses.
- `down` calls the old stop command. `reset` calls the old seed or restore script.
- `test` and `e2e` call the old test commands with a result file in `.dev/results/<verb>/`.
- Fixed ports and a shared instance name stay as gaps in the gap table until the plan says `now (M0)`.

## 6 Health and telemetry wiring

- `GET /health/live` checks no dependency. `GET /health/ready` checks every hard dependency with a timeout. Both exist in every environment.
- OpenTelemetry SDK of the language with OTLP export to `OTEL_EXPORTER_OTLP_ENDPOINT`. The stack sets `OTEL_METRIC_EXPORT_INTERVAL=1000`.
- Collector: `templates/launcher/otelcol.yaml`. Receivers `otlp` (gRPC 4317, HTTP 4318). Exporters `file` (`/tap/otlp.jsonl`, mounted from `.dev/tap`) and `otlp` to `dashboard:18889`. One pipeline each for traces, metrics and logs with both exporters.
- Logs carry `trace_id` and `span_id`. An error response returns the trace id.
- Existing repo: keep its telemetry library, names and correlation header.

## 7 Tests and result files

- Unit tests need no stack. Their result file goes to `.dev/results/test/`.
- e2e tests read every target from the file named in `DEV_RUN_FILE`. Their result file goes to `.dev/results/e2e/`. Attack tests: the test configuration of the product sets `ATTACK_DB_NAME` from its own connection string. Forge and the launcher never set it; forge gives the other `ATTACK_` variables from `.dev/run.json`.
- Formats: JUnit XML or TRX. A run with 0 tests is red.
- No retries, no fixed sleep, no focus mark, no in-memory database.

## 8 Seed and privacy markers

- Seed data is synthetic and committed, with fixed IDs, 2 tenants and one user per role.
- Every personal field holds `PIICANARY-<tenant>-<n>`. Local secrets are `LOCALSECRET-<24 hex>`.
- E-mail addresses end with `@example.com`, `@example.org`, `.test` or `.invalid`.

## 9 Traps

- A launcher that needs a file that is not committed is red in the clean clone.
- A shell variable of your own session does not reach the launcher: the environment is stripped.
- A fixed port fails when a second instance runs beside the first one.
- An `e2e` verb that exits 0 with no result file is red.
- Mounted files need LF line ends: add `* text=auto eol=lf` to `.gitattributes`.

## 10 Not verified

- Clean machine (tool caches are reused) and other operating systems.
- Real external services: only fakes run locally.
- Performance, load, and the upgrade of existing data.
- Git submodules and LFS files in the clean clone.
