# Recipe: TypeScript, Node, React, Postgres

## 1 When to use

A Node service in TypeScript with a React UI and Postgres. The stack runs in Docker Compose. The launcher is the reference script `templates/launcher/dev.mjs`. It needs Node 22 or newer and no package.

## 2 Tools and downloads rows

Keep these rows of `templates/parts/tools-downloads.md` in the design section "Tools and downloads":

- Docker engine with Compose >= 2.20
- `postgres:17-alpine` and `otel/opentelemetry-collector:0.166.0`
- `mcr.microsoft.com/aspire/dashboard:<tag pinned at design time>`
- Playwright with Chromium (`npx playwright install chromium`) and `npm audit` (part of npm)
- With external services: `wiremock/wiremock:<pinned tag>` or a small Node server in the repo.

## 3 Files to create

| File | Content |
|---|---|
| `dev`, `dev.cmd` | copies of `templates/launcher/dev` and `dev.cmd` |
| `tools/dev.mjs` | copy of `templates/launcher/dev.mjs`, not changed |
| `tools/dev.config.json` | the values of this product (see below) |
| `compose.yaml` | the stack file of heading 5 |
| `ops/otelcol.yaml` | copy of `templates/launcher/otelcol.yaml` |
| `instrumentation.ts` | the OpenTelemetry start-up of heading 6 |
| `.gitignore` | the line `.dev/` |

`tools/dev.config.json` replaces the defaults at the top of `dev.mjs`, key by key:

```json
{
  "product": "shop", "database": "shop_dev",
  "services": {
    "app": { "role": "app", "inner": 8080, "portVar": "APP_PORT", "scheme": "http", "live": "/health/live", "ready": "/health/ready" },
    "db": { "role": "dependency", "inner": 5432, "portVar": "DB_PORT", "scheme": "tcp" },
    "otelcol": { "role": "telemetry" }, "dashboard": { "role": "monitor-ui", "inner": 18888, "portVar": "DASHBOARD_PORT", "scheme": "http" }
  },
  "secrets": ["DB_PASSWORD"],
  "tools": [{ "name": "Chromium for Playwright", "command": ["node", "tools/has-chromium.mjs"], "install": "npx playwright install chromium" }]
}
```

A service key equals its Compose service name. A `tools` row is a command that exits with a code other than 0 when the tool is missing. `tools/has-chromium.mjs` exits 1 when the file `chromium.executablePath()` of `@playwright/test` does not exist.

## 4 Verb table with exact commands

| Verb | Commands |
|---|---|
| `doctor` | Docker, Compose >= 2.20, Docker memory, then each `tools` row; one line per missing item with the install command; installs nothing |
| `up` | write `.dev/secrets/compose.env` (mode 600) with `DB_PASSWORD=LOCALSECRET-<24 hex>`, `DEV_UID`, `DEV_GID`; `docker compose -p <instance> -f compose.yaml --env-file .dev/secrets/compose.env up -d --build --wait --wait-timeout 300`; `docker compose -p <instance> port <service> <inner>` per service; poll `ready`; write `.dev/run.json` |
| `up --isolated` | the same with every port variable set to `0` |
| `down` | `docker compose -p <instance> down -v --remove-orphans --timeout 10`; remove `.dev/run.json` and `.dev/secrets/` |
| `reset` | `docker compose -p <instance> run --rm seed --reset`; exit 3 when the stack is not up |
| `test` | `npx vitest run --reporter=junit --outputFile=.dev/results/test/unit.xml` |
| `e2e` | `npx playwright test --retries 0 --forbid-only --reporter=junit` with `PLAYWRIGHT_JUNIT_OUTPUT_NAME=.dev/results/e2e/e2e.xml`; exit 3 when the stack is not up |
| `e2e --repeat N`, `e2e --only <path>...` | adds `--repeat-each N`; adds the paths |
| `check` | `npx prettier --check .`, `npx eslint . --max-warnings 0`, `npx tsc --noEmit`, then `test` |
| `verify` | `npm ci`, `npm audit --audit-level=high`, `check`, `up`, `e2e`; leaves the stack as it was found |

These are the defaults of `dev.mjs`. Change a command with the keys `test`, `e2e`, `e2eEnv`, `repeatFlag`, `check`, `verifyFirst` and `reset` of `tools/dev.config.json`. An unknown verb prints the usage text and exits 2.

## 5 Stack file

