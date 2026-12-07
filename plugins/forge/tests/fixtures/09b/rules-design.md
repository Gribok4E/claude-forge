# Design

## DS-07 Security

### Trust boundaries

| boundary | who crosses | check |
|---|---|---|
| browser to API | member | session cookie and role |

### Authorization matrix

| operation | anonymous | user | admin |
|---|---|---|---|
| `GET /orders/{id}` | deny | own | allow |
| POST /orders | deny | allow | allow |
| POST /orders/{id}/refund (planned M2) | deny | deny | allow |
| export-orders | deny | deny | allow |

### Secrets

| secret | where it lives locally | where in production | never in |
|---|---|---|---|
| db password | .dev/secrets/ | secret store | the repo, logs |

n/a: Personal data (the feature stores no personal field)

### Supply chain

| dependency or image | pinned version | source | audit |
|---|---|---|---|
| postgres | 16.4 | docker hub | not verified |

### Critical operations

| operation | invariant | concurrency mechanism | idempotency key |
|---|---|---|---|
| POST /orders | one order per request key | unique index | request key |
| export-orders | reads only | - (no write) | - (no write) |

### Server-set fields

| field | set by | test |
|---|---|---|
| Order.ownerId | the session | PROBE-POST /orders |

## DS-08 Other

text
