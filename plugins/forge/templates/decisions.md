# Decisions: <title>

<!-- forge:doc decisions v1 -->

## Idea

<the idea text of the user, unchanged>

## Context

<!-- At most 25 lines. One fact per line, then path:line. Facts from scouts and from the ticket. -->

## Coverage

<!-- Each line ends as: answered (D-001), not relevant (<reason>), assumed (A-001) or open (N-001). A blank line is red. -->
<!-- Size L (a program): replace the 12 lines by these 8: goal, actors, features, entities, journeys, constraints, first-release, out-of-scope. Size S: goal, main-flow, errors, out-of-scope. -->
- goal:
- actors:
- main-flow:
- states:
- data-lifecycle:
- errors:
- limits:
- time-money:
- existing-data:
- integrations:
- rollout:
- out-of-scope:

## Log

<!-- Entry form (3 lines; "checked:" and "resolved:" only when used). Never renumber, never delete: use the state withdrawn. -->
<!-- - D-001 <kind> <state> <YYYY-MM-DD> <origin> -->
<!--   Q: <question> A: <answer>. Rejected: <other options>. -->
<!--   picked: <how>; rec: <option>; basis: <ID, path:line, ticket key or none>; check: <state>; carrier: <IDs or "no effect (reason)"> -->
<!--   checked: domain BR-014 agrees; code src/File.cs:12 agrees; ticket KEY-1 description 2026-12-01 agrees; code none (words searched) -->
<!--   resolved: user <YYYY-MM-DD> (over: code src/File.cs:12) -->
<!-- kind: rule, scope, default, risk, target. state: open, decided, withdrawn. -->
<!-- picked: recommended, other, free, source, default, delegated. check: verified, unverified, conflict, n/a (forgectl cite computes it). -->
<!-- carrier: R, AC, BR or A. A scope decision may also name a task card T-nnn that is in the plan. -->
<!-- origin: round-<n>, gate-<name>, chat, change, checker, attacker. Optional keys: topic, needed-by. -->
<!-- - A-001 assumed <YYYY-MM-DD> <origin>    then: <text> by: user-delegated|forge; state: open|validated|broken -->
<!-- - N-001 open <YYYY-MM-DD> <origin>       then: <question> state: open|answered -->
