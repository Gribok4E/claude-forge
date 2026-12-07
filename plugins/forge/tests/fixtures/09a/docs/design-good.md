# Design: shop orders

## DS-05 Local stack

Runner: compose

| Component | Role | Local form | Image and tag | Health check | Emulated |
|---|---|---|---|---|---|
| shop-api | app | built from the repo | shop-api:dev | GET /health/ready | no |
| shop-worker | app | built from the repo | shop-worker:dev | GET /health/ready | no |
| db | dependency | container | postgres:17.2 | pg_isready | no |
| otelcol | telemetry | container | otel/opentelemetry-collector:0.166.0 | none | no |
| dashboard | monitor-ui | container | mcr.microsoft.com/aspire/dashboard:9.0 | GET / | no |

## DS-06 Observability

Mode: build

### Health

<!-- One row per service with the role app. -->

| Service | Live | Ready | Hard dependencies |
|---|---|---|---|
| shop-api | /health/live | /health/ready | db |
| shop-worker | /health/live | /health/ready | db |

### Signals

| ID | Kind | Name | Attributes | For | Alert | e2e |
|---|---|---|---|---|---|---|
| S-001 | span | POST /orders | - | service:shop-api | no | yes |
| S-002 | metric | shop.orders.placed | channel{web\|api} | R-001 | no | yes |
| S-003 | span | orders.process | - | service:shop-worker | no | yes |
| S-004 | log | payment.refused | reason | R-002 | orders-failing | yes |
| S-005 | log | nightly.report | - | R-002 | no | no (nightly job) |

### Alerts

- orders-failing: ops/alerts/orders.yaml

### Not verified

- production telemetry backend, sampling and alert delivery

## DS-07 Tools and downloads

none
