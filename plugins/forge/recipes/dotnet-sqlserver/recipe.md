# Recipe: .NET, SQL Server, Compose

## 1 When to use

A .NET service (ASP.NET Core, .NET 8 or newer) with SQL Server and Entity Framework Core. The stack runs in Docker Compose with the real SQL Server image. Not for .NET Framework or IIS: that stack cannot run locally in containers, so stop and ask the user.

## 2 Tools and downloads rows

Keep these rows of `templates/parts/tools-downloads.md` in the design section "Tools and downloads":

- Docker engine with Compose >= 2.20
- `mcr.microsoft.com/mssql/server:2022-CU27-ubuntu-22.04` (2.34 GB, x64 only, Developer edition, `ACCEPT_EULA=Y`)
- `otel/opentelemetry-collector:0.166.0`
- `mcr.microsoft.com/aspire/dashboard:<tag pinned at design time>`
- NuGet audit (part of the SDK)
- With UI: Playwright with Chromium. With external services: `wiremock/wiremock:<pinned tag>` or a small fake server in the repo.

## 3 Files to create

| File | Content |
|---|---|
| `dev` | `#!/bin/sh`, then `exec dotnet run --project "$(dirname "$0")/tools/Dev" --no-launch-profile -- "$@"` |
| `dev.cmd` | `@echo off`, then `dotnet run --project "%~dp0tools\Dev" --no-launch-profile -- %*` |
| `tools/Dev/` | console project: the launcher (verbs of heading 4) |
| `tools/Seed/` | console project: `Database.MigrateAsync()`, then the seed; `--reset` uses `Respawn` |
| `compose.yaml` | the stack file of heading 5 |
| `ops/otelcol.yaml` | copy of `templates/launcher/otelcol.yaml` |
| `.gitattributes` | `* text=auto eol=lf` for the mounted files |
| `.gitignore` | the line `.dev/` |

## 4 Verb table with exact commands

| Verb | Commands |
|---|---|
| `doctor` | check `dotnet --version`, Docker, Compose >= 2.20, Docker memory >= 4 GB; one line per missing item with the install command; install nothing |
| `up` | write `.dev/secrets/compose.env` (mode 600) with `DB_SA_PASSWORD=LOCALSECRET-<24 hex>`, `DEV_UID`, `DEV_GID`; then `docker compose -p <instance> --env-file .dev/secrets/compose.env up -d --build --wait --wait-timeout 300`; read each port with `docker compose -p <instance> port <service> <inner>`; poll `ready` of each app from the host; write `.dev/run.json` |
| `up --isolated` | the same with every port variable set to `0` |
| `down` | `docker compose -p <instance> down -v --remove-orphans --timeout 10`; remove `.dev/run.json` and `.dev/secrets/` |
| `reset` | `docker compose -p <instance> run --rm seed --reset`; exit 3 when the stack is not up |
| `test` | `dotnet test --filter "Category!=Integration&Category!=E2E" --logger "trx;LogFileName=unit.trx" --results-directory .dev/results/test` |
| `e2e` | `dotnet test --filter "Category=Integration\|Category=E2E" --logger "trx;LogFileName=e2e.trx" --results-directory .dev/results/e2e`; exit 3 when the stack is not up |
| `e2e` with UI | also `npx playwright test --retries 0 --forbid-only --reporter=junit` with `PLAYWRIGHT_JUNIT_OUTPUT_NAME=.dev/results/e2e/ui.xml` |
| `e2e --repeat N` | N runs of the filter; for Playwright `--repeat-each N` |
| `check` | `dotnet format --verify-no-changes`, `dotnet build --no-restore -warnaserror`, then `test` |
| `verify` | `dotnet restore --locked-mode`, `dotnet list package --vulnerable --include-transitive` (red on High or Critical), `check`, `up`, `e2e`; leave the stack as it was found |

Rules for every verb:
- An unknown verb prints the usage text and exits 2. The instance name is `<product>-<first 8 hex of sha1(lower-case real path of the checkout)>`.
- A second `up` on a healthy stack changes nothing: the same `startedAt` and `baseUrl`.
- `test` and `e2e` empty their folder `.dev/results/<verb>/` first.
- Test processes get `DEV_RUN_FILE` (absolute path of the run file).
- Control: when `E2E_BASE_URL` is set, `e2e` skips the "is it up" check, writes `.dev/run.control.json` with that URL for every service, and points `DEV_RUN_FILE` at it.

## 5 Stack file

`compose.yaml`, checked with `docker compose config`:

