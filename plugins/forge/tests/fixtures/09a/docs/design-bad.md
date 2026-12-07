# Design: shop orders

## DS-05 Local stack

| Component | Role | Local form | Image and tag | Health check | Emulated |
|---|---|---|---|---|---|
| shop-api | app | built from the repo | shop-api:dev | GET /health/ready | no |
| shop-worker | app | built from the repo | shop-worker:dev | GET /health/ready | no |
| db | dependency | container | postgres:17.2 | pg_isready | no |

## DS-06 Observability

Mode: build | adopt

### Health

| Service | Live | Ready | Hard dependencies |
|---|---|---|---|
| shop-api | /health/live | /health/ready | db, redis |

### Signals

| ID | Kind | Name | Attributes | For | Alert | e2e |
|---|---|---|---|---|---|---|
| S-001 | span | POST /orders | - | service:shop-api | no | yes |
| S-002 | metric | OrdersPlaced | channel | R-001 | no | yes |
| S-003 | counter | shop.orders.other | - | R-001 | no | maybe |
| S-004 | log | POST /orders | - | R-001 | no | no |
| S-9 | log | extra.event | - | R-001 | no | yes |
