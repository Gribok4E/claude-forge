---
description: Show, accept or retire lessons.
argument-hint: "[accept <ids> | retire <id>]"
disable-model-invocation: true
allowed-tools: Bash(node "${CLAUDE_PLUGIN_ROOT}/scripts/typed.js" lessons *), Bash(forgectl *)
---

!`node "${CLAUDE_PLUGIN_ROOT}/scripts/typed.js" lessons --session "${CLAUDE_SESSION_ID}" $ARGUMENTS`

The block above is the output of forge.
Show it to the user as it is, in a code block. Add nothing before it.
No block, or an error text: show it. Tell the user to type the command again alone on one line, or `/forge:doctor`. Stop.
Never accept or retire a lesson yourself. Only this typed command does it.