```yaml
services:
  db:
    image: mcr.microsoft.com/mssql/server:2022-CU27-ubuntu-22.04
    platform: linux/amd64
    environment:
      ACCEPT_EULA: "Y"
      MSSQL_PID: Developer
      MSSQL_SA_PASSWORD: ${DB_SA_PASSWORD:?Start the stack with ./dev up}
    ports:
      - "127.0.0.1:${DB_PORT:-14330}:1433"
    healthcheck:
      test: ["CMD-SHELL", "/opt/mssql-tools18/bin/sqlcmd -C -S localhost -U sa -P \"$$MSSQL_SA_PASSWORD\" -Q \"SELECT 1\" -b"]
      interval: 3s
      retries: 40
    deploy: { resources: { limits: { memory: 2g } } }
  seed:
    build: { context: ., dockerfile: tools/Seed/Dockerfile }
    environment:
      ConnectionStrings__Db: Server=db,1433;Database=<product>;User Id=sa;Password=${DB_SA_PASSWORD:?Start the stack with ./dev up};TrustServerCertificate=True
    depends_on:
      db: { condition: service_healthy }
    restart: "no"
  app:
    build: { context: ., dockerfile: src/<Product>.Api/Dockerfile }
    environment:
      ASPNETCORE_ENVIRONMENT: Production
      ASPNETCORE_HTTP_PORTS: "8080"
      ConnectionStrings__Db: Server=db,1433;Database=<product>;User Id=sa;Password=${DB_SA_PASSWORD:?Start the stack with ./dev up};TrustServerCertificate=True
      OTEL_EXPORTER_OTLP_ENDPOINT: http://otelcol:4317
      OTEL_SERVICE_NAME: <product>-api
      OTEL_METRIC_EXPORT_INTERVAL: "1000"
    ports:
      - "127.0.0.1:${APP_PORT:-18080}:8080"
    networks: [default, attack]
    depends_on:
      seed: { condition: service_completed_successfully }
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

The network `attack` is internal: the attack tests reach the app, and nothing on it reaches the internet. The dashboard takes OTLP on port 18889 inside the stack.

## 6 Health and telemetry wiring

- Packages: `OpenTelemetry.Extensions.Hosting`, `OpenTelemetry.Exporter.OpenTelemetryProtocol` (`UseOtlpExporter()`), `OpenTelemetry.Instrumentation.AspNetCore`, `OpenTelemetry.Instrumentation.SqlClient`.
- Own signals need `AddMeter("<name>")` and `AddSource("<name>")`.
- Health: `MapHealthChecks("/health/live", new() { Predicate = _ => false })` and `MapHealthChecks("/health/ready")` with `AddDbContextCheck<T>()`. Both stand outside any `IsDevelopment()` block.
- Redaction: `Microsoft.Extensions.Compliance.Redaction` for the fields marked `pii` or `secret`.
- An error response returns the trace id (`Activity.Current?.TraceId`).

## 7 Tests and result files

- xUnit. Unit tests have no category. Tests that need the stack carry `Category=Integration` or `Category=E2E`.
- In-process telemetry tests: `Microsoft.Extensions.Diagnostics.Testing` (`MetricCollector<T>`, `FakeLogCollector`) and `OpenTelemetry.Exporter.InMemory`. Create meters through `IMeterFactory`. The test name carries the `S-` ID.
- Integration tests read the connection and the base URL from the file named in `DEV_RUN_FILE`. Attack tests: the test configuration of the product sets `ATTACK_DB_NAME` from its own connection string. Forge and the launcher never set it; forge gives the other `ATTACK_` variables from `.dev/run.json`.
- No EF in-memory provider. `Testcontainers.MsSql` only where the repo already uses it.
- Result files: `.dev/results/test/unit.trx`, `.dev/results/e2e/e2e.trx`, with UI also `.dev/results/e2e/ui.xml`. The trace probe writes `.dev/results/e2e/trace-probe.txt`.

## 8 Seed and privacy markers

- Seed data is synthetic and committed, with fixed IDs, 2 tenants and one user per role.
- Every personal field holds `PIICANARY-<tenant>-<n>`. E-mail addresses end with `@example.com`.
- The only password is the generated `LOCALSECRET-<24 hex>` in `.dev/secrets/compose.env`. No password is committed. The disposable database name goes into `database` of `.dev/run.json`.

## 9 Traps

- One engine per checkout: each SQL Server instance needs about 2 GB. Run `./dev down` before a cold start when Docker memory is low.
- `dotnet run --file` leaves a cache folder outside the clone. So the launcher is a project, not a file.
- Playwright for .NET needs `pwsh`. So browser tests use Playwright Test on Node.
- The Aspire template maps the health endpoints only in Development. Map them in every environment.
- On an arm64 host the SQL Server image runs under emulation. Keep `platform: linux/amd64` on `db`, or the stack rule SL10 warns.

## 10 Not verified

- This recipe was not run end to end: only the stack file was parsed with `docker compose config`. The first M1 cold start of a real product is the test.
- SQL Server under emulation on arm64 is not supported by Microsoft.
- The dashboard image name and its ports (UI 18888, OTLP 18889) were read from the registry. No container was started. The design gate pins the tag.
- Clean machine (tool caches are reused), other operating systems, upgrade of existing data.
