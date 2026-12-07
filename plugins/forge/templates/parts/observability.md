## DS-nn Observability

Mode: build | adopt

<!-- Keep one mode. build: new product. adopt: the repo has telemetry; keep its library, names and correlation header. -->

### Health

<!-- One row per service with the role app. Each hard dependency is a component of "Local stack". Live checks no dependency. -->

| Service | Live | Ready | Hard dependencies |
|---|---|---|---|
| <app> | /health/live | /health/ready | <db, ...> |

### Signals

<!-- Kind: metric, log or span. Metric names: lower case with dots. Each metric attribute has a closed list. -->
<!-- For: R-nnn or service:<name>. At most 2 rows per requirement. Alert: no, or the alert name. e2e: yes, or no (reason). -->

| ID | Kind | Name | Attributes | For | Alert | e2e |
|---|---|---|---|---|---|---|
| S-nnn | span | <METHOD /route> | - | service:<app> | no | yes |
| S-nnn | metric | <product>.http.requests | outcome{ok\|fail} | service:<app> | <error ratio alert> | yes |
| S-nnn | metric | <product>.http.duration | outcome{ok\|fail} | service:<app> | no | yes |
| S-nnn | metric | <product>.<area>.<event> | result{ok\|fail} | R-nnn | no | yes |
| S-nnn | log | <event name> | <field (pii or secret marked)> | R-nnn | no | no (<reason>) |

### Alerts

<!-- One line per alert: the rule file under ops/alerts/ and its "Runbook" entry in README.md. Write "none" before the first alert signal. -->

- <alert name>: ops/alerts/<file>.yaml

### Not verified

- production telemetry backend, sampling and alert delivery
