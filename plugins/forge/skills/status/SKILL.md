---
description: Show where the feature stands.
disable-model-invocation: true
allowed-tools: Bash(node "${CLAUDE_PLUGIN_ROOT}/scripts/cli.js" entry status *), Bash(forgectl *)
---

!`node "${CLAUDE_PLUGIN_ROOT}/scripts/cli.js" entry status --session "${CLAUDE_SESSION_ID}"`

The block above is the output of forge.
Show it to the user as it is, in a code block. Add nothing before it.
No block, or an error text: show it. Tell the user to type the command again alone on one line, or `/forge:doctor`. Stop.
