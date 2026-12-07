Used by: spec, discover, design, plan, build and milestone, when a requirement needs a signal (all tiers; tier S only for changed requirements)
Reads: `templates/parts/observability.md`, the `Signals:` lines of `spec.md`, the tap `.dev/tap/otlp.jsonl`
Exit: forgectl signals observe

A signal is a metric, a span or a log event that shows that a requirement works or fails. Its ID is `S-nnn`. The tap is the file that the Collector writes during a local run.

1. Spec (tier S, M, L): write one line per `R-` in business words: `Signals: ok=<words>; fail=<words>` or `Signals: none (<reason>)`. Tier S: only for changed requirements. Mark each field that holds personal data with `pii` and each secret with `secret`. Run `forgectl signals lint --gate spec`.
2. Discover, existing repo (tier M, L): the scout lists the telemetry library, the signal names and the correlation header with `file:line`. The mode is `adopt`. Do not add a second library without a `D-nnn`.
3. Design (tier M, L): fill "Observability" from the template: the mode, the health table and the Signals table. Use exact names and closed value lists. Write one row per service for rate, errors and duration, and at most 2 rows per requirement. Run `forgectl signals lint --gate design`. Tier L: names and budgets are set once in the architecture baseline. A feature adds rows only.
4. Plan (tier M, L): map each `S-` to a milestone and a test in the coverage rows. Add the lines `tap:` and `monitor-ui:`. Alert rules and the "Runbook" start in the milestone of the first alert signal. Run `forgectl signals lint --gate plan`.
5. Build: the in-process telemetry test comes first and carries the `S-` ID in its name. M1 of a service product holds the trace probe test (see below).
6. Milestone verify (tier M, L): `forgectl verify --milestone` runs `forgectl signals observe` after the e2e tests and `forgectl signals drill` last (in M1, and when the health table changed). Tier S: observe runs only when a tap exists. Else `verify.md` gets one "not verified" line.
7. A red observe: a missing signal means that the emit call or the export is missing. A marker hit means: remove the field from the log, or redact it. Never widen a closed list without `/forge:change`.
8. Debug: run `forgectl signals trace <trace-id>` before you read any log file.
9. Product metrics that no row lists go to the veto list of the next gate. The user keeps or removes each one.
10. CLI or library product: steps 1 and 5 only. A `Signals:` line may be `none (cli)`.
11. Deep depth: the whole e2e suite runs 3 times before observe (`./dev e2e --repeat 3`, started by `forgectl verify`). Nothing else changes.

The standard:

| # | Rule | Proof |
|---|---|---|
| O1 | Each `R-nnn` has a `Signals:` line. Each signal is a row `S-nnn` in `design.md`. | `forgectl signals lint` |
| O2 | `GET /health/live` checks no dependency. `GET /health/ready` checks every hard dependency with a timeout. Both exist in every environment. Dependency down: ready 503, live 200. | `forgectl signals drill` |
| O3 | OpenTelemetry SDK with OTLP export to `OTEL_EXPORTER_OTLP_ENDPOINT`. Logs carry `trace_id` and `span_id`. `traceparent` crosses HTTP, queues and jobs. An error response returns the trace id. | the trace probe and `forgectl signals observe` |
| O4 | Two proofs per signal: an in-process test with the `S-` ID in its name, and the signal in the tap of the e2e run. A row may say `e2e: no (<reason>)`. | `forgectl trace --tests --all`, `forgectl signals observe` |
| O5 | No personal data and no secret in logs, attributes, health responses or test output. | the marker scan of observe |
| O6 | Own metrics take attribute values only from the closed lists of their row. | `forgectl signals observe` |
| O7 | The dashboard starts with `./dev up` on 127.0.0.1. The product works with monitoring stopped. | `forgectl signals drill` |
| O8 | Alert rules as code for: readiness failing, error ratio, each row with an alert. Each has a rule test and a README "Runbook" entry. | `forgectl signals lint --gate plan` |
| O9 | Existing repo: keep its telemetry library, names and correlation header. | the reviewer and the gap table |

The trace probe (M1, service products): one e2e test, named with the `S-` ID of the request span. It sends a fixed `traceparent` and forces a failure. It asserts that the error response holds the trace id. It writes the 32 hex characters of the id to `.dev/results/e2e/trace-probe.txt`. Observe then looks for that id in every service of the health table and for one error log.

Privacy markers: seed data holds `PIICANARY-<tenant>-<n>` in every personal field. Local secrets are `LOCALSECRET-<24 hex>`. A marker in the tap, in `.dev/logs/` or in a test result is a red observe. The report shows file, line and class, never the value.

Wiring facts:
- The Collector config is `templates/launcher/otelcol.yaml`: OTLP in, the file tap and the dashboard out.
- The local stack sets `OTEL_METRIC_EXPORT_INTERVAL=1000`, so a metric reaches the tap in about one second.
- RAM, start time and series counts are a report only. They never fail a gate.
- Always "not verified" in this area: the production telemetry backend, sampling, alert delivery, performance and load.
