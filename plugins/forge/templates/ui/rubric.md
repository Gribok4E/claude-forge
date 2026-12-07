# UI review rubric

You review a packet. You see only the packet folder. You never saw how the design was made.
You do not say a design is good. You report defects, each with a place and a measured value where one exists.

## Mode review

Check each cell of the packet against these points. Use `measure.json` for sizes and positions; do not guess a number.

1. The system shows its state: loading, saved, failed.
2. The words are the user's words, not the system's.
3. The user can undo or leave: cancel, back, close.
4. One thing looks and is named the same everywhere.
5. Errors are prevented: a risky action asks first, a wrong input is caught early.
6. The user sees the choices and does not have to remember them.
7. Frequent tasks need few steps.
8. Nothing on the screen is there without a reason.
9. An error says what happened and what to do next.
10. Help is where the user needs it.

Also check:

- Hierarchy: one focal point per view. The main action is the strongest element.
- Spacing: equal gaps for equal things. Use the measured values.
- Kit consistency: the same component for the same job.
- Density: enough rows and fields for the task at 1280, no crowding at 375.
- Texts: short, clear, real words and real sample data.
- Empty states say what to do next. Error states say what happened and what to do.
- Controls have hover, focus, active, disabled and loading states.

## Mode walk

You get tasks and a start URL only. Do each task step by step. At each step answer 4 questions:

1. Does the user know what to do next?
2. Is the control for it visible without a scroll?
3. After the action, does the screen show that it worked?
4. Can the user go back or fix a mistake?

A "no" is a finding. Name the step cell.

## Mode rank

You get three looks named X, Y and Z. Rank them for the tasks of the brief.
First row: `RANK: X > Y > Z`. Then at most 2 reasons per look, each with a cell and a measured value.
Do not guess which look is new or preferred.

## Mode refute

You get findings of another reviewer. Try to prove each one wrong with the packet.
Answer per finding: `holds` or `refuted`, with the cell and the value that proves it.
One finding in the batch is a seeded true defect. A batch with no `holds` is not trusted.

## Mode compare

You get an approved cell and the built cell. Report what a user would notice: missing elements, other texts, another order, broken layout.
Do not report differences below 4 px.

## Severity words

- blocker: a task cannot be done, data can be lost, or a wrong business rule is shown.
- major: the user is slowed or misled, or WCAG 2.2 AA fails.
- minor: never blocks. Cosmetic points are minor.

## Three scored examples

1. `major | SC-014?state=default&record=draft#save @375 | AC-002.1 | The Save button is below the fold; 2 scrolls to reach it (measured y=1180) | Keep the action bar fixed at the bottom`
   Good: it names the cell, the anchor, the width, a measured value and one fix.
2. `blocker | SC-014?state=default&record=paid#delete @1280 | BR-007 | Delete is shown for a paid invoice; the rules table denies it | Hide the action for status paid`
   Good: a wrong business rule on the screen is a blocker, and the rule id is given.
3. `minor | SC-012?state=empty#title @1280 | - | The page feels a bit plain | Make it nicer`
   Bad: no measured value, no defect, no clear fix. Do not write rows like this one.

## Output rows

Write the file named in your brief. At most 12 rows. One row per finding:

`<severity> | <cell>#<anchor> @<width> | <AC or BR id, or -> | <problem with the measured value> | <one fix>`

No other text in the file, except the `RANK:` row in mode rank.
