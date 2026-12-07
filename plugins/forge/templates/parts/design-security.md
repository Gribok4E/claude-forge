## DS-nn Security

<!-- Seven tables. A table that does not apply is replaced by one line in this form: n/a: <table> (reason) -->

### Trust boundaries

| boundary | who crosses | check |
|---|---|---|
| <for example browser to API> | <actor or service> | <what is checked at the boundary> |

### Authorization matrix

<!-- One column per role after "anonymous". Each cell is `allow`, `deny`, `own` or `tenant`. An operation is `METHOD /path` or a named command. -->
<!-- Existing repo: the line `scope: changed` limits the matrix to the operations that the feature adds or changes. -->

| operation | anonymous | <role> | <role> |
|---|---|---|---|
| <METHOD /path> | <cell> | <cell> | <cell> |

### Secrets

| secret | where it lives locally | where in production | never in |
|---|---|---|---|
| <name> | .dev/secrets/ (made by ./dev up) | <secret store> | the repo, logs, telemetry, error text |

### Personal data

| field | purpose | where stored | never in (logs, telemetry, errors) |
|---|---|---|---|
| <Entity.field> | <why it is kept> | <table or store> | <logs, telemetry, errors> |

### Supply chain

| dependency or image | pinned version | source | audit |
|---|---|---|---|
| <package or image> | <version or tag> | <registry> | <audit command or "not verified"> |

### Critical operations

<!-- An operation on money, stock, rights or state. Fill all cells. A cell "-" needs the reason in the same row. -->

| operation | invariant | concurrency mechanism | idempotency key |
|---|---|---|---|
| <METHOD /path> | <what must always hold> | <transaction, row version or lock> | <key or "- (reason)"> |

### Server-set fields

<!-- Fields that a client must never set: ids, owner, tenant, price, status, time stamps. -->

| field | set by | test |
|---|---|---|
| <Entity.field> | <server rule> | <test name> |