```yaml
services:
  db:
    image: postgres:17-alpine
    environment:
      POSTGRES_PASSWORD: ${DB_PASSWORD:?Start the stack with ./dev up}
      POSTGRES_DB: <product>
    ports:
      - "127.0.0.1:${DB_PORT:-15432}:5432"
    healthcheck: { test: ["CMD-SHELL", "pg_isready -U postgres -d <product>"], interval: 2s, retries: 30 }
  seed:
    build: { context: ., dockerfile: Dockerfile, target: seed }
    environment:
      DATABASE_URL: postgres://postgres:${DB_PASSWORD:?Start the stack with ./dev up}@db:5432/<product>
    depends_on:
      db: { condition: service_healthy }
    restart: "no"
  app:
    build: { context: ., dockerfile: Dockerfile, target: app }
    environment:
      NODE_ENV: production
      PORT: "8080"
      DATABASE_URL: postgres://postgres:${DB_PASSWORD:?Start the stack with ./dev up}@db:5432/<product>
      OTEL_EXPORTER_OTLP_ENDPOINT: http://otelcol:4318
      OTEL_SERVICE_NAME: <product>-api
      OTEL_METRIC_EXPORT_INTERVAL: "1000"
    ports:
      - "127.0.0.1:${APP_PORT:-18080}:8080"
    networks: [default, attack]
    depends_on:
      seed: { condition: service_completed_successfully }
    healthcheck:
      test: ["CMD", "node", "-e", "fetch('http://127.0.0.1:8080/health/ready').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
      interval: 2s
      retries: 30
  otelcol:
    image: otel/opentelemetry-collector:0.166.0
    command: ["--config=/etc/otelcol/config.yaml"]
    user: "${DEV_UID}:${DEV_GID}"
    volumes:
      - ./ops/otelcol.yaml:/etc/otelcol/config.yaml:ro
      - ./.dev/tap:/tap
  dashboard:
    image: mcr.microsoft.com/aspire/dashboard:<pinned tag>
    environment:
      ASPIRE_DASHBOARD_UNSECURED_ALLOW_ANONYMOUS: "true"
    ports:
      - "127.0.0.1:${DASHBOARD_PORT:-18888}:18888"
networks:
  attack:
    internal: true
```

The app serves the built React files. Fakes for external services are more services with the role `fake`: `wiremock/wiremock:<pinned tag>` or a Node server in the repo.

## 6 Health and telemetry wiring

- Packages: `@opentelemetry/sdk-node`, `@opentelemetry/api`, `@opentelemetry/auto-instrumentations-node`. Start with `node --import ./instrumentation.js`.
- Logs: `pino` with `redact` for the fields marked `pii` or `secret`, and `@opentelemetry/instrumentation-pino` for `trace_id` and `span_id`.
- Health: `GET /health/live` checks nothing. `GET /health/ready` runs `SELECT 1` with a timeout. Both exist in every environment. An error response returns the trace id.
- React: the UI shows the trace id of a failed API call, and an e2e test asserts it. No browser SDK.

## 7 Tests and result files

- Unit tests: Vitest. In-process telemetry tests use `InMemorySpanExporter` and `InMemoryMetricExporter`. The test name carries the `S-` ID.
- e2e tests: Playwright Test. They read the base URL from the file named in `DEV_RUN_FILE`, never from a literal address. Attack tests: the test configuration of the product sets `ATTACK_DB_NAME` from its own connection string. Forge and the launcher never set it; forge gives the other `ATTACK_` variables from `.dev/run.json`.
- Result files: `.dev/results/test/unit.xml` and `.dev/results/e2e/e2e.xml`. The trace probe writes `.dev/results/e2e/trace-probe.txt`.

## 8 Seed and privacy markers

- Seed data is synthetic and committed, with fixed IDs, 2 tenants and one user per role.
- Every personal field holds `PIICANARY-<tenant>-<n>`. E-mail addresses end with `@example.com`.
- The only password is the generated `LOCALSECRET-<24 hex>` in `.dev/secrets/compose.env`. No password is committed. The seed service runs the migrations first. `--reset` empties the tables and seeds again.

## 9 Traps

- Do not set `retries` in `playwright.config.ts`, and keep no `.only(`. The stack rules fail on both.
- No `waitForTimeout`: wait for a response or for an element. No `pg-mem` and no in-memory database in a test.
- `npx` must find the local packages: run `npm ci` before `./dev check` on a clean clone (`./dev verify` does it).
- A port variable with the value `0` gives a free port. Read the real port only from `.dev/run.json`.

## 10 Not verified

- This recipe was not run end to end with a real product. `dev.mjs` is tested with a fake `docker` program only.
- The dashboard image name and its ports (UI 18888, OTLP 18889) were read from the registry. No container was started. The design gate pins the tag.
- Clean machine (tool caches are reused), other operating systems, upgrade of existing data.
