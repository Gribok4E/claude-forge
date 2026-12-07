# Spec: <title>

<!-- forge:doc spec v1 -->

## Summary

<!-- At most 6 lines: the playback text the user confirmed. The last line is the shape. -->
<who> can <do what>, so that <why>. Today <what happens now>.

Shape: features=1, areas=1, data=none, contract=none, component=no, ui=none, routes=no

## Goals

- <goal with a measure>

## Non-goals

- <what this feature does not do>

## Users

- <role>: <what this role does here>

## Requirements

<!-- One block per requirement. Never renumber. A removed item stays: "### R-002 (withdrawn)", "- AC-002.1 (withdrawn)". -->
<!-- source: a D- of the decisions, a confirmed BR-, the ticket key, or "idea". -->
<!-- AC tags: calc, state, perm, limit, fail, manual: <reason>. A tag calc, state, perm or limit needs "Example:" with real values or rule rows. -->

### R-001 <title>
source: D-001
user-visible: yes
Signals: ok=<event when it works>; fail=<event when it fails>
- AC-001.1: Given <state>, when <action>, then <result>.
- AC-001.2 [fail]: Given <state>, when <action>, then <refusal or message>.

## Rule changes

<!-- One line per rule: "- BR-nnn new", "- BR-nnn changed" or "- BR-nnn relied on". The rule text lives in the domain file. -->
none

## Rules by example

<!-- One block per new or changed rule, at most 16 rows per table. Kinds: normal, edge, abuse. "*" means any partition. -->
<!-- Every combination of partitions has a row with one result. Every range bound (0..99, 100..) has a row. -->
<!-- A rule without conditions: "no table: BR-nnn (reason)". With a rule: remove "none". Without one: remove the example block. -->
none

### BR-001 <rule title>
conditions:
| condition | type | partitions |
|---|---|---|
| <name> | enum | <a>, <b> |
| <amount> | range(1) | 0..99, 100.. |

examples:
| id | <name> | <amount> | result | kind |
|---|---|---|---|---|
| BR-001.1 | <a> | 99 | <result> | edge |
| BR-001.2 | <a> | 100 | <result> | edge |
| BR-001.3 | <b> | 0 | <result> | edge |
| BR-001.4 | <b> | 99 | <result> | normal |
| BR-001.5 | <b> | 100 | <result> | edge |
| BR-001.6 | <a> | 0 | <result> | edge |

## State machines

<!-- One block per status field the feature touches. One state is (initial). Pairs that are not listed are rejected. -->
<!-- With a state table: remove "none". Without one: remove the example block. -->
none

### BR-002 <status rule title>
field: <Entity.status>
states: <first> (initial), <second> (final)
events: <event>
| id | from | event | to | guard | kind |
|---|---|---|---|---|---|
| BR-002.1 | <first> | <event> | <second> | - | normal |

## Abuse cases

<!-- For each sensitive tag of a touched rule: one row of a category of that tag, or a line "n/a: <category> (<reason>)". -->
<!-- Actors: user, careless-user, insider, competitor. "ends as": an R-, an AC-, a rule row, or "risk D-nnn". -->
<!-- With a row: remove "none". Without one: remove the example table. -->
none

| id | category | actor | case | touches | ends as |
|---|---|---|---|---|---|
| AB-001 | <category> | user | <what the actor does> | BR-001 | BR-001.1 |

## Personal data and secrets

<!-- One line per field: "- <field>: pii (<note>)" or "- <field>: secret (<note>)". Without such data: none -->
none

## Assumptions

<!-- "- A-001: <text>. risk: low|high. check: <how and when>. affects: R-001." The state lives in the decisions log. -->
none

## Not yet specified

<!-- "- N-001: <question> owner: <who>. due: spec|design|plan|m<n>. blocks: R-001." The state lives in the decisions log. -->
none
