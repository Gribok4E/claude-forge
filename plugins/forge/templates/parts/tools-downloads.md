## DS-nn Tools and downloads

<!-- Forge installs nothing. Keep the rows of your recipe, delete the others, add what the product needs. Pin every version. -->
<!-- After the gate "design" is approved, "./dev up" may pull the listed images. Run "forgectl stacklint tools" to see what is missing here. -->

| Tool or image | Version (pinned) | Size | Needed for | Sends out | Licence or EULA | Install command | If declined |
|---|---|---|---|---|---|---|---|
| Docker engine with Compose | Compose >= 2.20 | <size> | all: the local stack | image pulls | Apache-2.0 (Docker Desktop has its own terms) | installed by the user | no local stack: DoD rows 6-13 "not verified" |
| mcr.microsoft.com/mssql/server:2022-CU27-ubuntu-22.04 | 2022-CU27-ubuntu-22.04 | 2.34 GB, x64 only | dotnet: database | nothing | Microsoft EULA, Developer edition, ACCEPT_EULA=Y | docker pull mcr.microsoft.com/mssql/server:2022-CU27-ubuntu-22.04 | no database proof |
| postgres:17-alpine | 17-alpine | <size> | ts: database | nothing | PostgreSQL Licence | docker pull postgres:17-alpine | no database proof |
| otel/opentelemetry-collector:0.166.0 | 0.166.0 | <size> | all services: tap | nothing | Apache-2.0 | docker pull otel/opentelemetry-collector:0.166.0 | no tap: O4-O6 "not verified" |
| mcr.microsoft.com/aspire/dashboard:<pinned tag> | <tag pinned at design time> | <size> | all services: monitoring UI | nothing | MIT | docker pull mcr.microsoft.com/aspire/dashboard:<pinned tag> | no monitoring UI: O7 "not verified" |
| Playwright with Chromium | <pinned version> | <size> | products with UI: browser e2e | download once | Apache-2.0 | npx playwright install chromium | browser e2e "not verified" |
| wiremock/wiremock:<pinned tag> or a small fake server in the repo | <pinned tag> | <size> | products with external services: fakes | nothing | Apache-2.0 | docker pull wiremock/wiremock:<pinned tag> | fake written by hand |
| prom/prometheus:<pinned tag> (only for promtool) | <pinned tag> | <size> | from the first alert: rule tests | nothing | Apache-2.0 | docker pull prom/prometheus:<pinned tag> | alert rule tests "not verified" |
| NuGet audit or npm audit | part of the SDK | none | all: supply chain | package names and versions to the registry | part of the SDK | none | supply-chain row "not verified" |
