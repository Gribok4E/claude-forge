## DS-nn Local stack

Runner: compose

<!-- One row per Compose service. The component name equals the service name. Roles: app, dependency, fake, telemetry, monitor-ui. Pin every tag; never "latest". Emulated: no, or yes (reason). -->

| Component | Role | Local form | Image and tag | Health check | Emulated |
|---|---|---|---|---|---|
| <app> | app | built from the repo, production configuration | <built image> | GET /health/ready | no |
| <db> | dependency | container with a disposable database | <image>:<pinned tag> | <command or query> | no |
| <fake-name> | fake | container or small server in the repo | <image>:<pinned tag> | <GET path> | no |
| otelcol | telemetry | container | otel/opentelemetry-collector:0.166.0 | <none or GET path> | no |
| dashboard | monitor-ui | container on 127.0.0.1 | mcr.microsoft.com/aspire/dashboard:<pinned tag> | <GET path> | no |

### External services

<!-- One row per service outside the product. The fake comes from the contract file. Write "none" when the product calls nothing outside. -->

| Service | Contract file | Fake | Error case covered |
|---|---|---|---|
| <service> | <path of the contract file> | <fake component> | <timeout, 5xx or refusal> |

### Cannot run locally

<!-- One line per part that cannot run on this machine, with the reason. Each line is "not verified" in verify.md. Write "none" when all parts run. -->

none

### Exceptions

<!-- One line per allowed stack rule finding, in this exact form: Exception: SLnn <file>:<line> <reason> -->

none
