---
description: Turn the gate off for other work.
disable-model-invocation: true
allowed-tools: Bash(node "${CLAUDE_PLUGIN_ROOT}/scripts/typed.js" pause *), Bash(forgectl *)
---

!`node "${CLAUDE_PLUGIN_ROOT}/scripts/typed.js" pause --session "${CLAUDE_SESSION_ID}" $ARGUMENTS`

The block above is the output of forge.
Show it to the user as it is, in a code block. Add nothing before it.
No block, or an error text: show it. Tell the user to type the command again alone on one line, or `/forge:doctor`. Stop.
Then stop. Do not work on the feature while it is paused.
