# Spec

## Summary

Orders get a member discount and a status flow.

## Requirements

### R-001 Idempotent order
source: idea
user-visible: yes

- AC-001.1 Given the same request twice, when it is sent, then one order exists.

## Rule changes

- BR-001 changed
- BR-002 new
- BR-003 relied on

## Rules by example

<!-- BR-999 in a comment is not a touched rule. -->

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

| id | category | actor | case | touches | ends as |
|---|---|---|---|---|---|
| AB-001 | state-skip | user | Closes an order that was never sent | BR-002 | BR-002.3 |
| AB-002 | value-tamper | user | Orders a huge total to get a higher discount | BR-001 | BR-001.5 |
| AB-003 | replay | careless-user | Sends the same order twice | BR-002 | R-001 |
| AB-004 | race | insider | Closes and sends at the same moment | BR-002 | risk D-014 |
n/a: limit-bypass (the discount has no limit)
n/a: time (no deadline in this feature)
n/a: reversal (orders have no refund)
n/a: audit-gap (covered by the audit feature)
