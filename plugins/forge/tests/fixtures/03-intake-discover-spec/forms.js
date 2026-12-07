'use strict';

const RULES = `## Rules by example

no table: BR-015 (a calculation: the values are in AC-003.1)

### BR-014 Voided invoices
conditions:
| condition | type | partitions |
|---|---|---|
| status | enum | Draft, Issued, Paid, Voided |
| includeVoided | bool | yes, no |

examples:
| id | status | includeVoided | result | kind |
|---|---|---|---|---|
| BR-014.1 | Voided | no | not exported | normal |
| BR-014.2 | Voided | yes | exported, status "Voided" | edge |
| BR-014.3 | Draft | * | not exported | edge |
| BR-014.4 | Issued | * | exported | normal |
| BR-014.5 | Paid | * | exported | normal |

### BR-016 Export limit
conditions:
| condition | type | partitions |
|---|---|---|
| count | range(1) | 0..0, 1..10000, 10001.. |

examples:
| id | count | result | kind |
|---|---|---|---|
| BR-016.1 | 10000 | file created | edge |
| BR-016.2 | 10001 | refused: "Too many invoices: narrow the period" | edge |
| BR-016.3 | 0 | message "No invoices for this month", no file | edge |
| BR-016.4 | 1 | file created | normal |

property BR-016.90: a file never holds more than 10000 rows

### BR-017 Own branch office
conditions:
| condition | type | partitions |
|---|---|---|
| role | enum | Accountant, Manager, Anonymous |
| office | enum | own, other, all |

examples:
| id | role | office | result | kind |
|---|---|---|---|---|
| BR-017.1 | Accountant | own | exported, own office only | normal |
| BR-017.2 | Accountant | other | refused: "Not allowed" | abuse |
| BR-017.3 | Manager | * | exported | normal |
| BR-017.4 | Accountant | all | refused: "Not allowed" | abuse |
| BR-017.5 | Anonymous | * | refused: sign-in needed | abuse |

`;

const ABUSE = `## Abuse cases

| id | category | actor | case | touches | ends as |
|---|---|---|---|---|---|
| AB-001 | authz-horizontal | insider | An accountant changes the office parameter to another office. | BR-017 | BR-017.2 |
| AB-002 | data-leak | careless-user | The file holds customer names and is left in a shared folder. | BR-017 | risk D-007 |
| AB-003 | enumeration | insider | A leaving employee exports every month of every year. | BR-017 | R-005 |
n/a: state-skip (the export changes no invoice state)

`;

const STATES = `## State machines

### BR-020 Export status
field: Export.status
states: Requested (initial), Running, Done (final), Failed (final)
events: start, finish, fail
| id | from | event | to | guard | kind |
|---|---|---|---|---|---|
| BR-020.1 | Requested | start | Running | - | normal |
| BR-020.2 | Running | finish | Done | - | normal |
| BR-020.3 | Running | fail | Failed | - | normal |
| BR-020.4 | Done | start | REJECT | - | abuse |

`;

function swap(text, heading, part) {
  const pattern = new RegExp(`## ${heading}\\n[\\s\\S]*?(?=\\n## )\\n`);
  if (!pattern.test(text)) throw new Error('section not found: ' + heading);
  return text.replace(pattern, () => part);
}

/** The sample spec with its rule and abuse sections in the heading form of templates/parts/spec-rules.md. */
function headingSpec(specText) {
  const text = swap(swap(specText, 'Rules by example', RULES), 'Abuse cases', ABUSE);
  return text.replace('Example: rows BR-015.1-4.', 'Example: net 0.03 gives VAT 0.01; net 100.00 gives VAT 20.00.');
}

module.exports = { headingSpec, swap, RULES, ABUSE, STATES };
