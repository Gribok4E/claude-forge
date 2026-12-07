## Rules by example

<!-- One block per BR- that the feature touches. The ids below are examples: replace them. Run "forgectl rules lint" after each change. -->
<!-- Types: enum, bool, range(step). "*" means any partition. Kinds: normal, edge, abuse. Row ids .1 to .89, at most 16 rows. -->
<!-- Every combination has one result. Every range bound has a row. A rule tagged money should have a property line (ids .90 to .99). -->

no table: BR-003 (a fact without conditions)

### BR-001 Member discount
conditions:
| condition | type | partitions |
|---|---|---|
| member | bool | true, false |
| total | range(1) | 0..99, 100.. |

examples:
| id | member | total | result | kind |
|---|---|---|---|---|
| BR-001.1 | * | 0 | 0% | edge |
| BR-001.2 | * | 99 | 0% | edge |
| BR-001.3 | false | 100 | 0% | edge |
| BR-001.4 | true | 100 | 5% | edge |
| BR-001.5 | true | 900000 | 5% | abuse |

property BR-001.90: the discount is never below 0% and never above 5%

## State machines

<!-- One block per rule that is a status flow. One state is (initial). A state without an exit is (final). Guard "-" means none. -->
<!-- Pairs that are not listed are rejected: the export adds them as REJECT rows by itself. -->

### BR-002 Order status
field: Order.status
states: draft (initial), sent, closed (final)
events: send, close
| id | from | event | to | guard | kind |
|---|---|---|---|---|---|
| BR-002.1 | draft | send | sent | at least one line | normal |
| BR-002.2 | sent | close | closed | - | normal |
| BR-002.3 | draft | close | REJECT | - | abuse |

## Abuse cases

<!-- "forgectl rules lint" prints the categories of the tags. Each tag needs one row or one n/a line. Actors: user, careless-user, insider, competitor. -->
<!-- "ends as" is an R- or AC- of this spec, a rule row id, or "risk D-nnn" with an answered decision. -->

| id | category | actor | case | touches | ends as |
|---|---|---|---|---|---|
| AB-001 | state-skip | user | Closes an order that was never sent | BR-002 | BR-002.3 |
| AB-002 | value-tamper | user | Orders a huge total to get a higher discount | BR-001 | BR-001.5 |
n/a: replay (one order has one owner)
