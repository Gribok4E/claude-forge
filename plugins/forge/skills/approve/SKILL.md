---
description: Approve a gate, or record your decision.
argument-hint: "<spec | ui-kit | ui-flows | design | plan | m1.. | finish | product | adopt | D-nnn> <id that forge printed>"
disable-model-invocation: true
allowed-tools: Bash(node "${CLAUDE_PLUGIN_ROOT}/scripts/typed.js" approve *), Bash(forgectl *)
---

!`node "${CLAUDE_PLUGIN_ROOT}/scripts/typed.js" approve --session "${CLAUDE_SESSION_ID}" $ARGUMENTS`

The block above is the output of forge.
Show it to the user as it is, in a code block. Add nothing before it.
No block, or an error text: show it. Tell the user to type the command again alone on one line, or `/forge:doctor`. Stop.
The first line starts with `FORGE OK`: after the block, run `forgectl next` and go on with what it prints. `FORGE OK approve D-nnn`: run the command that asked for this decision again instead.
The first line starts with `FORGE REFUSED`: stop. Do not try another way to open the gate or to record the decision.
